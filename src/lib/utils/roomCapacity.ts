import type { LayoutMode, ParticipantPresence, VideoQualityMode } from '../../types/meeting';

/**
 * Maximum participants per room. The app uses a full-mesh WebRTC topology
 * (every peer uploads a separate stream to every other peer). Above 6
 * participants, outgoing video automatically drops to ultra-low resolution
 * and 15 fps to keep uplink bandwidth manageable up to 10 participants.
 */
export const MAX_ROOM_PARTICIPANTS = 10;

/** Participant count threshold above which ultra-low video quality is forced. */
export const LOW_RES_THRESHOLD_PARTICIPANTS = 6;

export const ROOM_FULL_MESSAGE = `This room is full (maximum ${MAX_ROOM_PARTICIPANTS} participants).`;

/**
 * Deterministically splits presence into admitted / overflow participants.
 * Every client computes the same result: earliest `joinedAt` wins, ties broken
 * by `participantId`, so simultaneous joiners never both get admitted.
 */
export function admitParticipants(
  participants: ParticipantPresence[],
  max: number = MAX_ROOM_PARTICIPANTS,
): { admitted: ParticipantPresence[]; overflow: ParticipantPresence[] } {
  const ordered = [...participants].sort((a, b) =>
    a.joinedAt !== b.joinedAt
      ? a.joinedAt - b.joinedAt
      : a.participantId < b.participantId
        ? -1
        : a.participantId > b.participantId
          ? 1
          : 0,
  );
  return { admitted: ordered.slice(0, max), overflow: ordered.slice(max) };
}

/**
 * Chooses outgoing WebRTC video encoding quality based on total room size
 * (self + remote peers) and current layout. Once more than 6 participants are
 * in the room, ultra-low quality is forced regardless of layout to protect
 * full-mesh uplink bandwidth.
 */
export function selectVideoQualityMode(
  totalParticipants: number,
  layoutMode: LayoutMode,
): VideoQualityMode {
  if (totalParticipants > LOW_RES_THRESHOLD_PARTICIPANTS) {
    return 'ultra-low';
  }
  const remotePeers = Math.max(0, totalParticipants - 1);
  if (layoutMode === 'gallery') {
    if (remotePeers >= 4) {
      return 'low';
    }
    if (remotePeers >= 2) {
      return 'medium';
    }
  }
  return 'high';
}
