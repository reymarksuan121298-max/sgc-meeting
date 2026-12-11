import type {
  ChatMessage,
  LayoutMode,
  MediaStatePayload,
  ParticipantPresence,
  PeerTransportStats,
  ReactionEvent,
  RoomRecord,
} from '../types/meeting';

const MAX_CHAT_MESSAGES = 500;
const MAX_REACTIONS = 30;

export interface MeetingState {
  room: RoomRecord | null;
  self: ParticipantPresence | null;
  participants: Record<string, ParticipantPresence>;
  chatMessages: ChatMessage[];
  reactions: ReactionEvent[];
  layoutMode: LayoutMode;
  pinnedPeerId: string | null;
  activeSpeakerId: string | null;
  telemetry: Record<string, PeerTransportStats>;
  isEnded: boolean;
  error: string | null;
}

export const initialMeetingState: MeetingState = {
  room: null,
  self: null,
  participants: {},
  chatMessages: [],
  reactions: [],
  layoutMode: 'gallery',
  pinnedPeerId: null,
  activeSpeakerId: null,
  telemetry: {},
  isEnded: false,
  error: null,
};

export type MeetingAction =
  | {
      type: 'JOIN_ROOM_SUCCESS';
      room: RoomRecord;
      self: ParticipantPresence;
      messages?: ChatMessage[];
    }
  | { type: 'LEAVE_ROOM' }
  | { type: 'END_MEETING'; endedAt?: string }
  | { type: 'SET_ROOM_LOCKED'; isLocked: boolean }
  | { type: 'UPDATE_SELF_MEDIA'; media: Partial<MediaStatePayload> }
  | { type: 'SYNC_PARTICIPANTS'; participants: ParticipantPresence[] }
  | { type: 'UPSERT_PARTICIPANT'; participant: ParticipantPresence }
  | { type: 'REMOVE_PARTICIPANT'; participantId: string }
  | {
      type: 'UPDATE_PEER_MEDIA';
      participantId: string;
      media: Partial<MediaStatePayload>;
    }
  | { type: 'SET_CHAT_HISTORY'; messages: ChatMessage[] }
  | { type: 'ADD_CHAT_MESSAGE'; message: ChatMessage }
  | { type: 'ADD_REACTION'; reaction: ReactionEvent }
  | { type: 'REMOVE_REACTION'; id: string }
  | { type: 'PRUNE_REACTIONS'; now: number; maxAgeMs?: number }
  | { type: 'SET_LAYOUT_MODE'; mode: LayoutMode }
  | { type: 'SET_PINNED_PEER'; peerId: string | null }
  | { type: 'SET_ACTIVE_SPEAKER'; peerId: string | null }
  | { type: 'UPDATE_TELEMETRY'; stats: PeerTransportStats[] }
  | { type: 'SET_ERROR'; error: string | null };

function deduplicateMessages(messages: ChatMessage[]): ChatMessage[] {
  const byId = new Map<string, ChatMessage>();
  for (const msg of messages) {
    byId.set(msg.id, msg);
  }
  const sorted = Array.from(byId.values()).sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt),
  );
  if (sorted.length > MAX_CHAT_MESSAGES) {
    return sorted.slice(sorted.length - MAX_CHAT_MESSAGES);
  }
  return sorted;
}

