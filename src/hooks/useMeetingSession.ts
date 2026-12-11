import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { getIceServers, getSupabaseClient } from '../lib/supabase/client';
import {
  createRoom,
  endRoom,
  fetchRoomMessages,
  joinRoom,
  sendRoomMessage,
  setRoomLocked,
} from '../lib/supabase/roomService';
import { SignalingChannel } from '../lib/supabase/signalingChannel';
import { normalizeRoomCode } from '../lib/utils/roomCode';
import {
  admitParticipants,
  ROOM_FULL_MESSAGE,
  selectVideoQualityMode,
} from '../lib/utils/roomCapacity';
import { PeerManager } from '../lib/webrtc/peerManager';
import {
  initialMeetingState,
  meetingReducer,
  type MeetingState,
} from '../state/meetingReducer';
import type {
  ChatMessage,
  ChatSignalPayload,
  HostActionPayload,
  LayoutMode,
  MediaStatePayload,
  ParticipantPresence,
  ParticipantRole,
  ReactionPayload,
  RoomRecord,
  SignalEnvelope,
} from '../types/meeting';
import type { UseMediaStreamReturn } from './useMediaStream';

export interface ZoomAltDebugPeer {
  peerId: string;
  connectionState: string;
  iceConnectionState: string;
  signalingState: string;
  hasRemoteVideo: boolean;
  hasRemoteAudio: boolean;
  bytesReceived: number;
  bytesSent: number;
}

export interface ZoomAltDebugSnapshot {
  roomCode: string;
  selfId: string;
  role: ParticipantRole;
  participantIds: string[];
  peers: ZoomAltDebugPeer[];
}

declare global {
  interface Window {
    __ZOOM_ALT_DEBUG__?: ZoomAltDebugSnapshot | null;
  }
}

export interface CreateMeetingParams {
  displayName: string;
  roomCode: string;
  title?: string;
  passcode?: string;
}

export interface JoinMeetingParams {
  displayName: string;
  roomCode: string;
  passcode?: string;
}

export interface UseMeetingSessionReturn {
  state: MeetingState;
  isJoining: boolean;
  remoteStreams: Record<string, MediaStream>;
  streamVersions: Record<string, number>;
  localScreenStream: MediaStream | null;
  connectionStatus: string;
  createMeeting: (params: CreateMeetingParams) => Promise<void>;
  joinMeeting: (params: JoinMeetingParams) => Promise<void>;
  leave: () => Promise<void>;
  endMeeting: () => Promise<void>;
  toggleMic: () => Promise<void>;
  toggleCamera: () => Promise<void>;
  toggleScreenShare: () => Promise<void>;
  toggleRaiseHand: () => Promise<void>;
  sendChatMessage: (content: string) => Promise<void>;
  sendReaction: (emoji: string) => Promise<void>;
  setLayoutMode: (mode: LayoutMode) => void;
  setPinnedPeer: (peerId: string | null) => void;
  muteAll: () => Promise<void>;
  toggleRoomLock: () => Promise<void>;
  clearError: () => void;
}

