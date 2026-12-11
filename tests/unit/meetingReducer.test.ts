import { describe, expect, it } from 'vitest';
import {
  initialMeetingState,
  meetingReducer,
} from '../../src/state/meetingReducer';
import type {
  ChatMessage,
  ParticipantPresence,
  PeerTransportStats,
  ReactionEvent,
  RoomRecord,
} from '../../src/types/meeting';

function makeRoom(overrides: Partial<RoomRecord> = {}): RoomRecord {
  return {
    id: 'room-1',
    code: 'ABCDEFGHJ',
    title: 'Design Sync',
    hostId: 'host-1',
    hasPasscode: false,
    isLocked: false,
    isPersistent: true,
    endedAt: null,
    createdAt: '2026-12-11T00:00:00.000Z',
    ...overrides,
  };
}

function makeParticipant(
  id: string,
  overrides: Partial<ParticipantPresence> = {},
): ParticipantPresence {
  return {
    participantId: id,
    displayName: `User ${id}`,
    role: id === 'host-1' ? 'host' : 'guest',
    joinedAt: 1000,
    audioEnabled: true,
    videoEnabled: true,
    screenSharing: false,
    handRaised: false,
    ...overrides,
  };
}

function makeMessage(
  id: string,
  createdAt: string,
  content = `msg ${id}`,
): ChatMessage {
  return {
    id,
    roomId: 'room-1',
    senderId: 'host-1',
    senderName: 'Host',
    content,
    createdAt,
  };
}

function makeTelemetry(
  peerId: string,
  overrides: Partial<PeerTransportStats> = {},
): PeerTransportStats {
  return {
    peerId,
    connectionState: 'connected',
    rttMs: 12,
    packetLossPct: 0,
    bitrateKbps: 1200,
    quality: 'good',
    bytesSent: 1024,
    bytesReceived: 2048,
    packetsSent: 10,
    packetsReceived: 20,
    ...overrides,
  };
}

