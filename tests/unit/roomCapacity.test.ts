import { describe, expect, it } from 'vitest';
import {
  admitParticipants,
  LOW_RES_THRESHOLD_PARTICIPANTS,
  MAX_ROOM_PARTICIPANTS,
  selectVideoQualityMode,
} from '../../src/lib/utils/roomCapacity';
import type { ParticipantPresence } from '../../src/types/meeting';

function presence(id: string, joinedAt: number): ParticipantPresence {
  return {
    participantId: id,
    displayName: id,
    role: 'guest',
    joinedAt,
    audioEnabled: true,
    videoEnabled: true,
    screenSharing: false,
    handRaised: false,
  };
}

describe('roomCapacity', () => {
  it('caps rooms at 10 participants with ultra-low threshold at 6', () => {
    expect(MAX_ROOM_PARTICIPANTS).toBe(10);
    expect(LOW_RES_THRESHOLD_PARTICIPANTS).toBe(6);
  });

  it('admits everyone when under capacity', () => {
    const list = [presence('a', 1), presence('b', 2)];
    const { admitted, overflow } = admitParticipants(list);
    expect(admitted.map((p) => p.participantId)).toEqual(['a', 'b']);
    expect(overflow).toHaveLength(0);
  });

  it('rejects the latest joiners beyond 10 participants, regardless of input order', () => {
    const list = [11, 3, 1, 10, 6, 2, 9, 5, 8, 4, 7].map((n) =>
      presence(`p${n}`, n * 100),
    );
    const { admitted, overflow } = admitParticipants(list);
    expect(admitted.map((p) => p.participantId)).toEqual([
      'p1',
      'p2',
      'p3',
      'p4',
      'p5',
      'p6',
      'p7',
      'p8',
      'p9',
      'p10',
    ]);
    expect(overflow.map((p) => p.participantId)).toEqual(['p11']);
  });

  it('breaks joinedAt ties deterministically by participantId', () => {
    const base = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => presence(`p${n}`, n));
    const a = admitParticipants([...base, presence('zzz', 20), presence('aaa', 20)]);
    const b = admitParticipants([presence('aaa', 20), ...base, presence('zzz', 20)]);
    expect(a.overflow.map((p) => p.participantId)).toEqual(['zzz']);
    expect(b.overflow.map((p) => p.participantId)).toEqual(['zzz']);
  });

  it('auto-drops to ultra-low video quality once more than 6 participants join', () => {
    expect(selectVideoQualityMode(2, 'gallery')).toBe('high');
    expect(selectVideoQualityMode(3, 'gallery')).toBe('medium');
    expect(selectVideoQualityMode(5, 'gallery')).toBe('low');
    expect(selectVideoQualityMode(6, 'gallery')).toBe('low');
    expect(selectVideoQualityMode(6, 'speaker')).toBe('high');

    // 7+ participants force ultra-low in both gallery and speaker layouts
    expect(selectVideoQualityMode(7, 'gallery')).toBe('ultra-low');
    expect(selectVideoQualityMode(7, 'speaker')).toBe('ultra-low');
    expect(selectVideoQualityMode(10, 'gallery')).toBe('ultra-low');
    expect(selectVideoQualityMode(10, 'speaker')).toBe('ultra-low');
  });
});