export function meetingReducer(
  state: MeetingState,
  action: MeetingAction,
): MeetingState {
  switch (action.type) {
    case 'JOIN_ROOM_SUCCESS':
      return {
        ...initialMeetingState,
        room: action.room,
        self: action.self,
        chatMessages: action.messages ? deduplicateMessages(action.messages) : [],
        isEnded: Boolean(action.room.endedAt),
      };

    case 'LEAVE_ROOM':
      return { ...initialMeetingState };

    case 'END_MEETING': {
      const endedAt = action.endedAt ?? new Date().toISOString();
      return {
        ...state,
        isEnded: true,
        room: state.room ? { ...state.room, endedAt } : null,
      };
    }

    case 'SET_ROOM_LOCKED':
      return {
        ...state,
        room: state.room ? { ...state.room, isLocked: action.isLocked } : null,
      };

    case 'UPDATE_SELF_MEDIA': {
      if (!state.self) {
        return state;
      }
      return {
        ...state,
        self: {
          ...state.self,
          ...action.media,
        },
      };
    }

    case 'SYNC_PARTICIPANTS': {
      const selfId = state.self?.participantId;
      const nextParticipants: Record<string, ParticipantPresence> = {};
      for (const participant of action.participants) {
        if (participant.participantId !== selfId) {
          nextParticipants[participant.participantId] = participant;
        }
      }

      const nextTelemetry: Record<string, PeerTransportStats> = {};
      for (const [peerId, stat] of Object.entries(state.telemetry)) {
        if (nextParticipants[peerId]) {
          nextTelemetry[peerId] = stat;
        }
      }

      const pinnedStillPresent =
        state.pinnedPeerId === null ||
        state.pinnedPeerId === selfId ||
        Boolean(nextParticipants[state.pinnedPeerId]);

      const activeSpeakerStillPresent =
        state.activeSpeakerId === null ||
        state.activeSpeakerId === selfId ||
        Boolean(nextParticipants[state.activeSpeakerId]);

      return {
        ...state,
        participants: nextParticipants,
        telemetry: nextTelemetry,
        pinnedPeerId: pinnedStillPresent ? state.pinnedPeerId : null,
        activeSpeakerId: activeSpeakerStillPresent ? state.activeSpeakerId : null,
      };
    }

    case 'UPSERT_PARTICIPANT': {
      if (action.participant.participantId === state.self?.participantId) {
        return {
          ...state,
          self: action.participant,
        };
      }
      return {
        ...state,
        participants: {
          ...state.participants,
          [action.participant.participantId]: action.participant,
        },
      };
    }

    case 'REMOVE_PARTICIPANT': {
      const { participantId } = action;
      if (!state.participants[participantId] && !state.telemetry[participantId]) {
        return state;
      }
      const nextParticipants = { ...state.participants };
      delete nextParticipants[participantId];

      const nextTelemetry = { ...state.telemetry };
      delete nextTelemetry[participantId];

      return {
        ...state,
        participants: nextParticipants,
        telemetry: nextTelemetry,
        pinnedPeerId:
          state.pinnedPeerId === participantId ? null : state.pinnedPeerId,
        activeSpeakerId:
          state.activeSpeakerId === participantId ? null : state.activeSpeakerId,
      };
    }

    case 'UPDATE_PEER_MEDIA': {
      if (state.self && action.participantId === state.self.participantId) {
        return {
          ...state,
          self: {
            ...state.self,
            ...action.media,
          },
        };
      }
      const existing = state.participants[action.participantId];
      if (!existing) {
        return state;
      }
      return {
        ...state,
        participants: {
          ...state.participants,
          [action.participantId]: {
            ...existing,
            ...action.media,
          },
        },
      };
    }

    case 'SET_CHAT_HISTORY':
      return {
        ...state,
        chatMessages: deduplicateMessages([
          ...state.chatMessages,
          ...action.messages,
        ]),
      };

    case 'ADD_CHAT_MESSAGE': {
      if (state.chatMessages.some((m) => m.id === action.message.id)) {
        return state;
      }
      const next = [...state.chatMessages, action.message];
      return {
        ...state,
        chatMessages:
          next.length > MAX_CHAT_MESSAGES
            ? next.slice(next.length - MAX_CHAT_MESSAGES)
            : next,
      };
    }

    case 'ADD_REACTION': {
      if (state.reactions.some((r) => r.id === action.reaction.id)) {
        return state;
      }
      const next = [...state.reactions, action.reaction];
      return {
        ...state,
        reactions:
          next.length > MAX_REACTIONS
            ? next.slice(next.length - MAX_REACTIONS)
            : next,
      };
    }

    case 'REMOVE_REACTION':
      return {
        ...state,
        reactions: state.reactions.filter((r) => r.id !== action.id),
      };

    case 'PRUNE_REACTIONS': {
      const maxAgeMs = action.maxAgeMs ?? 4000;
      const filtered = state.reactions.filter(
        (r) => action.now - r.timestamp < maxAgeMs,
      );
      if (filtered.length === state.reactions.length) {
        return state;
      }
      return {
        ...state,
        reactions: filtered,
      };
    }

    case 'SET_LAYOUT_MODE':
      return {
        ...state,
        layoutMode: action.mode,
      };

    case 'SET_PINNED_PEER':
      return {
        ...state,
        pinnedPeerId: action.peerId,
      };

    case 'SET_ACTIVE_SPEAKER':
      return {
        ...state,
        activeSpeakerId: action.peerId,
      };

    case 'UPDATE_TELEMETRY': {
      if (action.stats.length === 0) {
        return state;
      }
      const nextTelemetry = { ...state.telemetry };
      for (const stat of action.stats) {
        nextTelemetry[stat.peerId] = stat;
      }
      return {
        ...state,
        telemetry: nextTelemetry,
      };
    }

    case 'SET_ERROR':
      return {
        ...state,
        error: action.error,
      };

    default:
      return state;
  }
}
