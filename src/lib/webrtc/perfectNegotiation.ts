export const MAX_PENDING_ICE_CANDIDATES = 200;

export interface PeerNegotiationConnection {
  readonly signalingState: RTCSignalingState;
  readonly remoteDescription: RTCSessionDescriptionInit | RTCSessionDescription | null;
  readonly localDescription: RTCSessionDescriptionInit | RTCSessionDescription | null;
  setLocalDescription(description?: RTCSessionDescriptionInit): Promise<void>;
  setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void>;
  addIceCandidate(candidate?: RTCIceCandidateInit | null): Promise<void>;
}

export interface NegotiationState {
  polite: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  isSettingRemoteAnswerPending: boolean;
  pendingIceCandidates: RTCIceCandidateInit[];
  queue: Promise<void>;
}

export interface RemoteDescriptionResult {
  ignored: boolean;
  answered: boolean;
}

/**
 * Deterministic Perfect Negotiation tie-breaker.
 * Exactly one peer in any distinct pair is polite (true) and the other is impolite (false).
 */
export function isPolitePeer(selfId: string, remoteId: string): boolean {
  return selfId < remoteId;
}

export function createNegotiationState(polite: boolean): NegotiationState {
  return {
    polite,
    makingOffer: false,
    ignoreOffer: false,
    isSettingRemoteAnswerPending: false,
    pendingIceCandidates: [],
    queue: Promise.resolve(),
  };
}

export function enqueuePeerOperation<T>(
  state: NegotiationState,
  task: () => Promise<T>,
): Promise<T> {
  const next = state.queue.then(task, task);
  state.queue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

export async function flushPendingIceCandidates(
  pc: PeerNegotiationConnection,
  state: NegotiationState,
): Promise<number> {
  const queued = state.pendingIceCandidates.splice(0);
  let applied = 0;

  for (const candidate of queued) {
    try {
      await pc.addIceCandidate(candidate);
      applied += 1;
    } catch {
      // Ignore stale or mismatched buffered candidates so remaining valid candidates still flush.
    }
  }

  return applied;
}

export async function handleNegotiationNeeded(
  pc: PeerNegotiationConnection,
  state: NegotiationState,
  sendDescription: (description: RTCSessionDescriptionInit) => Promise<void> | void,
): Promise<boolean> {
  return enqueuePeerOperation(state, async () => {
    if (pc.signalingState !== 'stable') {
      return false;
    }

    state.makingOffer = true;
    try {
      await pc.setLocalDescription();
      if (pc.localDescription) {
        await sendDescription({
          type: pc.localDescription.type,
          sdp: pc.localDescription.sdp,
        });
      }
      return true;
    } finally {
      state.makingOffer = false;
    }
  });
}

export async function handleRemoteDescription(
  pc: PeerNegotiationConnection,
  state: NegotiationState,
  description: RTCSessionDescriptionInit,
  sendDescription: (description: RTCSessionDescriptionInit) => Promise<void> | void,
): Promise<RemoteDescriptionResult> {
  return enqueuePeerOperation(state, async () => {
    const isOffer = description.type === 'offer';
    const offerCollision =
      isOffer && (state.makingOffer || pc.signalingState !== 'stable');

    state.ignoreOffer = !state.polite && offerCollision;
    if (state.ignoreOffer) {
      return { ignored: true, answered: false };
    }

    state.isSettingRemoteAnswerPending = description.type === 'answer';
    try {
      await pc.setRemoteDescription(description);
    } finally {
      state.isSettingRemoteAnswerPending = false;
    }

    await flushPendingIceCandidates(pc, state);

    if (isOffer) {
      await pc.setLocalDescription();
      if (pc.localDescription) {
        await sendDescription({
          type: pc.localDescription.type,
          sdp: pc.localDescription.sdp,
        });
      }
      return { ignored: false, answered: true };
    }

    return { ignored: false, answered: false };
  });
}

export async function queueOrApplyIceCandidate(
  pc: PeerNegotiationConnection,
  state: NegotiationState,
  candidate: RTCIceCandidateInit,
): Promise<boolean> {
  if (
    !candidate ||
    typeof candidate.candidate !== 'string' ||
    candidate.candidate.length === 0
  ) {
    return false;
  }

  if (!pc.remoteDescription || !pc.remoteDescription.type) {
    if (state.ignoreOffer) {
      return false;
    }
    if (state.pendingIceCandidates.length < MAX_PENDING_ICE_CANDIDATES) {
      state.pendingIceCandidates.push(candidate);
    }
    return false;
  }

  try {
    await pc.addIceCandidate(candidate);
    return true;
  } catch (err) {
    if (!state.ignoreOffer) {
      throw err;
    }
    return false;
  }
}
