import type { SupabaseClient } from '@supabase/supabase-js';
import type { ChatMessage, RoomRecord } from '../../types/meeting';
import { isValidRoomCode, normalizeRoomCode } from '../utils/roomCode';
import { getSupabaseClient } from './client';

interface DbRoomRow {
  id: string;
  code: string;
  title: string;
  host_id: string;
  passcode_hash: string | null;
  is_locked: boolean;
  ended_at: string | null;
  created_at: string;
}

interface DbRoomMessageRow {
  id: string;
  room_id: string;
  sender_id: string;
  sender_name: string;
  content: string;
  created_at: string;
}

export interface CreateRoomInput {
  code: string;
  title?: string;
  hostId: string;
  passcode?: string;
}

export interface JoinRoomInput {
  code: string;
  passcode?: string;
}

export interface SendRoomMessageInput {
  id?: string;
  senderId: string;
  senderName: string;
  content: string;
  createdAt?: string;
}

function generateUuid(): string {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/** Shared meeting links expire this long after the room was created. */
export const ROOM_LINK_TTL_MS = 12 * 60 * 60 * 1000;

export function getRoomExpiresAt(createdAt: string): Date | null {
  const created = Date.parse(createdAt);
  return Number.isNaN(created) ? null : new Date(created + ROOM_LINK_TTL_MS);
}

export function isRoomLinkExpired(createdAt: string, now: number = Date.now()): boolean {
  const expiresAt = getRoomExpiresAt(createdAt);
  return expiresAt !== null && now >= expiresAt.getTime();
}

export async function hashPasscode(passcode: string): Promise<string> {
  const encoded = new TextEncoder().encode(passcode);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', encoded);
  const bytes = new Uint8Array(digest);
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function mapDbRoomToRecord(row: DbRoomRow): RoomRecord {
  return {
    id: row.id,
    code: normalizeRoomCode(row.code),
    title: row.title,
    hostId: row.host_id,
    hasPasscode: Boolean(row.passcode_hash),
    isLocked: Boolean(row.is_locked),
    isPersistent: true,
    endedAt: row.ended_at ?? null,
    createdAt: row.created_at,
  };
}

function mapDbMessageToChatMessage(row: DbRoomMessageRow): ChatMessage {
  return {
    id: row.id,
    roomId: row.room_id,
    senderId: row.sender_id,
    senderName: row.sender_name,
    content: row.content,
    createdAt: row.created_at,
  };
}

function createEphemeralRoom(params: {
  code: string;
  title: string;
  hostId: string;
  hasPasscode: boolean;
}): RoomRecord {
  const now = new Date().toISOString();
  return {
    id: `ephemeral-${params.code}`,
    code: params.code,
    title: params.title,
    hostId: params.hostId,
    hasPasscode: params.hasPasscode,
    isLocked: false,
    isPersistent: false,
    endedAt: null,
    createdAt: now,
  };
}

export async function createRoom(
  input: CreateRoomInput,
  client?: SupabaseClient | null,
): Promise<RoomRecord> {
  const normalizedCode = normalizeRoomCode(input.code);
  if (!isValidRoomCode(normalizedCode)) {
    throw new Error('Room code must be 6 to 12 alphanumeric characters.');
  }

  const title = (input.title ?? '').trim() || 'Instant Meeting';
  const trimmedPasscode = input.passcode ?? '';
  const hasPasscode = trimmedPasscode.length > 0;
  const passcodeHash = hasPasscode ? await hashPasscode(trimmedPasscode) : null;

  const supabase = client === undefined ? getSupabaseClient() : client;
  if (!supabase) {
    return createEphemeralRoom({
      code: normalizedCode,
      title,
      hostId: input.hostId,
      hasPasscode,
    });
  }

  try {
    const { data, error } = await supabase
      .from('rooms')
      .insert({
        code: normalizedCode,
        title,
        host_id: input.hostId,
        passcode_hash: passcodeHash,
        is_locked: false,
      })
      .select('id, code, title, host_id, passcode_hash, is_locked, ended_at, created_at')
      .single();

    if (error) {
      if (error.code === '23505') {
        throw new Error('A room with this code already exists.');
      }
      return createEphemeralRoom({
        code: normalizedCode,
        title,
        hostId: input.hostId,
        hasPasscode,
      });
    }

    if (!data) {
      return createEphemeralRoom({
        code: normalizedCode,
        title,
        hostId: input.hostId,
        hasPasscode,
      });
    }

    return mapDbRoomToRecord(data as DbRoomRow);
  } catch (err) {
    if (err instanceof Error && err.message === 'A room with this code already exists.') {
      throw err;
    }
    return createEphemeralRoom({
      code: normalizedCode,
      title,
      hostId: input.hostId,
      hasPasscode,
    });
  }
}

export async function lookupRoomByCode(
  code: string,
  client?: SupabaseClient | null,
): Promise<RoomRecord | null> {
  const normalizedCode = normalizeRoomCode(code);
  if (!isValidRoomCode(normalizedCode)) {
    return null;
  }

  const supabase = client === undefined ? getSupabaseClient() : client;
  if (!supabase) {
    return null;
  }

  try {
    const { data, error } = await supabase
      .from('rooms')
      .select('id, code, title, host_id, passcode_hash, is_locked, ended_at, created_at')
      .eq('code', normalizedCode)
      .maybeSingle();

    if (error || !data) {
      return null;
    }

    return mapDbRoomToRecord(data as DbRoomRow);
  } catch {
    return null;
  }
}

export async function joinRoom(
  input: JoinRoomInput,
  client?: SupabaseClient | null,
): Promise<RoomRecord> {
  const normalizedCode = normalizeRoomCode(input.code);
  if (!isValidRoomCode(normalizedCode)) {
    throw new Error('Please enter a valid 6 to 12 character room code.');
  }

  const supabase = client === undefined ? getSupabaseClient() : client;
  if (!supabase) {
    return createEphemeralRoom({
      code: normalizedCode,
      title: `Meeting ${normalizedCode}`,
      hostId: '',
      hasPasscode: false,
    });
  }

  let row: DbRoomRow | null = null;
  try {
    const { data, error } = await supabase
      .from('rooms')
      .select('id, code, title, host_id, passcode_hash, is_locked, ended_at, created_at')
      .eq('code', normalizedCode)
      .maybeSingle();

    if (!error && data) {
      row = data as DbRoomRow;
    }
  } catch {
    row = null;
  }

  if (!row) {
    return createEphemeralRoom({
      code: normalizedCode,
      title: `Meeting ${normalizedCode}`,
      hostId: '',
      hasPasscode: false,
    });
  }

  if (row.ended_at !== null) {
    throw new Error('This meeting has already ended.');
  }

  if (isRoomLinkExpired(row.created_at)) {
    throw new Error('This meeting link has expired. Links are valid for 12 hours.');
  }

  if (row.is_locked) {
    throw new Error('This room is locked by the host.');
  }

  if (row.passcode_hash) {
    const provided = input.passcode ?? '';
    if (provided.length === 0) {
      throw new Error('A passcode is required to join this room.');
    }
    const providedHash = await hashPasscode(provided);
    if (providedHash !== row.passcode_hash) {
      throw new Error('Incorrect meeting passcode.');
    }
  }

  return mapDbRoomToRecord(row);
}

export async function setRoomLocked(
  room: RoomRecord,
  isLocked: boolean,
  client?: SupabaseClient | null,
): Promise<RoomRecord> {
  const supabase = client === undefined ? getSupabaseClient() : client;
  if (room.isPersistent && supabase) {
    try {
      await supabase
        .from('rooms')
        .update({ is_locked: isLocked })
        .eq('id', room.id);
    } catch {
      // Realtime host-action broadcast still synchronizes live room lock state.
    }
  }
  return { ...room, isLocked };
}

export async function endRoom(
  room: RoomRecord,
  client?: SupabaseClient | null,
): Promise<RoomRecord> {
  const endedAt = new Date().toISOString();
  const supabase = client === undefined ? getSupabaseClient() : client;
  if (room.isPersistent && supabase) {
    try {
      await supabase
        .from('rooms')
        .update({ ended_at: endedAt })
        .eq('id', room.id);
    } catch {
      // Realtime host-action broadcast still terminates active participants.
    }
  }
  return { ...room, endedAt };
}

export async function fetchRoomMessages(
  room: RoomRecord,
  client?: SupabaseClient | null,
): Promise<ChatMessage[]> {
  if (!room.isPersistent) {
    return [];
  }

  const supabase = client === undefined ? getSupabaseClient() : client;
  if (!supabase) {
    return [];
  }

  try {
    const { data, error } = await supabase
      .from('room_messages')
      .select('id, room_id, sender_id, sender_name, content, created_at')
      .eq('room_id', room.id)
      .order('created_at', { ascending: true });

    if (error || !Array.isArray(data)) {
      return [];
    }

    return (data as DbRoomMessageRow[]).map(mapDbMessageToChatMessage);
  } catch {
    return [];
  }
}

export async function sendRoomMessage(
  room: RoomRecord,
  input: SendRoomMessageInput,
  client?: SupabaseClient | null,
): Promise<ChatMessage> {
  const fallbackMessage: ChatMessage = {
    id: input.id ?? generateUuid(),
    roomId: room.id,
    senderId: input.senderId,
    senderName: input.senderName,
    content: input.content,
    createdAt: input.createdAt ?? new Date().toISOString(),
  };

  if (!room.isPersistent) {
    return fallbackMessage;
  }

  const supabase = client === undefined ? getSupabaseClient() : client;
  if (!supabase) {
    return fallbackMessage;
  }

  try {
    const { data, error } = await supabase
      .from('room_messages')
      .insert({
        id: fallbackMessage.id,
        room_id: room.id,
        sender_id: input.senderId,
        sender_name: input.senderName,
        content: input.content,
        created_at: fallbackMessage.createdAt,
      })
      .select('id, room_id, sender_id, sender_name, content, created_at')
      .single();

    if (error || !data) {
      return fallbackMessage;
    }

    return mapDbMessageToChatMessage(data as DbRoomMessageRow);
  } catch {
    return fallbackMessage;
  }
}
