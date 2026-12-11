import type {
  IceCandidateSignalPayload,
  PeerConnectionStatus,
  PeerTransportStats,
  ReactionPayload,
  SdpSignalPayload,
  SignalEnvelope,
  SignalType,
  VideoQualityMode,
} from '../../types/meeting';
import { acquireScreenShare, stopMediaStream } from './mediaDevices';
import {
  createNegotiationState,
  enqueuePeerOperation,
  handleNegotiationNeeded,
  handleRemoteDescription,
  isPolitePeer,
  queueOrApplyIceCandidate,
  type NegotiationState,
} from './perfectNegotiation';
import { collectPeerStats, type StatsSnapshot } from './statsMonitor';

const STATS_POLL_INTERVAL_MS = 3000;

export interface PeerRecord {
  peerId: string;
  pc: RTCPeerConnection;
  negotiationState: NegotiationState;
  audioSender: RTCRtpSender | null;
  videoSender: RTCRtpSender | null;
  dataChannel: RTCDataChannel | null;
  remoteStream: MediaStream;
  lastStatsSnapshot?: StatsSnapshot;
  closed: boolean;
}

export interface PeerManagerCallbacks {
  sendSignal: (
    type: SignalType,
    payload: unknown,
    to?: string,
  ) => Promise<unknown> | void;
  onRemoteStream?: (peerId: string, stream: MediaStream) => void;
  onConnectionStateChange?: (peerId: string, status: PeerConnectionStatus) => void;
  onTelemetry?: (stats: PeerTransportStats[]) => void;
  onReaction?: (peerId: string, reaction: ReactionPayload) => void;
  onScreenShareChange?: (active: boolean, stream: MediaStream | null) => void;
  onPeerRemoved?: (peerId: string) => void;
}

export interface PeerManagerOptions {
  selfId: string;
  iceServers: RTCIceServer[];
  callbacks: PeerManagerCallbacks;
}

interface DataChannelPacket {
  kind: 'reaction' | 'ping';
  payload?: ReactionPayload;
  timestamp?: number;
}

function getQualityEncodingParams(mode: VideoQualityMode): {
  maxBitrate: number;
  scaleResolutionDownBy: number;
  maxFramerate?: number;
} {
  switch (mode) {
    case 'ultra-low':
      return { maxBitrate: 120_000, scaleResolutionDownBy: 4, maxFramerate: 15 };
    case 'low':
      return { maxBitrate: 250_000, scaleResolutionDownBy: 3 };
    case 'medium':
      return { maxBitrate: 600_000, scaleResolutionDownBy: 2 };
    case 'high':
    default:
      return { maxBitrate: 1_500_000, scaleResolutionDownBy: 1 };
  }
}

export class PeerManager {
  private readonly selfId: string;
  private readonly iceServers: RTCIceServer[];
  private readonly callbacks: PeerManagerCallbacks;
  private readonly peers = new Map<string, PeerRecord>();
  private readonly latestTelemetry = new Map<string, PeerTransportStats>();

  private cameraAudioTrack: MediaStreamTrack | null = null;
  private cameraVideoTrack: MediaStreamTrack | null = null;
  private screenStream: MediaStream | null = null;
  private screenTrack: MediaStreamTrack | null = null;
  private audioEnabled = true;
  private videoEnabled = true;
  private qualityMode: VideoQualityMode = 'high';
  private statsTimerId: ReturnType<typeof setInterval> | null = null;
  private destroyed = false;

  constructor(options: PeerManagerOptions) {
    this.selfId = options.selfId;
    this.iceServers = options.iceServers;
    this.callbacks = options.callbacks;
    this.startStatsPolling();
  }

  private getActiveAudioTrack(): MediaStreamTrack | null {
    return this.audioEnabled ? this.cameraAudioTrack : null;
  }

  private getActiveVideoTrack(): MediaStreamTrack | null {
    return this.screenTrack ?? (this.videoEnabled ? this.cameraVideoTrack : null);
  }

  private emitSignal(
    remoteId: string,
    type: SignalType,
    payload: unknown,
  ): Promise<void> {
    if (this.destroyed) {
      return Promise.resolve();
    }
    return Promise.resolve(this.callbacks.sendSignal(type, payload, remoteId)).then(
      () => undefined,
      () => undefined,
    );
  }

  private startStatsPolling(): void {
    if (this.statsTimerId !== null) {
      return;
    }
    this.statsTimerId = setInterval(() => {
      void this.collectAllStats();
    }, STATS_POLL_INTERVAL_MS);
  }

