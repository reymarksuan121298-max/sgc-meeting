import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { renderHook, act } from '@testing-library/react';
import { createClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PeerManager } from '../../src/lib/webrtc/peerManager';
import {
  MAX_PENDING_ICE_CANDIDATES,
  createNegotiationState,
  handleRemoteDescription,
  queueOrApplyIceCandidate,
} from '../../src/lib/webrtc/perfectNegotiation';
import { SignalingChannel } from '../../src/lib/supabase/signalingChannel';
import { createRoom, joinRoom } from '../../src/lib/supabase/roomService';
import * as supabaseClientMod from '../../src/lib/supabase/client';
import * as roomServiceMod from '../../src/lib/supabase/roomService';
import { useMeetingSession } from '../../src/hooks/useMeetingSession';
import type { UseMediaStreamReturn } from '../../src/hooks/useMediaStream';
import type { RoomRecord, SignalEnvelope } from '../../src/types/meeting';

// ---------------------------------------------------------------------------
// Synthetic WebRTC & MediaStream Test Doubles
// ---------------------------------------------------------------------------

class FakeMediaStreamTrack {
  readonly id: string;
  readonly kind: 'audio' | 'video';
  enabled = true;
  readyState: MediaStreamTrackState = 'live';
  onended: (() => void) | null = null;
  stopped = false;

  constructor(kind: 'audio' | 'video', id = `${kind}-${Math.random().toString(36).slice(2, 8)}`) {
    this.kind = kind;
    this.id = id;
  }

  stop(): void {
    this.stopped = true;
    this.readyState = 'ended';
  }
}

class FakeMediaStream {
  private tracks: FakeMediaStreamTrack[];

  constructor(tracks: FakeMediaStreamTrack[] = []) {
    this.tracks = [...tracks];
  }

  getTracks(): FakeMediaStreamTrack[] {
    return [...this.tracks];
  }

  getAudioTracks(): FakeMediaStreamTrack[] {
    return this.tracks.filter((t) => t.kind === 'audio');
  }

  getVideoTracks(): FakeMediaStreamTrack[] {
    return this.tracks.filter((t) => t.kind === 'video');
  }

  addTrack(track: FakeMediaStreamTrack): void {
    if (!this.tracks.some((t) => t.id === track.id)) {
      this.tracks.push(track);
    }
  }

  removeTrack(track: FakeMediaStreamTrack): void {
    this.tracks = this.tracks.filter((t) => t.id !== track.id);
  }
}

class FakeRTCRtpSender {
  track: FakeMediaStreamTrack | null = null;
  replaceTrackCalls: Array<FakeMediaStreamTrack | null> = [];
  private parameters: RTCRtpSendParameters = {
    codecs: [],
    headerExtensions: [],
    rtcp: {},
    encodings: [{}],
    transactionId: 'tx-1',
  };

  async replaceTrack(nextTrack: MediaStreamTrack | null): Promise<void> {
    this.track = nextTrack as unknown as FakeMediaStreamTrack | null;
    this.replaceTrackCalls.push(this.track);
  }

  getParameters(): RTCRtpSendParameters {
    return this.parameters;
  }

  async setParameters(params: RTCRtpSendParameters): Promise<void> {
    this.parameters = params;
  }
}

class FakeRTCDataChannel {
  readonly label: string;
  readonly negotiated: boolean;
  readonly id: number;
  readyState: RTCDataChannelState = 'connecting';
  sentMessages: string[] = [];
  closed = false;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(label: string, init?: RTCDataChannelInit) {
    this.label = label;
    this.negotiated = Boolean(init?.negotiated);
    this.id = init?.id ?? 0;
  }

  send(data: string): void {
    if (this.readyState !== 'open') {
      throw new Error('DataChannel is not open');
    }
    this.sentMessages.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 'closed';
  }
}

class FakeRTCPeerConnection {
  static instances: FakeRTCPeerConnection[] = [];

  signalingState: RTCSignalingState = 'stable';
  connectionState: RTCPeerConnectionState = 'new';
  iceConnectionState: RTCIceConnectionState = 'new';
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;

  transceivers: Array<{ direction: RTCRtpTransceiverDirection; sender: FakeRTCRtpSender }> = [];
  dataChannels: FakeRTCDataChannel[] = [];
  addedCandidates: RTCIceCandidateInit[] = [];
  closed = false;

