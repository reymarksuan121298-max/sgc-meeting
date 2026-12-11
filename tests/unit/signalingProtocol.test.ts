import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  extractParticipantsFromPresenceState,
  getCanonicalRoomChannelName,
  shouldAcceptEnvelope,
} from '../../src/lib/supabase/signalingChannel';
import {
  createRoom,
  fetchRoomMessages,
  hashPasscode,
  isRoomLinkExpired,
  joinRoom,
  ROOM_LINK_TTL_MS,
  sendRoomMessage,
} from '../../src/lib/supabase/roomService';
import type { RoomRecord, SignalEnvelope } from '../../src/types/meeting';

function makeEnvelope(
  overrides: Partial<SignalEnvelope<unknown>> = {},
): SignalEnvelope<unknown> {
  return {
    type: 'offer',
    from: 'peer-remote',
    epoch: 1000,
    seq: 1,
    payload: { type: 'offer', sdp: 'v=0' },
    ...overrides,
  };
}

function createMockRoomsClient(options: {
  insertResult?: { data: unknown; error: unknown };
  maybeSingleResult?: { data: unknown; error: unknown };
  messagesSelectResult?: { data: unknown; error: unknown };
  messageInsertResult?: { data: unknown; error: unknown };
}) {
  const fromCalls: string[] = [];

  const client = {
    from(table: string) {
      fromCalls.push(table);
      if (table === 'rooms') {
        return {
          insert() {
            return {
              select() {
                return {
                  async single() {
                    return options.insertResult ?? { data: null, error: null };
                  },
                };
              },
            };
          },
          select() {
            return {
              eq() {
                return {
                  async maybeSingle() {
                    return (
                      options.maybeSingleResult ?? { data: null, error: null }
                    );
                  },
                };
              },
            };
          },
        };
      }

      if (table === 'room_messages') {
        return {
          select() {
            return {
              eq() {
                return {
                  order: async () =>
                    options.messagesSelectResult ?? { data: [], error: null },
                };
              },
            };
          },
          insert() {
            return {
              select() {
                return {
                  async single() {
                    return (
                      options.messageInsertResult ?? { data: null, error: null }
                    );
                  },
                };
              },
            };
          },
        };
      }

      throw new Error(`Unexpected table: ${table}`);
    },
  };

  return {
    client: client as unknown as SupabaseClient,
    fromCalls,
  };
}