  async collectAllStats(): Promise<PeerTransportStats[]> {
    if (this.destroyed || this.peers.size === 0) {
      return [];
    }

    const results: PeerTransportStats[] = [];
    const activePeers = Array.from(this.peers.values()).filter((p) => !p.closed);

    await Promise.all(
      activePeers.map(async (peer) => {
        const { telemetry, snapshot } = await collectPeerStats(
          peer.peerId,
          peer.pc,
          peer.lastStatsSnapshot,
        );
        if (!peer.closed) {
          peer.lastStatsSnapshot = snapshot;
          this.latestTelemetry.set(peer.peerId, telemetry);
          results.push(telemetry);
        }
      }),
    );

    if (!this.destroyed && results.length > 0) {
      this.callbacks.onTelemetry?.(results);
    }

    return results;
  }

  getTelemetrySnapshot(): PeerTransportStats[] {
    return Array.from(this.latestTelemetry.values());
  }

  getPeerIds(): string[] {
    return Array.from(this.peers.keys());
  }

  getPeerConnection(peerId: string): RTCPeerConnection | null {
    return this.peers.get(peerId)?.pc ?? null;
  }

  getRemoteStream(peerId: string): MediaStream | null {
    return this.peers.get(peerId)?.remoteStream ?? null;
  }