  ontrack: ((event: RTCTrackEvent) => void) | null = null;
  onicecandidate: ((event: RTCPeerConnectionIceEvent) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  onnegotiationneeded: (() => void) | null = null;

  setRemoteDelayMs = 0;
  setLocalDelayMs = 0;
  rejectAddIceCandidate = false;
  setRemoteHook: ((desc: RTCSessionDescriptionInit) => Promise<void>) | null = null;

  constructor(_config?: RTCConfiguration) {
    FakeRTCPeerConnection.instances.push(this);
  }

  addTransceiver(
    _kind: 'audio' | 'video',
    init?: RTCRtpTransceiverInit,
  ): RTCRtpTransceiver {
    const sender = new FakeRTCRtpSender();
    const transceiver = {
      direction: init?.direction ?? 'sendrecv',
      sender,
    };
    this.transceivers.push(transceiver);
    return transceiver as unknown as RTCRtpTransceiver;
  }

  createDataChannel(label: string, init?: RTCDataChannelInit): RTCDataChannel {
    const dc = new FakeRTCDataChannel(label, init);
    this.dataChannels.push(dc);
    return dc as unknown as RTCDataChannel;
  }

  async setLocalDescription(desc?: RTCSessionDescriptionInit): Promise<void> {
    if (this.setLocalDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.setLocalDelayMs));
    }
    if (desc) {
      this.localDescription = desc;
      return;
    }
    if (this.remoteDescription?.type === 'offer') {
      this.localDescription = { type: 'answer', sdp: 'v=0\r\nfake-answer' };
      this.signalingState = 'stable';
    } else {
      this.localDescription = { type: 'offer', sdp: 'v=0\r\nfake-offer' };
      this.signalingState = 'have-local-offer';
    }
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    if (this.setRemoteHook) {
      await this.setRemoteHook(desc);
    }
    if (this.setRemoteDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.setRemoteDelayMs));
    }
    this.remoteDescription = desc;
    if (desc.type === 'offer') {
      // Simulate implicit rollback when polite peer is in have-local-offer
      this.signalingState = 'have-remote-offer';
    } else if (desc.type === 'answer') {
      this.signalingState = 'stable';
    }
  }

  async addIceCandidate(candidate?: RTCIceCandidateInit | null): Promise<void> {
    if (this.rejectAddIceCandidate) {
      throw new Error('OperationError: Unknown ufrag');
    }
    if (candidate) {
      this.addedCandidates.push(candidate);
    }
  }

  async getStats(): Promise<RTCStatsReport> {
    return new Map() as unknown as RTCStatsReport;
  }

  close(): void {
    this.closed = true;
    this.connectionState = 'closed';
    this.signalingState = 'closed';
  }
}

// ---------------------------------------------------------------------------
// 1. Signaling & Host Spoofing Probes
// ---------------------------------------------------------------------------

