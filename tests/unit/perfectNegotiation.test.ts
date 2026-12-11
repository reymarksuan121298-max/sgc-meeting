import { describe, expect, it, vi } from 'vitest';
import {
  MAX_PENDING_ICE_CANDIDATES,
  createNegotiationState,
  enqueuePeerOperation,
  flushPendingIceCandidates,
  handleNegotiationNeeded,
  handleRemoteDescription,
  isPolitePeer,
  queueOrApplyIceCandidate,
  type PeerNegotiationConnection,
} from '../../src/lib/webrtc/perfectNegotiation';

function createMockPeerConnection(
  overrides: Partial<PeerNegotiationConnection> = {},
): PeerNegotiationConnection & {
  appliedCandidates: RTCIceCandidateInit[];
  remoteDescriptions: RTCSessionDescriptionInit[];
  localCalls: number;
  setSignalingState: (next: RTCSignalingState) => void;
  setRemoteDescValue: (desc: RTCSessionDescriptionInit | null) => void;
  setLocalDescValue: (desc: RTCSessionDescriptionInit | null) => void;
} {
  let signalingState: RTCSignalingState = overrides.signalingState ?? 'stable';
  let remoteDescription: RTCSessionDescriptionInit | RTCSessionDescription | null =
    overrides.remoteDescription ?? null;
  let localDescription: RTCSessionDescriptionInit | RTCSessionDescription | null =
    overrides.localDescription ?? null;

  const appliedCandidates: RTCIceCandidateInit[] = [];
  const remoteDescriptions: RTCSessionDescriptionInit[] = [];
  let localCalls = 0;

  return {
    get signalingState() {
      return signalingState;
    },
    get remoteDescription() {
      return remoteDescription;
    },
    get localDescription() {
      return localDescription;
    },
    appliedCandidates,
    remoteDescriptions,
    get localCalls() {
      return localCalls;
    },
    setSignalingState(next: RTCSignalingState) {
      signalingState = next;
    },
    setRemoteDescValue(desc: RTCSessionDescriptionInit | null) {
      remoteDescription = desc;
    },
    setLocalDescValue(desc: RTCSessionDescriptionInit | null) {
      localDescription = desc;
    },
    async setLocalDescription(desc?: RTCSessionDescriptionInit) {
      localCalls += 1;
      if (desc) {
        localDescription = desc;
      } else if (remoteDescription?.type === 'offer') {
        localDescription = { type: 'answer', sdp: 'v=0\r\nmock-answer' };
        signalingState = 'stable';
      } else {
        localDescription = { type: 'offer', sdp: 'v=0\r\nmock-offer' };
        signalingState = 'have-local-offer';
      }
    },
    async setRemoteDescription(desc: RTCSessionDescriptionInit) {
      remoteDescriptions.push(desc);
      remoteDescription = desc;
      if (desc.type === 'offer') {
        signalingState = 'have-remote-offer';
      } else if (desc.type === 'answer') {
        signalingState = 'stable';
      }
    },
    async addIceCandidate(candidate?: RTCIceCandidateInit | null) {
      if (candidate) {
        appliedCandidates.push(candidate);
      }
    },
    ...overrides,
  };
}

