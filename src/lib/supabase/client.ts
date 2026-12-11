import { createClient, type SupabaseClient } from '@supabase/supabase-js';

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
];

const PLACEHOLDER_URL_MARKER = 'your-project-ref.supabase.co';
const PLACEHOLDER_KEY_MARKER = 'your-anon-public-key';

let cachedDefaultClient: SupabaseClient | null = null;
let cachedDefaultSignature = '';

function readEnv(key: string): string | undefined {
  const env = (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env;
  return env?.[key];
}

export function isSupabaseConfigured(url?: string, anonKey?: string): boolean {
  const resolvedUrl = (url ?? readEnv('VITE_SUPABASE_URL') ?? '').trim();
  const resolvedKey = (anonKey ?? readEnv('VITE_SUPABASE_ANON_KEY') ?? '').trim();

  if (!resolvedUrl || !resolvedKey) {
    return false;
  }
  if (resolvedUrl.includes(PLACEHOLDER_URL_MARKER) || resolvedKey === PLACEHOLDER_KEY_MARKER) {
    return false;
  }
  try {
    const parsed = new URL(resolvedUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function getSupabaseClient(url?: string, anonKey?: string): SupabaseClient | null {
  const hasExplicitArgs = typeof url === 'string' && typeof anonKey === 'string';
  const resolvedUrl = (url ?? readEnv('VITE_SUPABASE_URL') ?? '').trim();
  const resolvedKey = (anonKey ?? readEnv('VITE_SUPABASE_ANON_KEY') ?? '').trim();

  if (!isSupabaseConfigured(resolvedUrl, resolvedKey)) {
    return null;
  }

  if (hasExplicitArgs) {
    return createClient(resolvedUrl, resolvedKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
      realtime: {
        params: {
          eventsPerSecond: 30,
        },
      },
    });
  }

  const signature = `${resolvedUrl}::${resolvedKey}`;
  if (cachedDefaultClient && cachedDefaultSignature === signature) {
    return cachedDefaultClient;
  }

  cachedDefaultClient = createClient(resolvedUrl, resolvedKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    realtime: {
      params: {
        eventsPerSecond: 30,
      },
    },
  });
  cachedDefaultSignature = signature;
  return cachedDefaultClient;
}

export function resetSupabaseClientCache(): void {
  cachedDefaultClient = null;
  cachedDefaultSignature = '';
}

export function getIceServers(rawJson?: string): RTCIceServer[] {
  const raw = rawJson ?? readEnv('VITE_ICE_SERVERS');
  if (typeof raw !== 'string') {
    return DEFAULT_ICE_SERVERS.map((entry) => ({ ...entry }));
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return DEFAULT_ICE_SERVERS.map((entry) => ({ ...entry }));
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) {
      return DEFAULT_ICE_SERVERS.map((entry) => ({ ...entry }));
    }

    // Explicitly preserve empty array "[]" (used in E2E for local host-candidate gathering)
    const valid = parsed.filter((item): item is RTCIceServer => {
      if (typeof item !== 'object' || item === null) {
        return false;
      }
      const urls = (item as { urls?: unknown }).urls;
      return (
        typeof urls === 'string' ||
        (Array.isArray(urls) && urls.every((u) => typeof u === 'string'))
      );
    });

    return valid;
  } catch {
    return DEFAULT_ICE_SERVERS.map((entry) => ({ ...entry }));
  }
}