describe('Adversarial Probes: Signaling & Host Governance', () => {
  const originalRTCPeerConnection = globalThis.RTCPeerConnection;
  const originalMediaStream = globalThis.MediaStream;

  beforeEach(() => {
    FakeRTCPeerConnection.instances = [];
    globalThis.RTCPeerConnection = FakeRTCPeerConnection as unknown as typeof RTCPeerConnection;
    globalThis.MediaStream = FakeMediaStream as unknown as typeof MediaStream;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    globalThis.RTCPeerConnection = originalRTCPeerConnection;
    globalThis.MediaStream = originalMediaStream;
  });

  it('rejects spoofed host-action signals from non-host peers even if sender fakes role=host in presence', async () => {
    let capturedCallbacks: {
      presence: Record<string, Array<Record<string, unknown>>>;
      onPresenceSync?: () => void;
      onSignal?: (msg: { payload: SignalEnvelope<unknown> }) => void;
      sentBroadcasts: Array<{ payload: SignalEnvelope<unknown> }>;
    } = {
      presence: {},
      sentBroadcasts: [],
    };

    const fakeChannel = {
      on(type: string, filter: { event: string }, cb: (arg?: unknown) => void) {
        if (type === 'presence' && filter.event === 'sync') {
          capturedCallbacks.onPresenceSync = cb as () => void;
        } else if (type === 'broadcast' && filter.event === 'signal') {
          capturedCallbacks.onSignal = cb as (msg: { payload: SignalEnvelope<unknown> }) => void;
        }
        return fakeChannel;
      },
      subscribe(cb: (status: string) => void) {
        queueMicrotask(() => cb('SUBSCRIBED'));
        return fakeChannel;
      },
      async track() {
        return 'ok';
      },
      async untrack() {
        return 'ok';
      },
      async send(msg: { payload: SignalEnvelope<unknown> }) {
        capturedCallbacks.sentBroadcasts.push(msg);
        return 'ok';
      },
      presenceState() {
        return capturedCallbacks.presence;
      },
    };

    const fakeSupabase = {
      channel: () => fakeChannel,
      removeChannel: async () => 'ok',
    };

    vi.spyOn(supabaseClientMod, 'getSupabaseClient').mockReturnValue(
      fakeSupabase as unknown as ReturnType<typeof supabaseClientMod.getSupabaseClient>,
    );
    vi.spyOn(supabaseClientMod, 'getIceServers').mockReturnValue([]);

    const persistentRoom: RoomRecord = {
      id: 'room-uuid-1',
      code: 'HOSTGUARD1',
      title: 'Protected Room',
      hostId: 'real-host-id',
      hasPasscode: false,
      isLocked: false,
      isPersistent: true,
      endedAt: null,
      createdAt: '2026-12-11T00:00:00.000Z',
    };

    vi.spyOn(roomServiceMod, 'joinRoom').mockResolvedValue(persistentRoom);
    vi.spyOn(roomServiceMod, 'fetchRoomMessages').mockResolvedValue([]);

    const audioTrack = new FakeMediaStreamTrack('audio', 'mic-1');
    const localStream = new FakeMediaStream([audioTrack]) as unknown as MediaStream;

    const fakeMedia: UseMediaStreamReturn = {
      stream: localStream,
      audioEnabled: true,
      videoEnabled: false,
      audioDeviceId: '',
      videoDeviceId: '',
      devices: { audioInputs: [], videoInputs: [], audioOutputs: [] },
      isInitializing: false,
      mediaError: null,
      initMedia: vi.fn(async () => ({
        stream: localStream,
        audioEnabled: true,
        videoEnabled: false,
        error: null,
      })),
      waitForSettled: vi.fn(async () => ({
        stream: localStream,
        audioEnabled: true,
        videoEnabled: false,
      })),
      toggleAudio: vi.fn(async () => true),
      toggleVideo: vi.fn(async () => false),
      setAudioEnabledDirect: vi.fn((enabled: boolean) => {
        audioTrack.enabled = enabled;
      }),
      setVideoEnabledDirect: vi.fn(),
      selectAudioDevice: vi.fn(async () => localStream),
      selectVideoDevice: vi.fn(async () => localStream),
      refreshDevices: vi.fn(async () => ({
        audioInputs: [],
        videoInputs: [],
        audioOutputs: [],
      })),
      getStream: vi.fn(() => localStream),
      stopAll: vi.fn(),
    };

    const { result, unmount } = renderHook(() => useMeetingSession(fakeMedia));

    await act(async () => {
      await result.current.joinMeeting({
        displayName: 'Guest Victim',
        roomCode: 'HOSTGUARD1',
      });
    });

    const selfId = result.current.state.self!.participantId;

    // Attacker joins presence claiming role: 'host' even though room.hostId is 'real-host-id'
    capturedCallbacks.presence = {
      [selfId]: [result.current.state.self! as unknown as Record<string, unknown>],
      'attacker-id': [
        {
          participantId: 'attacker-id',
          displayName: 'Mallory',
          role: 'host',
          joinedAt: Date.now(),
          audioEnabled: true,
          videoEnabled: false,
          screenSharing: false,
          handRaised: false,
        },
      ],
      'real-host-id': [
        {
          participantId: 'real-host-id',
          displayName: 'Alice Host',
          role: 'host',
          joinedAt: Date.now() - 1000,
          audioEnabled: true,
          videoEnabled: false,
          screenSharing: false,
          handRaised: false,
        },
      ],
    };

    await act(async () => {
      capturedCallbacks.onPresenceSync?.();
    });

    // Attacker spoofs mute-all, lock-room, and end-meeting
    await act(async () => {
      capturedCallbacks.onSignal?.({
        payload: {
          type: 'host-action',
          from: 'attacker-id',
          epoch: 100,
          seq: 1,
          payload: { action: 'mute-all' },
        },
      });
      capturedCallbacks.onSignal?.({
        payload: {
          type: 'host-action',
          from: 'attacker-id',
          epoch: 100,
          seq: 2,
          payload: { action: 'lock-room' },
        },
      });
      capturedCallbacks.onSignal?.({
        payload: {
          type: 'host-action',
          from: 'attacker-id',
          epoch: 100,
          seq: 3,
          payload: { action: 'end-meeting' },
        },
      });
    });

    expect(result.current.state.self?.audioEnabled).toBe(true);
    expect(result.current.state.room?.isLocked).toBe(false);
    expect(result.current.state.isEnded).toBe(false);

    // Non-host calling muteAll / toggleRoomLock locally must not emit host-action signals
    const sentBefore = capturedCallbacks.sentBroadcasts.length;
    await act(async () => {
      await result.current.muteAll();
      await result.current.toggleRoomLock();
    });
    expect(capturedCallbacks.sentBroadcasts.length).toBe(sentBefore);

    // Real host sends lock-room, mute-all, and end-meeting -> all honored
    await act(async () => {
      capturedCallbacks.onSignal?.({
        payload: {
          type: 'host-action',
          from: 'real-host-id',
          epoch: 200,
          seq: 1,
          payload: { action: 'lock-room' },
        },
      });
    });
    expect(result.current.state.room?.isLocked).toBe(true);

    await act(async () => {
      capturedCallbacks.onSignal?.({
        payload: {
          type: 'host-action',
          from: 'real-host-id',
          epoch: 200,
          seq: 2,
          payload: { action: 'mute-all' },
        },
      });
    });
    expect(result.current.state.self?.audioEnabled).toBe(false);

    await act(async () => {
      capturedCallbacks.onSignal?.({
        payload: {
          type: 'host-action',
          from: 'real-host-id',
          epoch: 200,
          seq: 3,
          payload: { action: 'end-meeting' },
        },
      });
    });
    expect(result.current.state.isEnded).toBe(true);

    await act(async () => {
      await result.current.leave();
    });
    unmount();
  });

  it('SignalingChannel handles out-of-order seq, duplicates, new epoch reconnects, and bounds dedup map at 2000', async () => {
    let broadcastHandler: ((msg: { payload?: SignalEnvelope<unknown> }) => void) | null = null;
    const received: SignalEnvelope<unknown>[] = [];

    const fakeChannel = {
      on(type: string, filter: { event: string }, cb: (arg: unknown) => void) {
        if (type === 'broadcast' && filter.event === 'signal') {
          broadcastHandler = cb as (msg: { payload?: SignalEnvelope<unknown> }) => void;
        }
        return fakeChannel;
      },
      subscribe(cb: (status: string) => void) {
        queueMicrotask(() => cb('SUBSCRIBED'));
        return fakeChannel;
      },
      async track() {
        return 'ok';
      },
      async untrack() {
        return 'ok';
      },
      async send() {
        return 'ok';
      },
      presenceState() {
        return {};
      },
    };

    const sig = new SignalingChannel({
      supabase: {
        channel: () => fakeChannel,
        removeChannel: async () => 'ok',
      } as unknown as Parameters<typeof SignalingChannel>[0] extends never ? never : any,
      roomCode: 'SEQ-TEST1',
      selfId: 'self-peer',
      epoch: 1000,
      callbacks: {
        onSignal: (env) => received.push(env),
      },
    });

    await sig.connect({
      participantId: 'self-peer',
      displayName: 'Self',
      role: 'guest',
      joinedAt: 1000,
      audioEnabled: false,
      videoEnabled: false,
      screenSharing: false,
      handRaised: false,
    });

    // seq=5 accepted
    broadcastHandler!({ payload: { type: 'chat', from: 'p1', epoch: 10, seq: 5, payload: { content: '5' } } });
    // duplicate seq=5 rejected
    broadcastHandler!({ payload: { type: 'chat', from: 'p1', epoch: 10, seq: 5, payload: { content: '5-dup' } } });
    // out-of-order seq=3 rejected
    broadcastHandler!({ payload: { type: 'chat', from: 'p1', epoch: 10, seq: 3, payload: { content: '3' } } });
    // new epoch reconnect seq=1 accepted
    broadcastHandler!({ payload: { type: 'chat', from: 'p1', epoch: 11, seq: 1, payload: { content: 'reconnect' } } });

    expect(received.map((r) => (r.payload as { content: string }).content)).toEqual([
      '5',
      'reconnect',
    ]);

    // Flood 2100 distinct (from, epoch) entries to verify MAX_DEDUP_ENTRIES cap & no unbounded growth
    for (let i = 0; i < 2100; i += 1) {
      broadcastHandler!({
        payload: { type: 'reaction', from: `flood-${i}`, epoch: 1, seq: 1, payload: { id: `${i}`, emoji: '👍', timestamp: i } },
      });
    }
    const internalMap = (sig as unknown as { highestSeqMap: Map<string, number> }).highestSeqMap;
    expect(internalMap.size).toBe(2000);

    await sig.disconnect();
  });
});

