const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/**
 * Strips non-alphanumeric characters and uppercases the room code.
 */
export function normalizeRoomCode(code: string): string {
  return code.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
}

/**
 * Formats a room code into readable hyphenated groups (e.g. ABC-DEFG or ABC-DEF-GHI).
 */
export function formatRoomCode(code: string): string {
  const normalized = normalizeRoomCode(code);
  if (normalized.length === 0) {
    return '';
  }
  if (normalized.length === 7) {
    return `${normalized.slice(0, 3)}-${normalized.slice(3)}`;
  }
  if (normalized.length <= 4) {
    return normalized;
  }
  const groups: string[] = [];
  for (let i = 0; i < normalized.length; i += 3) {
    groups.push(normalized.slice(i, i + 3));
  }
  return groups.join('-');
}

/**
 * Generates a 9-character alphanumeric room code formatted cleanly as ABC-DEF-GHI.
 */
export function generateRoomCode(length = 9): string {
  const chars: string[] = [];
  const randomBytes = new Uint8Array(length);

  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(randomBytes);
    for (let i = 0; i < length; i++) {
      chars.push(CODE_ALPHABET[randomBytes[i] % CODE_ALPHABET.length]);
    }
  } else {
    for (let i = 0; i < length; i++) {
      chars.push(CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)]);
    }
  }

  return formatRoomCode(chars.join(''));
}

/**
 * Validates that a room code normalizes to 6-12 alphanumeric characters.
 */
export function isValidRoomCode(code: string): boolean {
  const normalized = normalizeRoomCode(code);
  return /^[A-Z0-9]{6,12}$/.test(normalized);
}