describe('signalingProtocol', () => {
  describe('getCanonicalRoomChannelName', () => {
    it('normalizes room codes into canonical room:CODE channel names', () => {
      expect(getCanonicalRoomChannelName('abc-def-ghi')).toBe('room:ABCDEFGHI');
      expect(getCanonicalRoomChannelName('  xy1 234-zt ')).toBe('room:XY1234ZT');
    });
  });

  describe('shouldAcceptEnvelope', () => {
    it('filters out self envelopes and mismatched targeted envelopes', () => {
      const dedup = new Map<string, number>();

      expect(
        shouldAcceptEnvelope(makeEnvelope({ from: 'self-id' }), 'self-id', dedup),
      ).toBe(false);

      expect(
        shouldAcceptEnvelope(
          makeEnvelope({ to: 'someone-else' }),
          'self-id',
          dedup,
        ),
      ).toBe(false);

      expect(
        shouldAcceptEnvelope(makeEnvelope({ to: 'self-id' }), 'self-id', dedup),
      ).toBe(true);
    });

    it('rejects invalid seq/epoch and deduplicates monotonically per (from, epoch)', () => {
      const dedup = new Map<string, number>();

      expect(
        shouldAcceptEnvelope(makeEnvelope({ seq: 0 }), 'self-id', dedup),
      ).toBe(false);
      expect(
        shouldAcceptEnvelope(makeEnvelope({ epoch: Number.NaN }), 'self-id', dedup),
      ).toBe(false);

      // First seq=1 accepted
      expect(
        shouldAcceptEnvelope(makeEnvelope({ seq: 1 }), 'self-id', dedup),
      ).toBe(true);
      // Duplicate seq=1 rejected
      expect(
        shouldAcceptEnvelope(makeEnvelope({ seq: 1 }), 'self-id', dedup),
      ).toBe(false);
      // Higher seq=3 accepted
      expect(
        shouldAcceptEnvelope(makeEnvelope({ seq: 3 }), 'self-id', dedup),
      ).toBe(true);
      // Out-of-order seq=2 <= 3 rejected
      expect(
        shouldAcceptEnvelope(makeEnvelope({ seq: 2 }), 'self-id', dedup),
      ).toBe(false);
      // Reconnect with new epoch resets sequence tracking for that peer
      expect(
        shouldAcceptEnvelope(
          makeEnvelope({ epoch: 2000, seq: 1 }),
          'self-id',
          dedup,
        ),
      ).toBe(true);
    });
  });

  describe('extractParticipantsFromPresenceState', () => {
    it('deduplicates and orders participants deterministically by joinedAt', () => {
      const participants = extractParticipantsFromPresenceState({
        'p-2': [
          {
            participantId: 'p-2',
            displayName: 'Guest',
            role: 'guest',
            joinedAt: 200,
            audioEnabled: false,
            videoEnabled: true,
          },
        ],
        'p-1': [
          {
            participantId: 'p-1',
            displayName: 'Host',
            role: 'host',
            joinedAt: 100,
            audioEnabled: true,
            videoEnabled: true,
          },
        ],
      });

      expect(participants.map((p) => p.participantId)).toEqual(['p-1', 'p-2']);
      expect(participants[0].role).toBe('host');
      expect(participants[1].audioEnabled).toBe(false);
    });
  });

  describe('roomService', () => {
    it('hashes passcodes with SHA-256 hex digest', async () => {
      const digest = await hashPasscode('secret123');
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
      // Known SHA-256 of "secret123"
      expect(digest).toBe(
        'fcf730b6d95236ecd3c9fc2d92d7b6b2bb061514961aec041d6c7a7192f592e4',
      );
    });

    it('falls back to ephemeral room when Supabase client is null', async () => {
      const created = await createRoom(
        { code: 'abc-def-ghi', title: 'Standup', hostId: 'host-1' },
        null,
      );
      expect(created.isPersistent).toBe(false);
      expect(created.code).toBe('ABCDEFGHI');
      expect(created.id).toBe('ephemeral-ABCDEFGHI');

      const joined = await joinRoom({ code: 'abc-def-ghi' }, null);
      expect(joined.isPersistent).toBe(false);
      expect(joined.code).toBe('ABCDEFGHI');
    });

    it('persists rooms and enforces ended, locked, and passcode checks on join', async () => {
      const passcodeHash = await hashPasscode('zoom-pass');
      const baseDbRow = {
        id: 'db-room-1',
        code: 'ROOM1234',
        title: 'All Hands',
        host_id: 'host-1',
        passcode_hash: passcodeHash,
        is_locked: false,
        ended_at: null,
        created_at: new Date().toISOString(),
      };

      const { client: createClientMock } = createMockRoomsClient({
        insertResult: { data: baseDbRow, error: null },
      });
      const created = await createRoom(
        {
          code: 'room-1234',
          title: 'All Hands',
          hostId: 'host-1',
          passcode: 'zoom-pass',
        },
        createClientMock,
      );
      expect(created.isPersistent).toBe(true);
      expect(created.hasPasscode).toBe(true);
      expect((created as unknown as Record<string, unknown>).passcode_hash).toBeUndefined();

      // Duplicate room error
      const { client: dupClient } = createMockRoomsClient({
        insertResult: { data: null, error: { code: '23505' } },
      });
      await expect(
        createRoom({ code: 'room-1234', hostId: 'host-1' }, dupClient),
      ).rejects.toThrow('already exists');

      // Ended room
      const { client: endedClient } = createMockRoomsClient({
        maybeSingleResult: {
          data: { ...baseDbRow, ended_at: '2026-12-11T01:00:00.000Z' },
          error: null,
        },
      });
      await expect(
        joinRoom({ code: 'ROOM1234', passcode: 'zoom-pass' }, endedClient),
      ).rejects.toThrow('ended');

      // Expired link (created more than 12 hours ago)
      const { client: expiredClient } = createMockRoomsClient({
        maybeSingleResult: {
          data: {
            ...baseDbRow,
            created_at: new Date(Date.now() - ROOM_LINK_TTL_MS - 1000).toISOString(),
          },
          error: null,
        },
      });
      await expect(
        joinRoom({ code: 'ROOM1234', passcode: 'zoom-pass' }, expiredClient),
      ).rejects.toThrow('expired');

      // Locked room
      const { client: lockedClient } = createMockRoomsClient({
        maybeSingleResult: {
          data: { ...baseDbRow, is_locked: true },
          error: null,
        },
      });
      await expect(
        joinRoom({ code: 'ROOM1234', passcode: 'zoom-pass' }, lockedClient),
      ).rejects.toThrow('locked');

      // Missing / wrong passcode
      const { client: passClient } = createMockRoomsClient({
        maybeSingleResult: { data: baseDbRow, error: null },
      });
      await expect(joinRoom({ code: 'ROOM1234' }, passClient)).rejects.toThrow(
        'passcode is required',
      );
      await expect(
        joinRoom({ code: 'ROOM1234', passcode: 'wrong' }, passClient),
      ).rejects.toThrow('Incorrect meeting passcode');

      // Correct passcode succeeds
      const joined = await joinRoom(
        { code: 'ROOM1234', passcode: 'zoom-pass' },
        passClient,
      );
      expect(joined.id).toBe('db-room-1');
      expect(joined.hasPasscode).toBe(true);
    });

    it('expires shared room links exactly 12 hours after creation', () => {
      const created = '2026-12-11T00:00:00.000Z';
      const createdMs = Date.parse(created);
      expect(ROOM_LINK_TTL_MS).toBe(12 * 60 * 60 * 1000);
      expect(isRoomLinkExpired(created, createdMs + ROOM_LINK_TTL_MS - 1)).toBe(false);
      expect(isRoomLinkExpired(created, createdMs + ROOM_LINK_TTL_MS)).toBe(true);
      expect(isRoomLinkExpired('not-a-date', createdMs)).toBe(false);
    });

    it('gates room_messages Postgres reads/writes on room.isPersistent', async () => {
      const { client, fromCalls } = createMockRoomsClient({
        messagesSelectResult: { data: [], error: null },
        messageInsertResult: { data: null, error: null },
      });
      const fromSpy = vi.spyOn(client, 'from');

      const ephemeralRoom: RoomRecord = {
        id: 'ephemeral-ABC123',
        code: 'ABC123',
        title: 'Ephemeral',
        hostId: 'host-1',
        hasPasscode: false,
        isLocked: false,
        isPersistent: false,
        endedAt: null,
        createdAt: '2026-12-11T00:00:00.000Z',
      };

      expect(await fetchRoomMessages(ephemeralRoom, client)).toEqual([]);
      const msg = await sendRoomMessage(
        ephemeralRoom,
        { senderId: 'host-1', senderName: 'Host', content: 'hi' },
        client,
      );
      expect(msg.content).toBe('hi');
      expect(fromSpy).not.toHaveBeenCalled();
      expect(fromCalls).toHaveLength(0);
    });
  });
});
