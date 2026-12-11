import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';
import type {
  ParticipantPresence,
  SignalEnvelope,
  SignalType,
} from '../../types/meeting';
import { normalizeRoomCode } from '../utils/roomCode';

const MAX_DEDUP_ENTRIES = 2000;

export function getCanonicalRoomChannelName(roomCode: string): string {
  return `room:${normalizeRoomCode(roomCode)}`;
}

export function shouldAcceptEnvelope(
  envelope: SignalEnvelope<unknown>,
  selfId: string,
  highestSeqMap: Map<string, number>,
): boolean {
  if (!envelope || typeof envelope !== 'object') {
    return false;
  }
  if (typeof envelope.from !== 'string' || envelope.from.length === 0) {
    return false;
  }
  if (envelope.from === selfId) {
    return false;
  }
  if (envelope.to && envelope.to !== selfId) {
    return false;
  }
  if (
    typeof envelope.epoch !== 'number' ||
    !Number.isFinite(envelope.epoch) ||
    typeof envelope.seq !== 'number' ||
    !Number.isFinite(envelope.seq) ||
    envelope.seq <= 0
  ) {
    return false;
  }

  const dedupKey = `${envelope.from}:${envelope.epoch}`;
  const prevHighest = highestSeqMap.get(dedupKey);
  if (prevHighest !== undefined && envelope.seq <= prevHighest) {
    return false;
  }

  if (prevHighest === undefined && highestSeqMap.size >= MAX_DEDUP_ENTRIES) {
    const oldestKey = highestSeqMap.keys().next().value;
    if (oldestKey !== undefined) {
      highestSeqMap.delete(oldestKey);
    }
  }
  highestSeqMap.set(dedupKey, envelope.seq);
  return true;
}

function isPresenceRecord(value: unknown): value is ParticipantPresence {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Partial<ParticipantPresence>;
  return (
    typeof candidate.participantId === 'string' &&
    candidate.participantId.length > 0 &&
    typeof candidate.displayName === 'string'
  );
}

export function extractParticipantsFromPresenceState(
  presenceState: Record<string, Array<Record<string, unknown>>>,
): ParticipantPresence[] {
  const byId = new Map<string, ParticipantPresence>();

  for (const metas of Object.values(presenceState)) {
    if (!Array.isArray(metas)) {
      continue;
    }
    for (const rawMeta of metas) {
      if (!isPresenceRecord(rawMeta)) {
        continue;
      }
      const existing = byId.get(rawMeta.participantId);
      const normalized: ParticipantPresence = {
        participantId: rawMeta.participantId,
        displayName: rawMeta.displayName,
        role: rawMeta.role === 'host' ? 'host' : 'guest',
        joinedAt: typeof rawMeta.joinedAt === 'number' ? rawMeta.joinedAt : 0,
        audioEnabled: Boolean(rawMeta.audioEnabled),
        videoEnabled: Boolean(rawMeta.videoEnabled),
        screenSharing: Boolean(rawMeta.screenSharing),
        handRaised: Boolean(rawMeta.handRaised),
      };

      if (!existing || normalized.joinedAt >= existing.joinedAt) {
        byId.set(normalized.participantId, normalized);
      }
    }
  }

  return Array.from(byId.values()).sort((a, b) => {
    if (a.joinedAt !== b.joinedAt) {
      return a.joinedAt - b.joinedAt;
    }
    return a.participantId.localeCompare(b.participantId);
  });
}

export interface SignalingChannelCallbacks {
  onPresenceSync?: (participants: ParticipantPresence[]) => void;
  onSignal?: (envelope: SignalEnvelope<unknown>) => void;
  onStatusChange?: (status: string) => void;
}

export interface SignalingChannelOptions {
  supabase: SupabaseClient;
  roomCode: string;
  selfId: string;
  epoch?: number;
  callbacks?: SignalingChannelCallbacks;
}

export class SignalingChannel {
  private readonly supabase: SupabaseClient;
  private readonly roomCode: string;
  private readonly selfId: string;
  private readonly epoch: number;
  private readonly callbacks: SignalingChannelCallbacks;
  private readonly highestSeqMap = new Map<string, number>();

  private channel: RealtimeChannel | null = null;
  private seq = 0;
  private isDisconnected = false;

  constructor(options: SignalingChannelOptions) {
    this.supabase = options.supabase;
    this.roomCode = normalizeRoomCode(options.roomCode);
    this.selfId = options.selfId;
    this.epoch = options.epoch ?? Date.now();
    this.callbacks = options.callbacks ?? {};
  }

  get channelName(): string {
    return getCanonicalRoomChannelName(this.roomCode);
  }

  get sessionEpoch(): number {
    return this.epoch;
  }

  async connect(initialPresence: ParticipantPresence): Promise<void> {
    if (this.channel) {
      return;
    }
    this.isDisconnected = false;

    const channel = this.supabase.channel(this.channelName, {
      config: {
        broadcast: {
          self: false,
          ack: false,
        },
        presence: {
          key: this.selfId,
        },
      },
    });

    const emitPresence = () => {
      if (this.isDisconnected) {
        return;
      }
      const state = channel.presenceState() as Record<string, Array<Record<string, unknown>>>;
      const participants = extractParticipantsFromPresenceState(state);
      this.callbacks.onPresenceSync?.(participants);
    };

    channel.on('presence', { event: 'sync' }, emitPresence);
    channel.on('presence', { event: 'join' }, emitPresence);
    channel.on('presence', { event: 'leave' }, emitPresence);

    channel.on('broadcast', { event: 'signal' }, (msg) => {
      if (this.isDisconnected) {
        return;
      }
      const envelope = (msg as { payload?: SignalEnvelope<unknown> })?.payload;
      if (!envelope) {
        return;
      }
      if (!shouldAcceptEnvelope(envelope, this.selfId, this.highestSeqMap)) {
        return;
      }
      this.callbacks.onSignal?.(envelope);
    });

    this.channel = channel;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      channel.subscribe((status, err) => {
        this.callbacks.onStatusChange?.(status);
        if (settled) {
          return;
        }
        if (status === 'SUBSCRIBED') {
          settled = true;
          resolve();
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          settled = true;
          reject(err ?? new Error(`Realtime channel failed with status ${status}`));
        }
      });
    });

    if (!this.isDisconnected) {
      await channel.track(initialPresence);
    }
  }

  async updatePresence(presence: ParticipantPresence): Promise<void> {
    if (!this.channel || this.isDisconnected) {
      return;
    }
    await this.channel.track(presence);
  }

  async sendSignal<T>(
    type: SignalType,
    payload: T,
    to?: string,
  ): Promise<SignalEnvelope<T>> {
    this.seq += 1;
    const envelope: SignalEnvelope<T> = {
      type,
      from: this.selfId,
      ...(to ? { to } : {}),
      epoch: this.epoch,
      seq: this.seq,
      payload,
    };

    if (!this.channel || this.isDisconnected) {
      return envelope;
    }

    await this.channel.send({
      type: 'broadcast',
      event: 'signal',
      payload: envelope,
    });

    return envelope;
  }

  async disconnect(): Promise<void> {
    if (this.isDisconnected && !this.channel) {
      return;
    }
    this.isDisconnected = true;
    const activeChannel = this.channel;
    this.channel = null;
    this.highestSeqMap.clear();

    if (activeChannel) {
      try {
        await activeChannel.untrack();
      } catch {
        // Ignore untrack failures during teardown
      }
      try {
        await this.supabase.removeChannel(activeChannel);
      } catch {
        // Ignore removeChannel failures during teardown
      }
    }
  }
}