describe('meetingReducer', () => {
  it('handles JOIN_ROOM_SUCCESS, LEAVE_ROOM, and END_MEETING transitions', () => {
    const room = makeRoom();
    const self = makeParticipant('host-1');
    const msg1 = makeMessage('m1', '2026-12-11T00:00:01.000Z');
    const msg1Dup = makeMessage('m1', '2026-12-11T00:00:01.000Z');

    const joined = meetingReducer(initialMeetingState, {
      type: 'JOIN_ROOM_SUCCESS',
      room,
      self,
      messages: [msg1, msg1Dup],
    });

    expect(joined.room).toEqual(room);
    expect(joined.self).toEqual(self);
    expect(joined.chatMessages).toEqual([msg1]);
    expect(joined.isEnded).toBe(false);

    const ended = meetingReducer(joined, {
      type: 'END_MEETING',
      endedAt: '2026-12-11T01:00:00.000Z',
    });
    expect(ended.isEnded).toBe(true);
    expect(ended.room?.endedAt).toBe('2026-12-11T01:00:00.000Z');

    const left = meetingReducer(ended, { type: 'LEAVE_ROOM' });
    expect(left).toEqual(initialMeetingState);
  });

  it('handles room lock state and error updates', () => {
    const joined = meetingReducer(initialMeetingState, {
      type: 'JOIN_ROOM_SUCCESS',
      room: makeRoom(),
      self: makeParticipant('host-1'),
    });

    const locked = meetingReducer(joined, {
      type: 'SET_ROOM_LOCKED',
      isLocked: true,
    });
    expect(locked.room?.isLocked).toBe(true);

    const unlocked = meetingReducer(locked, {
      type: 'SET_ROOM_LOCKED',
      isLocked: false,
    });
    expect(unlocked.room?.isLocked).toBe(false);

    const errored = meetingReducer(unlocked, {
      type: 'SET_ERROR',
      error: 'Connection lost',
    });
    expect(errored.error).toBe('Connection lost');
  });

  it('syncs, upserts, updates media, and removes participants while cleaning up pin/speaker/telemetry', () => {
    const self = makeParticipant('host-1');
    const guest1 = makeParticipant('guest-1', { joinedAt: 2000 });
    const guest2 = makeParticipant('guest-2', { joinedAt: 3000 });

    let state = meetingReducer(initialMeetingState, {
      type: 'JOIN_ROOM_SUCCESS',
      room: makeRoom(),
      self,
    });

    state = meetingReducer(state, {
      type: 'SYNC_PARTICIPANTS',
      participants: [self, guest1, guest2],
    });
    expect(Object.keys(state.participants)).toEqual(['guest-1', 'guest-2']);

    state = meetingReducer(state, {
      type: 'UPDATE_TELEMETRY',
      stats: [makeTelemetry('guest-1'), makeTelemetry('guest-2')],
    });
    state = meetingReducer(state, {
      type: 'SET_PINNED_PEER',
      peerId: 'guest-2',
    });
    state = meetingReducer(state, {
      type: 'SET_ACTIVE_SPEAKER',
      peerId: 'guest-2',
    });

    // Update self media and peer media
    state = meetingReducer(state, {
      type: 'UPDATE_SELF_MEDIA',
      media: { audioEnabled: false, handRaised: true },
    });
    expect(state.self?.audioEnabled).toBe(false);
    expect(state.self?.handRaised).toBe(true);

    state = meetingReducer(state, {
      type: 'UPDATE_PEER_MEDIA',
      participantId: 'guest-1',
      media: { videoEnabled: false, screenSharing: true },
    });
    expect(state.participants['guest-1'].videoEnabled).toBe(false);
    expect(state.participants['guest-1'].screenSharing).toBe(true);

    // Sync drops guest-2 -> should prune guest-2 telemetry, pinnedPeerId, activeSpeakerId
    state = meetingReducer(state, {
      type: 'SYNC_PARTICIPANTS',
      participants: [self, guest1],
    });
    expect(state.participants['guest-2']).toBeUndefined();
    expect(state.telemetry['guest-2']).toBeUndefined();
    expect(state.pinnedPeerId).toBeNull();
    expect(state.activeSpeakerId).toBeNull();
    expect(state.telemetry['guest-1']).toBeDefined();

    // Upsert guest-3 and then remove guest-3 explicitly
    const guest3 = makeParticipant('guest-3');
    state = meetingReducer(state, {
      type: 'UPSERT_PARTICIPANT',
      participant: guest3,
    });
    state = meetingReducer(state, {
      type: 'SET_PINNED_PEER',
      peerId: 'guest-3',
    });
    state = meetingReducer(state, {
      type: 'REMOVE_PARTICIPANT',
      participantId: 'guest-3',
    });
    expect(state.participants['guest-3']).toBeUndefined();
    expect(state.pinnedPeerId).toBeNull();
  });

  it('handles layout mode and chat history deduplication & bounds', () => {
    let state = meetingReducer(initialMeetingState, {
      type: 'SET_LAYOUT_MODE',
      mode: 'speaker',
    });
    expect(state.layoutMode).toBe('speaker');

    const m2 = makeMessage('m2', '2026-12-11T00:00:02.000Z');
    const m1 = makeMessage('m1', '2026-12-11T00:00:01.000Z');
    state = meetingReducer(state, { type: 'ADD_CHAT_MESSAGE', message: m2 });
    state = meetingReducer(state, { type: 'ADD_CHAT_MESSAGE', message: m2 }); // duplicate
    expect(state.chatMessages).toHaveLength(1);

    state = meetingReducer(state, {
      type: 'SET_CHAT_HISTORY',
      messages: [m1, m2],
    });
    expect(state.chatMessages.map((m) => m.id)).toEqual(['m1', 'm2']);

    // Verify 500 message cap
    for (let i = 0; i < 510; i += 1) {
      state = meetingReducer(state, {
        type: 'ADD_CHAT_MESSAGE',
        message: makeMessage(
          `bulk-${i}`,
          `2026-12-11T00:01:${String(i).padStart(3, '0')}Z`,
        ),
      });
    }
    expect(state.chatMessages).toHaveLength(500);
    expect(state.chatMessages[499].id).toBe('bulk-509');
  });

  it('handles reaction add, dedup, cap, remove, and age-based pruning', () => {
    const r1: ReactionEvent = {
      id: 'r1',
      senderId: 'guest-1',
      senderName: 'Guest',
      emoji: '👍',
      timestamp: 1000,
    };
    const r2: ReactionEvent = {
      id: 'r2',
      senderId: 'guest-2',
      senderName: 'Guest 2',
      emoji: '🎉',
      timestamp: 4500,
    };

    let state = meetingReducer(initialMeetingState, {
      type: 'ADD_REACTION',
      reaction: r1,
    });
    state = meetingReducer(state, { type: 'ADD_REACTION', reaction: r1 });
    expect(state.reactions).toHaveLength(1);

    state = meetingReducer(state, { type: 'ADD_REACTION', reaction: r2 });
    expect(state.reactions).toHaveLength(2);

    state = meetingReducer(state, {
      type: 'PRUNE_REACTIONS',
      now: 5500,
      maxAgeMs: 4000,
    });
    expect(state.reactions.map((r) => r.id)).toEqual(['r2']);

    state = meetingReducer(state, { type: 'REMOVE_REACTION', id: 'r2' });
    expect(state.reactions).toHaveLength(0);

    for (let i = 0; i < 35; i += 1) {
      state = meetingReducer(state, {
        type: 'ADD_REACTION',
        reaction: {
          id: `rx-${i}`,
          senderId: 'host-1',
          senderName: 'Host',
          emoji: '👏',
          timestamp: 6000 + i,
        },
      });
    }
    expect(state.reactions).toHaveLength(30);
    expect(state.reactions[29].id).toBe('rx-34');
  });
});