function generateUuid(): string {
  if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.randomUUID === 'function'
  ) {
    return globalThis.crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function publishDebugSnapshot(snapshot: ZoomAltDebugSnapshot | null): void {
  if (typeof window !== 'undefined') {
    window.__ZOOM_ALT_DEBUG__ = snapshot;
  }
}

export function useMeetingSession(
  media: UseMediaStreamReturn,
): UseMeetingSessionReturn {
  const [state, dispatch] = useReducer(meetingReducer, initialMeetingState);
  const [isJoining, setIsJoining] = useState(false);
  const [remoteStreams, setRemoteStreams] = useState<Record<string, MediaStream>>({});
  const [streamVersions, setStreamVersions] = useState<Record<string, number>>({});
  const [localScreenStream, setLocalScreenStream] = useState<MediaStream | null>(null);
  const [connectionStatus, setConnectionStatus] = useState('disconnected');

  const stateRef = useRef(state);
  stateRef.current = state;

  const mediaRef = useRef(media);
  mediaRef.current = media;

  const selfRef = useRef<ParticipantPresence | null>(null);
  selfRef.current = state.self;

  const peerManagerRef = useRef<PeerManager | null>(null);
  const signalingRef = useRef<SignalingChannel | null>(null);
  const leavingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const updateDebugSnapshot = useCallback(() => {
    const current = stateRef.current;
    const pm = peerManagerRef.current;
    if (!current.room || !current.self || !pm) {
      publishDebugSnapshot(null);
      return;
    }

    const telemetryMap = new Map(
      pm.getTelemetrySnapshot().map((item) => [item.peerId, item]),
    );
    const participantIds = Array.from(
      new Set([
        current.self.participantId,
        ...Object.keys(current.participants),
      ]),
    ).sort();

    const peers: ZoomAltDebugPeer[] = pm.getPeerIds().map((peerId) => {
      const pc = pm.getPeerConnection(peerId);
      const stream = pm.getRemoteStream(peerId);
      const stat = telemetryMap.get(peerId);
      const hasRemoteVideo = Boolean(
        stream && stream.getVideoTracks().some((t) => t.readyState !== 'ended'),
      );
      const hasRemoteAudio = Boolean(
        stream && stream.getAudioTracks().some((t) => t.readyState !== 'ended'),
      );

      return {
        peerId,
        connectionState: pc?.connectionState ?? 'new',
        iceConnectionState: pc?.iceConnectionState ?? 'new',
        signalingState: pc?.signalingState ?? 'stable',
        hasRemoteVideo,
        hasRemoteAudio,
        bytesReceived: stat?.bytesReceived ?? 0,
        bytesSent: stat?.bytesSent ?? 0,
      };
    });

    publishDebugSnapshot({
      roomCode: current.room.code,
      selfId: current.self.participantId,
      role: current.self.role,
      participantIds,
      peers,
    });
  }, []);

  const teardownSessionResources = useCallback(
    async (options?: { stopMedia?: boolean }) => {
      const pm = peerManagerRef.current;
      const sig = signalingRef.current;
      peerManagerRef.current = null;
      signalingRef.current = null;

      await Promise.all([
        pm ? pm.destroy().catch(() => undefined) : Promise.resolve(),
        sig ? sig.disconnect().catch(() => undefined) : Promise.resolve(),
      ]);

      if (options?.stopMedia !== false) {
        mediaRef.current.stopAll();
      }
      publishDebugSnapshot(null);

      if (mountedRef.current) {
        setRemoteStreams({});
        setStreamVersions({});
        setLocalScreenStream(null);
        setConnectionStatus('disconnected');
      }
    },
    [],
  );

  const teardownRef = useRef(teardownSessionResources);
  teardownRef.current = teardownSessionResources;

  const leave = useCallback(async () => {
    if (leavingRef.current) {
      return;
    }
    leavingRef.current = true;
    try {
      await teardownSessionResources({ stopMedia: true });
      if (mountedRef.current) {
        dispatch({ type: 'LEAVE_ROOM' });
      }
    } finally {
      leavingRef.current = false;
    }
  }, [teardownSessionResources]);

  const syncSelfMediaToNetwork = useCallback(
    async (nextSelf: ParticipantPresence) => {
      const sig = signalingRef.current;
      if (!sig) {
        return;
      }
      const mediaPayload: MediaStatePayload = {
        audioEnabled: nextSelf.audioEnabled,
        videoEnabled: nextSelf.videoEnabled,
        screenSharing: nextSelf.screenSharing,
        handRaised: nextSelf.handRaised,
      };
      await Promise.all([
        sig.sendSignal('media-state', mediaPayload).catch(() => undefined),
        sig.updatePresence(nextSelf).catch(() => undefined),
      ]);
    },
    [],
  );

  const setLocalMicEnabled = useCallback(
    async (enabled: boolean) => {
      const currentSelf = selfRef.current;
      if (!currentSelf) {
        return;
      }
      let resolvedEnabled = enabled;
      if (enabled) {
        const acquired = await mediaRef.current.toggleAudio(true);
        resolvedEnabled = acquired;
        const latestSelf = selfRef.current ?? currentSelf;
        if (peerManagerRef.current) {
          await peerManagerRef.current.setLocalStream(
            mediaRef.current.getStream(),
            resolvedEnabled,
            latestSelf.videoEnabled,
          );
        }
      } else {
        mediaRef.current.setAudioEnabledDirect(false);
        if (peerManagerRef.current) {
          await peerManagerRef.current.setAudioEnabled(false);
        }
      }

      const baseSelf = selfRef.current ?? currentSelf;
      const nextSelf: ParticipantPresence = {
        ...baseSelf,
        audioEnabled: resolvedEnabled,
      };
      selfRef.current = nextSelf;
      stateRef.current = { ...stateRef.current, self: nextSelf };
      dispatch({
        type: 'UPDATE_SELF_MEDIA',
        media: { audioEnabled: resolvedEnabled },
      });
      await syncSelfMediaToNetwork(nextSelf);
    },
    [syncSelfMediaToNetwork],
  );

  const startSession = useCallback(
    async (params: {
      mode: 'create' | 'join';
      displayName: string;
      roomCode: string;
      title?: string;
      passcode?: string;
    }) => {
      const trimmedName = params.displayName.trim() || 'Participant';
      const normalizedCode = normalizeRoomCode(params.roomCode);

      if (mountedRef.current) {
        setIsJoining(true);
        dispatch({ type: 'SET_ERROR', error: null });
      }

      let pm: PeerManager | null = null;
      let sig: SignalingChannel | null = null;

      try {
        // 1. Settle local media acquisition (or graceful trackless fallback) BEFORE subscribing & tracking presence
        const settledMedia = await mediaRef.current.waitForSettled();

        const selfId = generateUuid();
        const epoch = Date.now();
        const role: ParticipantRole = params.mode === 'create' ? 'host' : 'guest';

        // 2. Create or join room via Supabase / ephemeral fallback
        const room: RoomRecord =
          params.mode === 'create'
            ? await createRoom({
                code: normalizedCode,
                title: params.title,
                hostId: selfId,
                passcode: params.passcode,
              })
            : await joinRoom({
                code: normalizedCode,
                passcode: params.passcode,
              });

        const history = await fetchRoomMessages(room);

        const selfPresence: ParticipantPresence = {
          participantId: selfId,
          displayName: trimmedName,
          role,
          joinedAt: epoch,
          audioEnabled: settledMedia.audioEnabled,
          videoEnabled: settledMedia.videoEnabled,
          screenSharing: false,
          handRaised: false,
        };

        // 3. Initialize PeerManager and attach settled local stream
        const iceServers = getIceServers();
        pm = new PeerManager({
          selfId,
          iceServers,
          callbacks: {
            sendSignal: (type, payload, to) =>
              signalingRef.current?.sendSignal(type, payload, to),
            onRemoteStream: (peerId, stream) => {
              if (!mountedRef.current) {
                return;
              }
              setRemoteStreams((prev) => ({ ...prev, [peerId]: stream }));
              setStreamVersions((prev) => ({
                ...prev,
                [peerId]: (prev[peerId] ?? 0) + 1,
              }));
              updateDebugSnapshot();
            },
            onConnectionStateChange: () => {
              updateDebugSnapshot();
            },
            onTelemetry: (stats) => {
              if (!mountedRef.current) {
                return;
              }
              dispatch({ type: 'UPDATE_TELEMETRY', stats });
              updateDebugSnapshot();
            },
            onReaction: (peerId, payload) => {
              if (!mountedRef.current) {
                return;
              }
              const senderName =
                stateRef.current.participants[peerId]?.displayName ?? 'Participant';
              dispatch({
                type: 'ADD_REACTION',
                reaction: {
                  id: payload.id,
                  senderId: peerId,
                  senderName,
                  emoji: payload.emoji,
                  timestamp: payload.timestamp,
                },
              });
            },
            onScreenShareChange: (active, stream) => {
              if (!mountedRef.current) {
                return;
              }
              setLocalScreenStream(stream);
              const latestSelf = selfRef.current ?? stateRef.current.self;
              if (latestSelf && latestSelf.screenSharing !== active) {
                const updated: ParticipantPresence = {
                  ...latestSelf,
                  screenSharing: active,
                };
                selfRef.current = updated;
                stateRef.current = { ...stateRef.current, self: updated };
                dispatch({
                  type: 'UPDATE_SELF_MEDIA',
                  media: { screenSharing: active },
                });
                void syncSelfMediaToNetwork(updated);
              }
            },
            onPeerRemoved: (peerId) => {
              if (!mountedRef.current) {
                return;
              }
              setRemoteStreams((prev) => {
                if (!(peerId in prev)) {
                  return prev;
                }
                const next = { ...prev };
                delete next[peerId];
                return next;
              });
              setStreamVersions((prev) => {
                if (!(peerId in prev)) {
                  return prev;
                }
                const next = { ...prev };
                delete next[peerId];
                return next;
              });
              updateDebugSnapshot();
            },
          },
        });

        await pm.setLocalStream(
          settledMedia.stream,
          settledMedia.audioEnabled,
          settledMedia.videoEnabled,
        );
        peerManagerRef.current = pm;

        // 4. Commit joined state before connecting signaling so handlers have room & self
        selfRef.current = selfPresence;
        dispatch({
          type: 'JOIN_ROOM_SUCCESS',
          room,
          self: selfPresence,
          messages: history,
        });
        stateRef.current = {
          ...initialMeetingState,
          room,
          self: selfPresence,
          chatMessages: history,
          isEnded: Boolean(room.endedAt),
        };

        // 5. Connect Supabase Realtime SignalingChannel if configured
        const supabase = getSupabaseClient();
        if (supabase) {
          sig = new SignalingChannel({
            supabase,
            roomCode: room.code,
            selfId,
            epoch,
            callbacks: {
              onStatusChange: (status) => {
                if (mountedRef.current) {
                  setConnectionStatus(status);
                }
              },
              onPresenceSync: (allParticipants) => {
                if (!mountedRef.current) {
                  return;
                }

                // Enforce room capacity: only the earliest MAX_ROOM_PARTICIPANTS are admitted.
                const { admitted: participants, overflow } = admitParticipants(allParticipants);
                if (overflow.some((p) => p.participantId === selfId)) {
                  void teardownSessionResources({ stopMedia: true });
                  dispatch({ type: 'LEAVE_ROOM' });
                  dispatch({ type: 'SET_ERROR', error: ROOM_FULL_MESSAGE });
                  return;
                }

                dispatch({ type: 'SYNC_PARTICIPANTS', participants });

                const nextParticipantsMap: Record<string, ParticipantPresence> = {};
                for (const p of participants) {
                  if (p.participantId !== selfId) {
                    nextParticipantsMap[p.participantId] = p;
                  }
                }
                stateRef.current = {
                  ...stateRef.current,
                  participants: nextParticipantsMap,
                };

                const remoteIds = Object.keys(nextParticipantsMap);
                if (peerManagerRef.current) {
                  void peerManagerRef.current
                    .syncPeers(remoteIds)
                    .then(() => {
                      updateDebugSnapshot();
                    })
                    .catch(() => undefined);
                }
                updateDebugSnapshot();
              },
              onSignal: (envelope: SignalEnvelope<unknown>) => {
                if (!mountedRef.current) {
                  return;
                }
                switch (envelope.type) {
                  case 'offer':
                  case 'answer':
                  case 'ice-candidate': {
                    const activePm = peerManagerRef.current;
                    if (activePm) {
                      void activePm
                        .handleSignal(envelope)
                        .then(() => {
                          updateDebugSnapshot();
                        })
                        .catch(() => undefined);
                    }
                    break;
                  }

                  case 'media-state': {
                    const payload = envelope.payload as MediaStatePayload;
                    if (!payload || typeof payload !== 'object') {
                      break;
                    }
                    dispatch({
                      type: 'UPDATE_PEER_MEDIA',
                      participantId: envelope.from,
                      media: {
                        audioEnabled: Boolean(payload.audioEnabled),
                        videoEnabled: Boolean(payload.videoEnabled),
                        screenSharing: Boolean(payload.screenSharing),
                        handRaised: Boolean(payload.handRaised),
                      },
                    });
                    break;
                  }

                  case 'chat': {
                    const payload = envelope.payload as ChatSignalPayload;
                    const activeRoom = stateRef.current.room;
                    if (!payload || typeof payload.content !== 'string' || !activeRoom) {
                      break;
                    }
                    const msg: ChatMessage = {
                      id: payload.id || generateUuid(),
                      roomId: activeRoom.id,
                      senderId: envelope.from,
                      senderName: payload.senderName || 'Participant',
                      content: payload.content,
                      createdAt: payload.createdAt || new Date().toISOString(),
                    };
                    dispatch({ type: 'ADD_CHAT_MESSAGE', message: msg });
                    break;
                  }

                  case 'reaction': {
                    const payload = envelope.payload as ReactionPayload;
                    if (!payload || typeof payload.emoji !== 'string') {
                      break;
                    }
                    const senderName =
                      stateRef.current.participants[envelope.from]?.displayName ??
                      'Participant';
                    dispatch({
                      type: 'ADD_REACTION',
                      reaction: {
                        id: payload.id || generateUuid(),
                        senderId: envelope.from,
                        senderName,
                        emoji: payload.emoji,
                        timestamp: payload.timestamp || Date.now(),
                      },
                    });
                    break;
                  }

                  case 'host-action': {
                    const activeRoom = stateRef.current.room;
                    const activeSelf = stateRef.current.self;
                    if (!activeRoom || !activeSelf) {
                      break;
                    }
                    const senderPresence = stateRef.current.participants[envelope.from];
                    const isAuthorizedHost = activeRoom.hostId
                      ? envelope.from === activeRoom.hostId
                      : !activeRoom.isPersistent && senderPresence?.role === 'host';
                    if (!isAuthorizedHost) {
                      break;
                    }

                    const payload = envelope.payload as HostActionPayload;
                    if (!payload || typeof payload.action !== 'string') {
                      break;
                    }

                    if (payload.action === 'mute-all') {
                      if (
                        activeSelf.participantId !== activeRoom.hostId ||
                        payload.targetId === activeSelf.participantId
                      ) {
                        void setLocalMicEnabled(false);
                      }
                    } else if (payload.action === 'lock-room') {
                      dispatch({ type: 'SET_ROOM_LOCKED', isLocked: true });
                    } else if (payload.action === 'unlock-room') {
                      dispatch({ type: 'SET_ROOM_LOCKED', isLocked: false });
                    } else if (payload.action === 'end-meeting') {
                      void teardownSessionResources({ stopMedia: true });
                      dispatch({ type: 'END_MEETING' });
                    }
                    break;
                  }
                }
              },
            },
          });
          signalingRef.current = sig;
          await sig.connect(selfPresence);
        } else {
          setConnectionStatus('LOCAL_ONLY');
        }

        updateDebugSnapshot();
      } catch (err) {
        if (pm) {
          await pm.destroy().catch(() => undefined);
        }
        if (sig) {
          await sig.disconnect().catch(() => undefined);
        }
        peerManagerRef.current = null;
        signalingRef.current = null;
        publishDebugSnapshot(null);

        if (mountedRef.current) {
          dispatch({ type: 'LEAVE_ROOM' });
          dispatch({
            type: 'SET_ERROR',
            error: err instanceof Error ? err.message : 'Failed to enter meeting room.',
          });
        }
        throw err;
      } finally {
        if (mountedRef.current) {
          setIsJoining(false);
        }
      }
    },
    [setLocalMicEnabled, syncSelfMediaToNetwork, teardownSessionResources, updateDebugSnapshot],
  );

  const createMeeting = useCallback(
    async (params: CreateMeetingParams) => {
      await startSession({ mode: 'create', ...params });
    },
    [startSession],
  );

  const joinMeeting = useCallback(
    async (params: JoinMeetingParams) => {
      await startSession({ mode: 'join', ...params });
    },
    [startSession],
  );

  const endMeeting = useCallback(async () => {
    const activeRoom = stateRef.current.room;
    const activeSelf = stateRef.current.self;
    if (!activeRoom || !activeSelf || activeSelf.role !== 'host') {
      await leave();
      return;
    }

    const sig = signalingRef.current;
    if (sig) {
      await sig
        .sendSignal<HostActionPayload>('host-action', { action: 'end-meeting' })
        .catch(() => undefined);
    }
    await endRoom(activeRoom).catch(() => undefined);
    await leave();
  }, [leave]);

  const toggleMic = useCallback(async () => {
    const currentSelf = selfRef.current;
    if (!currentSelf) {
      return;
    }
    await setLocalMicEnabled(!currentSelf.audioEnabled);
  }, [setLocalMicEnabled]);

  const toggleCamera = useCallback(async () => {
    const currentSelf = selfRef.current;
    if (!currentSelf) {
      return;
    }
    const nextEnabled = !currentSelf.videoEnabled;
    let resolvedEnabled = nextEnabled;

    if (nextEnabled) {
      const acquired = await mediaRef.current.toggleVideo(true);
      resolvedEnabled = acquired;
      const latestSelf = selfRef.current ?? currentSelf;
      if (peerManagerRef.current) {
        await peerManagerRef.current.setLocalStream(
          mediaRef.current.getStream(),
          latestSelf.audioEnabled,
          resolvedEnabled,
        );
      }
    } else {
      mediaRef.current.setVideoEnabledDirect(false);
      if (peerManagerRef.current) {
        await peerManagerRef.current.setVideoEnabled(false);
      }
    }

    const baseSelf = selfRef.current ?? currentSelf;
    const nextSelf: ParticipantPresence = {
      ...baseSelf,
      videoEnabled: resolvedEnabled,
    };
    selfRef.current = nextSelf;
    stateRef.current = { ...stateRef.current, self: nextSelf };
    dispatch({
      type: 'UPDATE_SELF_MEDIA',
      media: { videoEnabled: resolvedEnabled },
    });
    await syncSelfMediaToNetwork(nextSelf);
  }, [syncSelfMediaToNetwork]);

  const toggleScreenShare = useCallback(async () => {
    const pm = peerManagerRef.current;
    const currentSelf = selfRef.current;
    if (!pm || !currentSelf) {
      return;
    }

    if (pm.isScreenSharing()) {
      await pm.stopScreenShare();
      return;
    }

    try {
      await pm.startScreenShare();
    } catch (err) {
      if (err instanceof Error && err.name === 'NotAllowedError') {
        return;
      }
      dispatch({
        type: 'SET_ERROR',
        error: err instanceof Error ? err.message : 'Unable to start screen sharing.',
      });
    }
  }, []);

  const toggleRaiseHand = useCallback(async () => {
    const currentSelf = selfRef.current;
    if (!currentSelf) {
      return;
    }
    const nextHandRaised = !currentSelf.handRaised;
    const nextSelf: ParticipantPresence = {
      ...currentSelf,
      handRaised: nextHandRaised,
    };
    selfRef.current = nextSelf;
    stateRef.current = { ...stateRef.current, self: nextSelf };
    dispatch({
      type: 'UPDATE_SELF_MEDIA',
      media: { handRaised: nextHandRaised },
    });
    await syncSelfMediaToNetwork(nextSelf);
  }, [syncSelfMediaToNetwork]);

  const sendChatMessage = useCallback(async (content: string) => {
    const trimmed = content.trim();
    const activeRoom = stateRef.current.room;
    const activeSelf = stateRef.current.self;
    if (!trimmed || !activeRoom || !activeSelf) {
      return;
    }

    const id = generateUuid();
    const createdAt = new Date().toISOString();

    const localMessage: ChatMessage = {
      id,
      roomId: activeRoom.id,
      senderId: activeSelf.participantId,
      senderName: activeSelf.displayName,
      content: trimmed,
      createdAt,
    };

    dispatch({ type: 'ADD_CHAT_MESSAGE', message: localMessage });

    const payload: ChatSignalPayload = {
      id,
      senderName: activeSelf.displayName,
      content: trimmed,
      createdAt,
    };

    await Promise.all([
      sendRoomMessage(activeRoom, {
        id,
        senderId: activeSelf.participantId,
        senderName: activeSelf.displayName,
        content: trimmed,
        createdAt,
      }).catch(() => undefined),
      signalingRef.current?.sendSignal('chat', payload).catch(() => undefined),
    ]);
  }, []);

  const sendReaction = useCallback(async (emoji: string) => {
    const activeSelf = stateRef.current.self;
    const pm = peerManagerRef.current;
    if (!activeSelf || !pm) {
      return;
    }

    const payload: ReactionPayload = {
      id: generateUuid(),
      emoji,
      timestamp: Date.now(),
    };

    dispatch({
      type: 'ADD_REACTION',
      reaction: {
        ...payload,
        senderId: activeSelf.participantId,
        senderName: activeSelf.displayName,
      },
    });

    await pm
      .sendReaction(payload, async (reactionPayload) => {
        await signalingRef.current?.sendSignal('reaction', reactionPayload);
      })
      .catch(() => undefined);
  }, []);

  const setLayoutMode = useCallback((mode: LayoutMode) => {
    dispatch({ type: 'SET_LAYOUT_MODE', mode });
  }, []);

  const setPinnedPeer = useCallback((peerId: string | null) => {
    dispatch({ type: 'SET_PINNED_PEER', peerId });
  }, []);

  const muteAll = useCallback(async () => {
    const activeRoom = stateRef.current.room;
    const activeSelf = stateRef.current.self;
    if (!activeRoom || !activeSelf || activeSelf.role !== 'host') {
      return;
    }
    await signalingRef.current
      ?.sendSignal<HostActionPayload>('host-action', { action: 'mute-all' })
      .catch(() => undefined);
  }, []);

  const toggleRoomLock = useCallback(async () => {
    const activeRoom = stateRef.current.room;
    const activeSelf = stateRef.current.self;
    if (!activeRoom || !activeSelf || activeSelf.role !== 'host') {
      return;
    }
    const nextLocked = !activeRoom.isLocked;
    await setRoomLocked(activeRoom, nextLocked).catch(() => undefined);
    dispatch({ type: 'SET_ROOM_LOCKED', isLocked: nextLocked });
    await signalingRef.current
      ?.sendSignal<HostActionPayload>('host-action', {
        action: nextLocked ? 'lock-room' : 'unlock-room',
      })
      .catch(() => undefined);
  }, []);

  const clearError = useCallback(() => {
    dispatch({ type: 'SET_ERROR', error: null });
  }, []);

  // Poll peer stats every ~2.5s and keep debug snapshot fresh
  useEffect(() => {
    if (!state.room || state.isEnded) {
      return;
    }
    const timer = window.setInterval(() => {
      const pm = peerManagerRef.current;
      if (pm) {
        void pm.collectAllStats().then(() => {
          updateDebugSnapshot();
        });
      }
      dispatch({ type: 'PRUNE_REACTIONS', now: Date.now(), maxAgeMs: 4000 });
    }, 2500);

    return () => {
      window.clearInterval(timer);
    };
  }, [state.room, state.isEnded, updateDebugSnapshot]);

  // Adaptive bitrate based on layout & participant count
  useEffect(() => {
    const pm = peerManagerRef.current;
    if (!pm || !state.room) {
      return;
    }
    const totalParticipants = 1 + Object.keys(state.participants).length;
    const quality = selectVideoQualityMode(totalParticipants, state.layoutMode);
    void pm.applyVideoQuality(quality);
  }, [state.room, state.layoutMode, state.participants]);

  // Active speaker detection via Web Audio AudioContext (graceful fallback if unavailable)
  useEffect(() => {
    if (!state.room || state.isEnded || typeof window === 'undefined') {
      return;
    }

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;

    if (!AudioCtx) {
      return;
    }

    let ctx: AudioContext | null = null;
    try {
      ctx = new AudioCtx();
    } catch {
      return;
    }

    const nodes = new Map<
      string,
      {
        source: MediaStreamAudioSourceNode;
        analyser: AnalyserNode;
        data: Uint8Array<ArrayBuffer>;
        trackId: string;
      }
    >();

    const cleanupNode = (id: string) => {
      const entry = nodes.get(id);
      if (entry) {
        try {
          entry.source.disconnect();
          entry.analyser.disconnect();
        } catch {
          // Ignore disconnect errors
        }
        nodes.delete(id);
      }
    };

    const sampleAudio = () => {
      if (!ctx) {
        return;
      }
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => undefined);
      }

      const currentState = stateRef.current;
      const candidates: Array<{ id: string; stream: MediaStream | null; enabled: boolean }> = [];

      if (currentState.self) {
        candidates.push({
          id: currentState.self.participantId,
          stream: media.stream,
          enabled: currentState.self.audioEnabled,
        });
      }

      for (const participant of Object.values(currentState.participants)) {
        candidates.push({
          id: participant.participantId,
          stream: remoteStreams[participant.participantId] ?? null,
          enabled: participant.audioEnabled,
        });
      }

      const activeIds = new Set(candidates.map((c) => c.id));
      for (const existingId of Array.from(nodes.keys())) {
        if (!activeIds.has(existingId)) {
          cleanupNode(existingId);
        }
      }

      let loudestId: string | null = null;
      let loudestRms = 0.025;

      for (const candidate of candidates) {
        const audioTrack = candidate.stream?.getAudioTracks()[0];
        if (!candidate.enabled || !candidate.stream || !audioTrack || audioTrack.readyState !== 'live') {
          continue;
        }

        let entry = nodes.get(candidate.id);
        if (!entry || entry.trackId !== audioTrack.id) {
          cleanupNode(candidate.id);
          try {
            const source = ctx.createMediaStreamSource(
              new MediaStream([audioTrack]),
            );
            const analyser = ctx.createAnalyser();
            analyser.fftSize = 256;
            source.connect(analyser);
            entry = {
              source,
              analyser,
              data: new Uint8Array(analyser.frequencyBinCount),
              trackId: audioTrack.id,
            };
            nodes.set(candidate.id, entry);
          } catch {
            continue;
          }
        }

        entry.analyser.getByteTimeDomainData(entry.data);
        let sumSq = 0;
        for (let i = 0; i < entry.data.length; i += 1) {
          const normalized = (entry.data[i] - 128) / 128;
          sumSq += normalized * normalized;
        }
        const rms = Math.sqrt(sumSq / entry.data.length);
        if (rms > loudestRms) {
          loudestRms = rms;
          loudestId = candidate.id;
        }
      }

      if (loudestId !== currentState.activeSpeakerId) {
        dispatch({ type: 'SET_ACTIVE_SPEAKER', peerId: loudestId });
      }
    };

    const interval = window.setInterval(sampleAudio, 300);

    return () => {
      window.clearInterval(interval);
      for (const id of Array.from(nodes.keys())) {
        cleanupNode(id);
      }
      if (ctx) {
        void ctx.close().catch(() => undefined);
      }
    };
  }, [state.room, state.isEnded, media.stream, remoteStreams]);

  // Register beforeunload / pagehide listeners for clean idempotent teardown
  useEffect(() => {
    if (!state.room || typeof window === 'undefined') {
      return;
    }

    const handleUnload = () => {
      void leave();
    };

    window.addEventListener('beforeunload', handleUnload);
    window.addEventListener('pagehide', handleUnload);

    return () => {
      window.removeEventListener('beforeunload', handleUnload);
      window.removeEventListener('pagehide', handleUnload);
    };
  }, [state.room, leave]);

  // Cleanup on unmount only
  useEffect(() => {
    return () => {
      void teardownRef.current({ stopMedia: false });
    };
  }, []);

  return {
    state,
    isJoining,
    remoteStreams,
    streamVersions,
    localScreenStream,
    connectionStatus,
    createMeeting,
    joinMeeting,
    leave,
    endMeeting,
    toggleMic,
    toggleCamera,
    toggleScreenShare,
    toggleRaiseHand,
    sendChatMessage,
    sendReaction,
    setLayoutMode,
    setPinnedPeer,
    muteAll,
    toggleRoomLock,
    clearError,
  };
}