// ---------------------------------------------------------------------------
// 2. PeerManager Concurrency & Lifecycle Probes
// ---------------------------------------------------------------------------

describe('Adversarial Probes: PeerManager Concurrency & Lifecycle', () => {
  const originalRTCPeerConnection = globalThis.RTCPeerConnection;
  const originalMediaStream = globalThis.MediaStream;

  beforeEach(() => {
    FakeRTCPeerConnection.instances = [];
    globalThis.RTCPeerConnection = FakeRTCPeerConnection as unknown as typeof RTCPeerConnection;
    globalThis.MediaStream = FakeMediaStream as unknown as typeof MediaStream;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    globalThis.RTCPeerConnection = originalRTCPeerConnection;
    globalThis.MediaStream = originalMediaStream;
  });

  it('resolves simultaneous offer glare between polite and impolite PeerManagers cleanly', async () => {
    const bus: Array<{ to: string; env: SignalEnvelope<unknown> }> = [];
    let seqA = 0;
    let seqB = 0;

    let pmA: PeerManager;
    let pmB: PeerManager;

    pmA = new PeerManager({
      selfId: 'peer-a', // polite ('peer-a' < 'peer-b')
      iceServers: [],
      callbacks: {
        sendSignal: (type, payload, to) => {
          bus.push({
            to: to ?? 'peer-b',
            env: { type, from: 'peer-a', to, epoch: 1, seq: ++seqA, payload },
          });
        },
      },
    });

    pmB = new PeerManager({
      selfId: 'peer-b', // impolite
      iceServers: [],
      callbacks: {
        sendSignal: (type, payload, to) => {
          bus.push({
            to: to ?? 'peer-a',
            env: { type, from: 'peer-b', to, epoch: 1, seq: ++seqB, payload },
          });
        },
      },
    });

    try {
      const recA = pmA.ensurePeer('peer-b');
      const recB = pmB.ensurePeer('peer-a');

      // Fire negotiationneeded simultaneously on both peers -> both enter makingOffer / have-local-offer
      recA.pc.onnegotiationneeded?.(new Event('negotiationneeded'));
      recB.pc.onnegotiationneeded?.(new Event('negotiationneeded'));

      // Drain signaling rounds until both sides settle
      for (let round = 0; round < 5 && bus.length > 0; round += 1) {
        const batch = bus.splice(0);
        await Promise.all(
          batch.map((msg) =>
            msg.to === 'peer-a' ? pmA.handleSignal(msg.env) : pmB.handleSignal(msg.env),
          ),
        );
        // Allow queued microtasks/negotiations to emit responses
        await new Promise((r) => setTimeout(r, 10));
      }

      expect(recA.pc.signalingState).toBe('stable');
      expect(recB.pc.signalingState).toBe('stable');
      expect(recA.dataChannel?.id).toBe(0);
      expect(recA.dataChannel?.negotiated).toBe(true);
      expect(recB.dataChannel?.id).toBe(0);
      expect(recB.dataChannel?.negotiated).toBe(true);
    } finally {
      await pmA.destroy();
      await pmB.destroy();
    }
  });

  it('supports trackless peer (localStream === null) negotiation and reaction fallback', async () => {
    const sentSignals: Array<{ type: string; to?: string }> = [];
    const pm = new PeerManager({
      selfId: 'trackless-a',
      iceServers: [],
      callbacks: {
        sendSignal: (type, _payload, to) => {
          sentSignals.push({ type, to });
        },
      },
    });

    try {
      await pm.setLocalStream(null, false, false);
      const rec = pm.ensurePeer('remote-b');
      const fakePc = rec.pc as unknown as FakeRTCPeerConnection;

      expect(fakePc.transceivers).toHaveLength(2);
      expect(rec.audioSender).not.toBeNull();
      expect(rec.videoSender).not.toBeNull();
      expect((rec.audioSender as unknown as FakeRTCRtpSender).track).toBeNull();
      expect((rec.videoSender as unknown as FakeRTCRtpSender).track).toBeNull();

      // Inbound offer from remote-b should answer cleanly even with null localStream
      await pm.handleSignal({
        type: 'offer',
        from: 'remote-b',
        epoch: 1,
        seq: 1,
        payload: { type: 'offer', sdp: 'v=0\r\nremote-offer' },
      });

      expect(sentSignals.some((s) => s.type === 'answer' && s.to === 'remote-b')).toBe(true);
      expect(fakePc.signalingState).toBe('stable');

      // Reaction falls back to Realtime when DataChannel is not open, and uses DataChannel once open
      const fallbackSpy = vi.fn(async () => undefined);
      const mode1 = await pm.sendReaction(
        { id: 'r1', emoji: '🎉', timestamp: 1 },
        fallbackSpy,
      );
      expect(mode1).toBe('realtime');
      expect(fallbackSpy).toHaveBeenCalledTimes(1);

      (rec.dataChannel as unknown as FakeRTCDataChannel).readyState = 'open';
      const mode2 = await pm.sendReaction(
        { id: 'r2', emoji: '🔥', timestamp: 2 },
        fallbackSpy,
      );
      expect(mode2).toBe('datachannel');
      expect(fallbackSpy).toHaveBeenCalledTimes(1);
      expect((rec.dataChannel as unknown as FakeRTCDataChannel).sentMessages).toHaveLength(1);
    } finally {
      await pm.destroy();
    }
  });

  it('handles screen share start -> peer joins mid-share -> screen track onended with camera OFF vs ON', async () => {
    const shareEvents: Array<{ active: boolean; stream: MediaStream | null }> = [];
    const pm = new PeerManager({
      selfId: 'presenter',
      iceServers: [],
      callbacks: {
        sendSignal: () => undefined,
        onScreenShareChange: (active, stream) => {
          shareEvents.push({ active, stream });
        },
      },
    });

    try {
      const camAudio = new FakeMediaStreamTrack('audio', 'cam-a');
      const camVideo = new FakeMediaStreamTrack('video', 'cam-v');
      const camStream = new FakeMediaStream([camAudio, camVideo]) as unknown as MediaStream;

      // Case 1: Camera OFF initially
      await pm.setLocalStream(camStream, true, false);
      const peer1 = pm.ensurePeer('peer-1');
      await Promise.resolve();
      expect((peer1.videoSender as unknown as FakeRTCRtpSender).track).toBeNull();

      // Start screen share -> peer-1 receives screen track
      const screenTrack1 = new FakeMediaStreamTrack('video', 'screen-1');
      const screenStream1 = new FakeMediaStream([screenTrack1]) as unknown as MediaStream;
      await pm.startScreenShare(screenStream1);
      expect((peer1.videoSender as unknown as FakeRTCRtpSender).track?.id).toBe('screen-1');

      // Peer-2 joins mid-share -> immediately gets screen track
      const peer2 = pm.ensurePeer('peer-2');
      await Promise.resolve();
      expect((peer2.videoSender as unknown as FakeRTCRtpSender).track?.id).toBe('screen-1');

      // Screen track ends via browser UI (onended) while camera is OFF -> both revert to null
      screenTrack1.onended?.();
      await new Promise((r) => setTimeout(r, 10));
      expect((peer1.videoSender as unknown as FakeRTCRtpSender).track).toBeNull();
      expect((peer2.videoSender as unknown as FakeRTCRtpSender).track).toBeNull();
      expect(pm.isScreenSharing()).toBe(false);

      // Case 2: Turn camera ON, start screen share, then end screen share -> both revert to camVideo
      await pm.setVideoEnabled(true);
      expect((peer1.videoSender as unknown as FakeRTCRtpSender).track?.id).toBe('cam-v');

      const screenTrack2 = new FakeMediaStreamTrack('video', 'screen-2');
      const screenStream2 = new FakeMediaStream([screenTrack2]) as unknown as MediaStream;
      await pm.startScreenShare(screenStream2);
      expect((peer1.videoSender as unknown as FakeRTCRtpSender).track?.id).toBe('screen-2');
      expect((peer2.videoSender as unknown as FakeRTCRtpSender).track?.id).toBe('screen-2');

      screenTrack2.onended?.();
      await new Promise((r) => setTimeout(r, 10));
      expect((peer1.videoSender as unknown as FakeRTCRtpSender).track?.id).toBe('cam-v');
      expect((peer2.videoSender as unknown as FakeRTCRtpSender).track?.id).toBe('cam-v');
      expect(shareEvents.map((e) => e.active)).toEqual([true, false, true, false]);
    } finally {
      await pm.destroy();
    }
  });

  it('keeps removePeer and destroy idempotent mid-negotiation with zero unhandled rejections', async () => {
    const removedIds: string[] = [];
    const emittedSignals: SignalEnvelope<unknown>[] = [];

    const pm = new PeerManager({
      selfId: 'self',
      iceServers: [],
      callbacks: {
        sendSignal: (type, payload, to) => {
          emittedSignals.push({ type, from: 'self', to, epoch: 1, seq: 1, payload });
        },
        onPeerRemoved: (id) => removedIds.push(id),
      },
    });

    const rec = pm.ensurePeer('slow-peer');
    const fakePc = rec.pc as unknown as FakeRTCPeerConnection;

    let releaseRemote!: () => void;
    fakePc.setRemoteHook = () =>
      new Promise<void>((resolve) => {
        releaseRemote = resolve;
      });

    // Start offer handling mid-flight
    const inFlightOffer = pm.handleSignal({
      type: 'offer',
      from: 'slow-peer',
      epoch: 1,
      seq: 1,
      payload: { type: 'offer', sdp: 'v=0\r\nslow' },
    });

    await new Promise((r) => setTimeout(r, 5));

    // Concurrently call removePeer twice and destroy twice while setRemoteDescription is awaiting
    const r1 = pm.removePeer('slow-peer');
    const r2 = pm.removePeer('slow-peer');
    const d1 = pm.destroy();
    const d2 = pm.destroy();

    releaseRemote();
    await expect(Promise.all([inFlightOffer, r1, r2, d1, d2])).resolves.toBeDefined();

    expect(removedIds).toEqual(['slow-peer']);
    expect(fakePc.closed).toBe(true);
    expect((rec.dataChannel as unknown as FakeRTCDataChannel | null)).toBeNull();
    expect(emittedSignals).toHaveLength(0);
    expect(() => pm.ensurePeer('another-peer')).toThrow(/destroyed/);
  });

  it('caps pending ICE candidates at 200 inside PeerManager handleSignal before remoteDescription', async () => {
    const pm = new PeerManager({
      selfId: 'peer-1',
      iceServers: [],
      callbacks: { sendSignal: () => undefined },
    });

    try {
      const rec = pm.ensurePeer('peer-2');
      for (let i = 0; i < 230; i += 1) {
        await pm.handleSignal({
          type: 'ice-candidate',
          from: 'peer-2',
          epoch: 1,
          seq: i + 1,
          payload: {
            candidate: {
              candidate: `candidate:${i} 1 udp 2122260223 127.0.0.1 ${5000 + i} typ host`,
              sdpMid: '0',
              sdpMLineIndex: 0,
            },
          },
        });
      }

      expect(rec.negotiationState.pendingIceCandidates).toHaveLength(
        MAX_PENDING_ICE_CANDIDATES,
      );
    } finally {
      await pm.destroy();
    }
  });

  it('skips queuing ignored-offer ICE candidates while !remoteDescription and isolates flush errors so valid candidates still apply', async () => {
    const pc = new FakeRTCPeerConnection();
    const state = createNegotiationState(false); // impolite
    state.makingOffer = true;

    // 1. Colliding offer ignored while remoteDescription is still null
    const offerRes = await handleRemoteDescription(
      pc as unknown as Parameters<typeof handleRemoteDescription>[0],
      state,
      { type: 'offer', sdp: 'v=0\r\ncolliding' },
      () => undefined,
    );
    expect(offerRes.ignored).toBe(true);
    expect(state.ignoreOffer).toBe(true);

    // Candidate for ignored offer arrives while !pc.remoteDescription -> NOT queued
    const appliedIgnored = await queueOrApplyIceCandidate(
      pc as unknown as Parameters<typeof queueOrApplyIceCandidate>[0],
      state,
      { candidate: 'candidate:ignored 1 udp 1 127.0.0.1 9000 typ host', sdpMid: '0' },
    );
    expect(appliedIgnored).toBe(false);
    expect(state.pendingIceCandidates).toHaveLength(0);

    // 2. Verify flushPendingIceCandidates isolates per-candidate errors so valid queued candidates still flush
    state.ignoreOffer = false;
    state.makingOffer = false;
    await queueOrApplyIceCandidate(
      pc as unknown as Parameters<typeof queueOrApplyIceCandidate>[0],
      state,
      { candidate: 'candidate:bad 1 udp 1 127.0.0.1 9001 typ host', sdpMid: '0' },
    );
    await queueOrApplyIceCandidate(
      pc as unknown as Parameters<typeof queueOrApplyIceCandidate>[0],
      state,
      { candidate: 'candidate:good 1 udp 1 127.0.0.1 9002 typ host', sdpMid: '0' },
    );
    expect(state.pendingIceCandidates).toHaveLength(2);

    const origAddIce = pc.addIceCandidate.bind(pc);
    pc.addIceCandidate = async (candidate?: RTCIceCandidateInit | null) => {
      if (candidate?.candidate?.includes('candidate:bad')) {
        throw new Error('OperationError: Unknown ufrag');
      }
      return origAddIce(candidate);
    };

    const answerRes = await handleRemoteDescription(
      pc as unknown as Parameters<typeof handleRemoteDescription>[0],
      state,
      { type: 'answer', sdp: 'v=0\r\nanswer' },
      () => undefined,
    );
    expect(answerRes).toEqual({ ignored: false, answered: false });
    expect(state.pendingIceCandidates).toHaveLength(0);
    expect(pc.addedCandidates.map((c) => c.candidate)).toEqual([
      'candidate:good 1 udp 1 127.0.0.1 9002 typ host',
    ]);
  });
});