  ensurePeer(remoteId: string): PeerRecord {
    if (this.destroyed) {
      throw new Error('Cannot create peer connection after PeerManager is destroyed.');
    }

    const existing = this.peers.get(remoteId);
    if (existing && !existing.closed) {
      return existing;
    }

    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
    });

    const polite = isPolitePeer(this.selfId, remoteId);
    const negotiationState = createNegotiationState(polite);
    const remoteStream = new MediaStream();

    // Pre-create bidirectional sendrecv transceivers so trackless peers & screen-share swaps work without SDP glare.
    const audioTransceiver = pc.addTransceiver('audio', { direction: 'sendrecv' });
    const videoTransceiver = pc.addTransceiver('video', { direction: 'sendrecv' });
    const audioSender = audioTransceiver.sender ?? null;
    const videoSender = videoTransceiver.sender ?? null;

    // Pre-create negotiated DataChannel on both sides (id: 0) with zero SDP datachannel glare.
    let dataChannel: RTCDataChannel | null = null;
    try {
      dataChannel = pc.createDataChannel('telemetry', {
        negotiated: true,
        id: 0,
      });
    } catch {
      dataChannel = null;
    }

    const record: PeerRecord = {
      peerId: remoteId,
      pc,
      negotiationState,
      audioSender,
      videoSender,
      dataChannel,
      remoteStream,
      closed: false,
    };

    this.peers.set(remoteId, record);

    if (audioSender) {
      void audioSender.replaceTrack(this.getActiveAudioTrack()).catch(() => undefined);
    }
    if (videoSender) {
      void videoSender.replaceTrack(this.getActiveVideoTrack()).catch(() => undefined);
      void this.applyVideoQualityToSender(videoSender, this.qualityMode);
    }

    if (dataChannel) {
      dataChannel.onmessage = (event: MessageEvent) => {
        if (record.closed || typeof event.data !== 'string') {
          return;
        }
        try {
          const packet = JSON.parse(event.data) as DataChannelPacket;
          if (packet.kind === 'reaction' && packet.payload) {
            this.callbacks.onReaction?.(remoteId, packet.payload);
          }
        } catch {
          // Ignore malformed DataChannel frames
        }
      };
    }

    pc.ontrack = (event: RTCTrackEvent) => {
      if (record.closed) {
        return;
      }
      const streamTracks = record.remoteStream.getTracks();
      if (!streamTracks.some((t) => t.id === event.track.id)) {
        record.remoteStream.addTrack(event.track);
      }
      this.callbacks.onRemoteStream?.(remoteId, record.remoteStream);
    };

    pc.onicecandidate = (event: RTCPeerConnectionIceEvent) => {
      if (record.closed || !event.candidate) {
        return;
      }
      const init = event.candidate.toJSON();
      if (!init.candidate) {
        return;
      }
      const payload: IceCandidateSignalPayload = { candidate: init };
      void this.emitSignal(remoteId, 'ice-candidate', payload);
    };

    pc.onconnectionstatechange = () => {
      if (record.closed) {
        return;
      }
      const status = (pc.connectionState ?? 'new') as PeerConnectionStatus;
      this.callbacks.onConnectionStateChange?.(remoteId, status);
      void this.collectAllStats();
    };

    pc.onnegotiationneeded = () => {
      if (record.closed || this.destroyed) {
        return;
      }
      void handleNegotiationNeeded(pc, negotiationState, async (description) => {
        if (record.closed || this.destroyed) {
          return;
        }
        const signalType: SignalType =
          description.type === 'offer' ? 'offer' : 'answer';
        const payload: SdpSignalPayload = {
          type: description.type,
          sdp: description.sdp,
        };
        await this.emitSignal(remoteId, signalType, payload);
      }).catch(() => undefined);
    };

    return record;
  }

  async syncPeers(remotePeerIds: string[]): Promise<void> {
    if (this.destroyed) {
      return;
    }
    const desiredSet = new Set(remotePeerIds.filter((id) => id !== this.selfId));

    for (const existingId of Array.from(this.peers.keys())) {
      if (!desiredSet.has(existingId)) {
        await this.removePeer(existingId);
      }
    }

    for (const remoteId of desiredSet) {
      this.ensurePeer(remoteId);
    }
  }

  async handleSignal(envelope: SignalEnvelope<unknown>): Promise<void> {
    if (this.destroyed || envelope.from === this.selfId) {
      return;
    }

    if (envelope.type === 'offer' || envelope.type === 'answer') {
      const peer =
        envelope.type === 'offer'
          ? this.ensurePeer(envelope.from)
          : this.peers.get(envelope.from);
      if (!peer || peer.closed) {
        return;
      }

      const payload = envelope.payload as SdpSignalPayload;
      if (!payload || typeof payload.type !== 'string') {
        return;
      }

      await handleRemoteDescription(
        peer.pc,
        peer.negotiationState,
        { type: payload.type, sdp: payload.sdp },
        async (description) => {
          if (peer.closed || this.destroyed) {
            return;
          }
          const signalType: SignalType =
            description.type === 'offer' ? 'offer' : 'answer';
          await this.emitSignal(envelope.from, signalType, {
            type: description.type,
            sdp: description.sdp,
          } satisfies SdpSignalPayload);
        },
      );
      return;
    }

    if (envelope.type === 'ice-candidate') {
      const peer = this.ensurePeer(envelope.from);
      if (!peer || peer.closed) {
        return;
      }
      const raw = envelope.payload as
        | IceCandidateSignalPayload
        | RTCIceCandidateInit
        | null;
      if (!raw) {
        return;
      }
      const candidate =
        'candidate' in raw &&
        typeof raw.candidate === 'object' &&
        raw.candidate !== null
          ? raw.candidate
          : (raw as RTCIceCandidateInit);

      await queueOrApplyIceCandidate(peer.pc, peer.negotiationState, candidate);
    }
  }

  async setLocalStream(
    stream: MediaStream | null,
    audioEnabled: boolean,
    videoEnabled: boolean,
  ): Promise<void> {
    this.cameraAudioTrack = stream?.getAudioTracks()[0] ?? null;
    this.cameraVideoTrack = stream?.getVideoTracks()[0] ?? null;
    this.audioEnabled = audioEnabled;
    this.videoEnabled = videoEnabled;

    if (this.cameraAudioTrack) {
      this.cameraAudioTrack.enabled = audioEnabled;
    }
    if (this.cameraVideoTrack) {
      this.cameraVideoTrack.enabled = videoEnabled;
    }

    await Promise.all([
      this.syncOutgoingAudioTracks(),
      this.syncOutgoingVideoTracks(),
    ]);
  }

  async setAudioEnabled(enabled: boolean): Promise<void> {
    this.audioEnabled = enabled;
    if (this.cameraAudioTrack) {
      this.cameraAudioTrack.enabled = enabled;
    }
    await this.syncOutgoingAudioTracks();
  }

  async setVideoEnabled(enabled: boolean): Promise<void> {
    this.videoEnabled = enabled;
    if (this.cameraVideoTrack) {
      this.cameraVideoTrack.enabled = enabled;
    }
    await this.syncOutgoingVideoTracks();
  }

  private async syncOutgoingAudioTracks(): Promise<void> {
    const track = this.getActiveAudioTrack();
    await Promise.all(
      Array.from(this.peers.values())
        .filter((p) => !p.closed && p.audioSender)
        .map((p) => p.audioSender!.replaceTrack(track).catch(() => undefined)),
    );
  }

  private async syncOutgoingVideoTracks(): Promise<void> {
    const track = this.getActiveVideoTrack();
    await Promise.all(
      Array.from(this.peers.values())
        .filter((p) => !p.closed && p.videoSender)
        .map((p) => p.videoSender!.replaceTrack(track).catch(() => undefined)),
    );
  }

  async startScreenShare(providedStream?: MediaStream): Promise<MediaStream> {
    if (this.screenTrack && this.screenStream) {
      return this.screenStream;
    }

    const stream = providedStream ?? (await acquireScreenShare());
    const track = stream.getVideoTracks()[0] ?? null;
    if (!track) {
      stopMediaStream(stream);
      throw new Error('Selected screen share has no video track.');
    }

    this.screenStream = stream;
    this.screenTrack = track;

    track.onended = () => {
      void this.stopScreenShare();
    };

    await this.syncOutgoingVideoTracks();
    this.callbacks.onScreenShareChange?.(true, stream);
    return stream;
  }

  async stopScreenShare(): Promise<void> {
    if (!this.screenTrack && !this.screenStream) {
      return;
    }

    const oldTrack = this.screenTrack;
    const oldStream = this.screenStream;
    this.screenTrack = null;
    this.screenStream = null;

    if (oldTrack) {
      oldTrack.onended = null;
    }
    stopMediaStream(oldStream);

    await this.syncOutgoingVideoTracks();
    this.callbacks.onScreenShareChange?.(false, null);
  }

  isScreenSharing(): boolean {
    return this.screenTrack !== null;
  }

  getScreenStream(): MediaStream | null {
    return this.screenStream;
  }

  async applyVideoQuality(mode: VideoQualityMode): Promise<void> {
    this.qualityMode = mode;
    await Promise.all(
      Array.from(this.peers.values())
        .filter((p) => !p.closed && p.videoSender)
        .map((p) => this.applyVideoQualityToSender(p.videoSender!, mode)),
    );
  }

  private async applyVideoQualityToSender(
    sender: RTCRtpSender,
    mode: VideoQualityMode,
  ): Promise<void> {
    try {
      if (typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') {
        return;
      }
      const params = sender.getParameters();
      const target = getQualityEncodingParams(mode);
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      const updatedEncoding: RTCRtpEncodingParameters = {
        ...params.encodings[0],
        maxBitrate: target.maxBitrate,
        scaleResolutionDownBy: target.scaleResolutionDownBy,
      };
      if (target.maxFramerate !== undefined) {
        updatedEncoding.maxFramerate = target.maxFramerate;
      } else {
        delete updatedEncoding.maxFramerate;
      }
      params.encodings[0] = updatedEncoding;
      await sender.setParameters(params);
    } catch {
      // Some browsers or test environments restrict modifying RTCRtpEncodingParameters
    }
  }

  async sendReaction(
    payload: ReactionPayload,
    realtimeFallback: (payload: ReactionPayload) => Promise<void>,
  ): Promise<'datachannel' | 'realtime' | 'hybrid'> {
    const packet = JSON.stringify({ kind: 'reaction', payload } satisfies DataChannelPacket);
    const activePeers = Array.from(this.peers.values()).filter((p) => !p.closed);

    if (activePeers.length === 0) {
      return 'datachannel';
    }

    let sentViaDataChannel = 0;
    let needsRealtimeFallback = false;

    for (const peer of activePeers) {
      const dc = peer.dataChannel;
      if (dc && dc.readyState === 'open') {
        try {
          dc.send(packet);
          sentViaDataChannel += 1;
        } catch {
          needsRealtimeFallback = true;
        }
      } else {
        needsRealtimeFallback = true;
      }
    }

    if (needsRealtimeFallback) {
      await realtimeFallback(payload);
      return sentViaDataChannel > 0 ? 'hybrid' : 'realtime';
    }

    return 'datachannel';
  }

  async removePeer(peerId: string): Promise<void> {
    const peer = this.peers.get(peerId);
    if (!peer) {
      return;
    }

    this.peers.delete(peerId);
    this.latestTelemetry.delete(peerId);

    if (!peer.closed) {
      peer.closed = true;
      await enqueuePeerOperation(peer.negotiationState, async () => {
        if (peer.dataChannel) {
          peer.dataChannel.onmessage = null;
          peer.dataChannel.onopen = null;
          peer.dataChannel.onclose = null;
          peer.dataChannel.onerror = null;
          try {
            peer.dataChannel.close();
          } catch {
            // Ignore close errors
          }
          peer.dataChannel = null;
        }

        peer.pc.ontrack = null;
        peer.pc.onicecandidate = null;
        peer.pc.onconnectionstatechange = null;
        peer.pc.onnegotiationneeded = null;
        try {
          peer.pc.close();
        } catch {
          // Ignore close errors
        }

        for (const track of peer.remoteStream.getTracks()) {
          peer.remoteStream.removeTrack(track);
        }
      });
    }

    this.callbacks.onPeerRemoved?.(peerId);
  }

  async destroy(): Promise<void> {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;

    if (this.statsTimerId !== null) {
      clearInterval(this.statsTimerId);
      this.statsTimerId = null;
    }

    await this.stopScreenShare();
    await Promise.all(Array.from(this.peers.keys()).map((id) => this.removePeer(id)));
    this.latestTelemetry.clear();
  }
}