describe('perfectNegotiation', () => {
  describe('isPolitePeer', () => {
    it('assigns exactly one polite and one impolite peer for distinct IDs', () => {
      expect(isPolitePeer('peer-a', 'peer-b')).toBe(true);
      expect(isPolitePeer('peer-b', 'peer-a')).toBe(false);

      const id1 = '00000000-0000-4000-8000-000000000001';
      const id2 = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
      expect(isPolitePeer(id1, id2)).not.toBe(isPolitePeer(id2, id1));
    });

    it('returns false when comparing identical IDs', () => {
      expect(isPolitePeer('same-id', 'same-id')).toBe(false);
    });
  });

  describe('offer collision (glare) resolution', () => {
    it('polite peer accepts colliding offer during makingOffer and sends answer', async () => {
      const pc = createMockPeerConnection({ signalingState: 'have-local-offer' });
      const state = createNegotiationState(true);
      state.makingOffer = true;

      const sent: RTCSessionDescriptionInit[] = [];
      const result = await handleRemoteDescription(
        pc,
        state,
        { type: 'offer', sdp: 'remote-offer-sdp' },
        (desc) => {
          sent.push(desc);
        },
      );

      expect(result).toEqual({ ignored: false, answered: true });
      expect(state.ignoreOffer).toBe(false);
      expect(pc.remoteDescriptions).toEqual([
        { type: 'offer', sdp: 'remote-offer-sdp' },
      ]);
      expect(sent).toEqual([{ type: 'answer', sdp: 'v=0\r\nmock-answer' }]);
    });

    it('impolite peer ignores colliding offer when makingOffer is true', async () => {
      const pc = createMockPeerConnection({ signalingState: 'stable' });
      const state = createNegotiationState(false);
      state.makingOffer = true;

      const sendSpy = vi.fn();
      const result = await handleRemoteDescription(
        pc,
        state,
        { type: 'offer', sdp: 'remote-offer-sdp' },
        sendSpy,
      );

      expect(result).toEqual({ ignored: true, answered: false });
      expect(state.ignoreOffer).toBe(true);
      expect(pc.remoteDescriptions).toHaveLength(0);
      expect(sendSpy).not.toHaveBeenCalled();
    });

    it('impolite peer ignores colliding offer when signalingState is not stable', async () => {
      const pc = createMockPeerConnection({ signalingState: 'have-local-offer' });
      const state = createNegotiationState(false);

      const sendSpy = vi.fn();
      const result = await handleRemoteDescription(
        pc,
        state,
        { type: 'offer', sdp: 'remote-offer-sdp' },
        sendSpy,
      );

      expect(result).toEqual({ ignored: true, answered: false });
      expect(state.ignoreOffer).toBe(true);
      expect(pc.remoteDescriptions).toHaveLength(0);
      expect(sendSpy).not.toHaveBeenCalled();
    });

    it('impolite peer accepts non-colliding offer when stable and clears ignoreOffer', async () => {
      const pc = createMockPeerConnection({ signalingState: 'stable' });
      const state = createNegotiationState(false);
      state.ignoreOffer = true;

      const sent: RTCSessionDescriptionInit[] = [];
      const result = await handleRemoteDescription(
        pc,
        state,
        { type: 'offer', sdp: 'remote-offer-sdp' },
        (desc) => {
          sent.push(desc);
        },
      );

      expect(result).toEqual({ ignored: false, answered: true });
      expect(state.ignoreOffer).toBe(false);
      expect(sent).toHaveLength(1);
      expect(sent[0].type).toBe('answer');
    });
  });

  describe('ICE candidate buffering, cap, FIFO flush, and error suppression', () => {
    it('buffers up to MAX_PENDING_ICE_CANDIDATES (200) before remoteDescription and flushes FIFO', async () => {
      expect(MAX_PENDING_ICE_CANDIDATES).toBe(200);
      const pc = createMockPeerConnection();
      const state = createNegotiationState(true);

      for (let i = 0; i < 215; i += 1) {
        const applied = await queueOrApplyIceCandidate(pc, state, {
          candidate: `candidate:${i} 1 udp 2122260223 127.0.0.1 ${5000 + i} typ host`,
          sdpMid: '0',
          sdpMLineIndex: 0,
        });
        expect(applied).toBe(false);
      }

      expect(state.pendingIceCandidates).toHaveLength(200);
      expect(pc.appliedCandidates).toHaveLength(0);

      await handleRemoteDescription(
        pc,
        state,
        { type: 'offer', sdp: 'remote-offer' },
        () => undefined,
      );

      expect(state.pendingIceCandidates).toHaveLength(0);
      expect(pc.appliedCandidates).toHaveLength(200);
      expect(pc.appliedCandidates[0].candidate).toContain('candidate:0 ');
      expect(pc.appliedCandidates[199].candidate).toContain('candidate:199 ');
    });

    it('ignores empty/end-of-candidates entries', async () => {
      const pc = createMockPeerConnection({
        remoteDescription: { type: 'offer', sdp: 'offer' },
      });
      const state = createNegotiationState(true);

      expect(
        await queueOrApplyIceCandidate(pc, state, { candidate: '', sdpMid: '0' }),
      ).toBe(false);
      expect(state.pendingIceCandidates).toHaveLength(0);
      expect(pc.appliedCandidates).toHaveLength(0);
    });

    it('suppresses addIceCandidate errors when ignoreOffer is true and rethrows when false', async () => {
      const failingPc = createMockPeerConnection({
        remoteDescription: { type: 'offer', sdp: 'offer' },
        async addIceCandidate() {
          throw new Error('Invalid ICE candidate for ignored offer');
        },
      });

      const state = createNegotiationState(false);
      state.ignoreOffer = true;

      await expect(
        queueOrApplyIceCandidate(failingPc, state, {
          candidate: 'candidate:1 1 udp 1 127.0.0.1 9999 typ host',
        }),
      ).resolves.toBe(false);

      state.pendingIceCandidates.push({
        candidate: 'candidate:2 1 udp 1 127.0.0.1 9998 typ host',
      });
      await expect(flushPendingIceCandidates(failingPc, state)).resolves.toBe(0);

      state.ignoreOffer = false;
      await expect(
        queueOrApplyIceCandidate(failingPc, state, {
          candidate: 'candidate:3 1 udp 1 127.0.0.1 9997 typ host',
        }),
      ).rejects.toThrow('Invalid ICE candidate for ignored offer');
    });
  });

  describe('per-peer async serialization', () => {
    it('serializes concurrent operations sequentially and recovers after rejections', async () => {
      const state = createNegotiationState(true);
      const events: string[] = [];

      const op1 = enqueuePeerOperation(state, async () => {
        events.push('op1:start');
        await new Promise((r) => setTimeout(r, 20));
        events.push('op1:end');
        return 'first';
      });

      const op2 = enqueuePeerOperation(state, async () => {
        events.push('op2:fail');
        throw new Error('boom');
      });

      const op3 = enqueuePeerOperation(state, async () => {
        events.push('op3:run');
        return 'third';
      });

      await expect(op1).resolves.toBe('first');
      await expect(op2).rejects.toThrow('boom');
      await expect(op3).resolves.toBe('third');

      expect(events).toEqual(['op1:start', 'op1:end', 'op2:fail', 'op3:run']);
    });

    it('serializes handleNegotiationNeeded and handleRemoteDescription without overlapping', async () => {
      const pc = createMockPeerConnection();
      const state = createNegotiationState(true);
      const order: string[] = [];

      const origSetLocal = pc.setLocalDescription.bind(pc);
      const origSetRemote = pc.setRemoteDescription.bind(pc);

      pc.setLocalDescription = async (desc?: RTCSessionDescriptionInit) => {
        order.push('setLocal:enter');
        await new Promise((r) => setTimeout(r, 15));
        await origSetLocal(desc);
        order.push('setLocal:exit');
      };
      pc.setRemoteDescription = async (desc: RTCSessionDescriptionInit) => {
        order.push('setRemote:enter');
        await new Promise((r) => setTimeout(r, 10));
        await origSetRemote(desc);
        order.push('setRemote:exit');
      };

      const p1 = handleNegotiationNeeded(pc, state, () => undefined);
      const p2 = handleRemoteDescription(
        pc,
        state,
        { type: 'answer', sdp: 'mock-answer' },
        () => undefined,
      );

      const [negotiated, remoteRes] = await Promise.all([p1, p2]);
      expect(negotiated).toBe(true);
      expect(remoteRes).toEqual({ ignored: false, answered: false });
      expect(order).toEqual([
        'setLocal:enter',
        'setLocal:exit',
        'setRemote:enter',
        'setRemote:exit',
      ]);
    });
  });
});