// ---------------------------------------------------------------------------
// 3. Mock Server Protocol Edge Cases (ephemeral port 54399, never 54321)
// ---------------------------------------------------------------------------

function encodeClientWsFrame(opts: {
  fin?: boolean;
  opcode?: number;
  payload: Buffer | string;
}): Buffer {
  const fin = opts.fin ?? true;
  const opcode = opts.opcode ?? 0x1;
  const buf = Buffer.isBuffer(opts.payload)
    ? opts.payload
    : Buffer.from(opts.payload, 'utf8');
  const len = buf.length;
  const maskKey = crypto.randomBytes(4);

  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = (fin ? 0x80 : 0x00) | opcode;
    header[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = (fin ? 0x80 : 0x00) | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = (fin ? 0x80 : 0x00) | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  const masked = Buffer.from(buf);
  for (let i = 0; i < masked.length; i += 1) {
    masked[i] ^= maskKey[i & 3];
  }
  return Buffer.concat([header, maskKey, masked]);
}

function connectRawWs(
  port: number,
  wsPath = '/realtime/v1/websocket?vsn=2.0.0',
): Promise<{
  socket: net.Socket;
  sendFrame: (opts: { fin?: boolean; opcode?: number; payload: Buffer | string }) => void;
  nextFrame: (label?: string, timeoutMs?: number) => Promise<{ opcode: number; payload: Buffer }>;
}> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const key = crypto.randomBytes(16).toString('base64');
    let upgraded = false;
    let rx = Buffer.alloc(0);
    const frames: Array<{ opcode: number; payload: Buffer }> = [];
    const waiters: Array<(f: { opcode: number; payload: Buffer }) => void> = [];

    const pump = () => {
      while (rx.length >= 2) {
        const b0 = rx[0];
        const b1 = rx[1];
        const opcode = b0 & 0x0f;
        let len = b1 & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (rx.length < 4) break;
          len = rx.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (rx.length < 10) break;
          len = Number(rx.readBigUInt64BE(2));
          offset = 10;
        }
        if (rx.length < offset + len) break;
        const payload = Buffer.from(rx.subarray(offset, offset + len));
        rx = rx.subarray(offset + len);
        const frame = { opcode, payload };
        if (waiters.length > 0) {
          waiters.shift()!(frame);
        } else {
          frames.push(frame);
        }
      }
    };

    socket.on('connect', () => {
      socket.write(
        [
          `GET ${wsPath} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n'),
      );
    });

    socket.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      if (!upgraded) {
        const idx = rx.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const headers = rx.subarray(0, idx).toString('utf8');
        if (!headers.includes('101 Switching Protocols')) {
          reject(new Error(`WebSocket upgrade failed: ${headers}`));
          return;
        }
        rx = rx.subarray(idx + 4);
        upgraded = true;
        resolve({
          socket,
          sendFrame: (opts) => socket.write(encodeClientWsFrame(opts)),
          nextFrame: (label = 'frame', timeoutMs = 3000) => {
            if (frames.length > 0) {
              return Promise.resolve(frames.shift()!);
            }
            return new Promise((res, rej) => {
              const t = setTimeout(() => rej(new Error(`WS frame timeout (${label})`)), timeoutMs);
              waiters.push((f) => {
                clearTimeout(t);
                res(f);
              });
            });
          },
        });
      }
      if (upgraded) {
        pump();
      }
    });

    socket.on('error', reject);
  });
}

async function waitForMockHealth(baseUrl: string): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    try {
      const resp = await fetch(`${baseUrl}/health`);
      if (resp.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Mock Supabase server did not become healthy in time');
}

describe('Adversarial Probes: Mock Supabase Server Protocol', () => {
  let proc: ChildProcess | null = null;
  const mockPort = 54399;
  const baseUrl = `http://127.0.0.1:${mockPort}`;

  afterEach(() => {
    if (proc && !proc.killed) {
      proc.kill('SIGTERM');
      proc = null;
    }
  });

  it('handles PostgREST .single() 406 PGRST116, .maybeSingle() null, passcode verification, fragmented 4KB+ WS frames, and disconnect leaves', async () => {
    const serverScript = path.resolve(__dirname, '../e2e/supabase-mock-server.mjs');
    proc = spawn(process.execPath, [serverScript], {
      env: {
        ...process.env,
        MOCK_SUPABASE_HOST: '127.0.0.1',
        MOCK_SUPABASE_PORT: String(mockPort),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    await waitForMockHealth(baseUrl);

    const supabase = createClient(baseUrl, 'e2e-anon-key', {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });

    // 1. PostgREST .single() vs .maybeSingle()
    const singleMissing = await supabase
      .from('rooms')
      .select('*')
      .eq('code', 'NOPE1234')
      .single();
    expect(singleMissing.status).toBe(406);
    expect(singleMissing.error?.code).toBe('PGRST116');

    const maybeMissing = await supabase
      .from('rooms')
      .select('*')
      .eq('code', 'NOPE1234')
      .maybeSingle();
    expect(maybeMissing.error).toBeNull();
    expect(maybeMissing.data).toBeNull();

    // 2. Passcode hash check via roomService createRoom + joinRoom
    const created = await createRoom(
      {
        code: 'PROBE999',
        title: 'Mock Probe',
        hostId: 'host-probe',
        passcode: 'correct-horse',
      },
      supabase,
    );
    expect(created.isPersistent).toBe(true);
    expect(created.hasPasscode).toBe(true);

    await expect(
      joinRoom({ code: 'PROBE999', passcode: 'wrong-pass' }, supabase),
    ).rejects.toThrow('Incorrect meeting passcode.');

    const joined = await joinRoom(
      { code: 'PROBE999', passcode: 'correct-horse' },
      supabase,
    );
    expect(joined.id).toBe(created.id);

    // 3. Raw WebSocket: fragmented frames, >125-byte 16-bit extended 4KB+ SDP, tiny TCP splits, interleaved ping/pong, disconnect -> presence_diff leaves
    const clientA = await connectRawWs(mockPort);
    const clientB = await connectRawWs(mockPort);

    try {
      clientA.sendFrame({
        payload: JSON.stringify([
          '1',
          '1',
          'room:PROBE999',
          'phx_join',
          { config: { broadcast: { self: false }, presence: { key: 'peer-a' } } },
        ]),
      });
      expect(JSON.parse((await clientA.nextFrame('A:phx_reply')).payload.toString('utf8'))[3]).toBe('phx_reply');
      expect(JSON.parse((await clientA.nextFrame('A:presence_state')).payload.toString('utf8'))[3]).toBe('presence_state');

      clientB.sendFrame({
        payload: JSON.stringify([
          '1',
          '1',
          'room:PROBE999',
          'phx_join',
          { config: { broadcast: { self: false }, presence: { key: 'peer-b' } } },
        ]),
      });
      await clientB.nextFrame('B:phx_reply'); // phx_reply
      await clientB.nextFrame('B:presence_state'); // presence_state

      clientB.sendFrame({
        payload: JSON.stringify([
          '1',
          '2',
          'room:PROBE999',
          'presence',
          { type: 'presence', event: 'track', payload: { participantId: 'peer-b', displayName: 'Peer B' } },
        ]),
      });
      await clientB.nextFrame('B:track_reply'); // phx_reply
      const joinDiff = JSON.parse((await clientA.nextFrame('A:joinDiff')).payload.toString('utf8'));
      expect(joinDiff[3]).toBe('presence_diff');
      expect(joinDiff[4].joins['peer-b']).toBeDefined();
      await clientB.nextFrame('B:joinDiff'); // own presence_diff

      // Fragmented 4.6KB SDP payload with tiny TCP chunks + interleaved ping
      const largeSdp = 'v=0\r\n' + 'a=candidate:'.padEnd(4600, 'x');
      const fullPayload = Buffer.from(
        JSON.stringify([
          '1',
          '3',
          'room:PROBE999',
          'broadcast',
          {
            type: 'broadcast',
            event: 'signal',
            payload: {
              type: 'offer',
              from: 'peer-a',
              epoch: 1,
              seq: 1,
              payload: { type: 'offer', sdp: largeSdp },
            },
          },
        ]),
        'utf8',
      );
      expect(fullPayload.length).toBeGreaterThan(4500);
      const splitPoint = Math.floor(fullPayload.length / 2);

      const frag1 = encodeClientWsFrame({
        fin: false,
        opcode: 0x1,
        payload: fullPayload.subarray(0, splitPoint),
      });
      const ping = encodeClientWsFrame({
        fin: true,
        opcode: 0x9,
        payload: Buffer.from('ping-test'),
      });
      const frag2 = encodeClientWsFrame({
        fin: true,
        opcode: 0x0,
        payload: fullPayload.subarray(splitPoint),
      });

      const chunkSize = Math.ceil(frag1.length / 4);
      for (let i = 0; i < frag1.length; i += chunkSize) {
        clientA.socket.write(frag1.subarray(i, i + chunkSize));
        await new Promise((r) => setTimeout(r, 5));
      }
      clientA.socket.write(ping);
      clientA.socket.write(frag2);

      const pong = await clientA.nextFrame('A:pong');
      expect(pong.opcode).toBe(0xA);
      expect(pong.payload.toString('utf8')).toBe('ping-test');

      const forwarded = JSON.parse((await clientB.nextFrame('B:forwarded')).payload.toString('utf8'));
      expect(forwarded[3]).toBe('broadcast');
      expect(forwarded[4].payload.payload.sdp).toBe(largeSdp);

      // Clean WebSocket close (0x8) on B -> triggers presence_diff leaves on A
      clientB.sendFrame({ opcode: 0x8, payload: Buffer.from([0x03, 0xe8]) });
      const closeEcho = await clientB.nextFrame('B:closeEcho');
      expect(closeEcho.opcode).toBe(0x8);
      const leaveDiff = JSON.parse((await clientA.nextFrame('A:leaveDiff')).payload.toString('utf8'));
      expect(leaveDiff[3]).toBe('presence_diff');
      expect(leaveDiff[4].leaves['peer-b']).toBeDefined();

      // Abrupt TCP disconnect (socket.destroy() without 0x8 close frame) on C -> immediately triggers presence_diff leaves on A
      const clientC = await connectRawWs(mockPort);
      try {
        clientC.sendFrame({
          payload: JSON.stringify([
            '1',
            '1',
            'room:PROBE999',
            'phx_join',
            { config: { broadcast: { self: false }, presence: { key: 'peer-c' } } },
          ]),
        });
        await clientC.nextFrame('C:phx_reply');
        await clientC.nextFrame('C:presence_state');

        clientC.sendFrame({
          payload: JSON.stringify([
            '1',
            '2',
            'room:PROBE999',
            'presence',
            { type: 'presence', event: 'track', payload: { participantId: 'peer-c', displayName: 'Peer C' } },
          ]),
        });
        await clientC.nextFrame('C:track_reply');
        await clientC.nextFrame('C:joinDiff');
        const joinDiffC = JSON.parse((await clientA.nextFrame('A:joinDiffC')).payload.toString('utf8'));
        expect(joinDiffC[3]).toBe('presence_diff');
        expect(joinDiffC[4].joins['peer-c']).toBeDefined();

        // Destroy clientC TCP socket abruptly without sending WebSocket 0x8 close frame
        clientC.socket.destroy();
        const abruptLeaveDiff = JSON.parse((await clientA.nextFrame('A:abruptLeaveDiffC')).payload.toString('utf8'));
        expect(abruptLeaveDiff[3]).toBe('presence_diff');
        expect(abruptLeaveDiff[4].leaves['peer-c']).toBeDefined();
      } finally {
        clientC.socket.destroy();
      }
    } finally {
      clientA.socket.destroy();
      clientB.socket.destroy();
    }
  }, 15_000);
});
