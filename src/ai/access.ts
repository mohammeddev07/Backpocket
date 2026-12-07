import { CLOUD_CONFIGURED, SHARED_AI_ENABLED } from '../config';
import type { AuthUser } from '../cloud/auth';
import { store } from '../data/store';
import { hasByokKey, setByokHealth } from './byok';

// Who may use AI, and how (BYOK-first, guest-friendly):
//  byok        - user saved their own Gemini key (works signed in OR as guest, overrides shared key)
//  byok-error  - user's saved Gemini key failed mid-session (invalid/revoked/referrer-blocked)
//  server      - optional allowlist fallback (signed-in allowlisted account with no BYOK key)
//  needs-key   - signed in, no BYOK key and not using shared fallback
//  guest       - not signed in and no BYOK key yet (can still add a BYOK key anytime)
//  checking    - resolving optional shared-key fallback

export type AiMode = 'unavailable' | 'guest' | 'checking' | 'server' | 'byok' | 'byok-error' | 'needs-key';

const ACCESS_CACHE_MS = 12 * 3600_000;
const cacheKey = (uid: string) => 'backpocket_ai_access:' + uid;

let mode: AiMode = hasByokKey() ? 'byok' : 'guest';
let userId: string | null = null;
let lastByokError: string | null = null;
const listeners = new Set<(m: AiMode) => void>();

// Features that pick between AI and non-AI paths at startup wait for the first
// access check to resolve.
let settle!: () => void;
const settled = new Promise<void>((resolve) => { settle = resolve; });
if (!CLOUD_CONFIGURED || hasByokKey()) settle();

/** Resolves once the first access check has finished (or after 10 s). */
export function aiSettled(): Promise<void> {
  return Promise.race([settled, new Promise<void>((resolve) => setTimeout(resolve, 10_000))]);
}

export function aiMode(): AiMode { return mode; }
export function byokErrorReason(): string | null { return lastByokError; }

export function onAiModeChange(fn: (m: AiMode) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function set(next: AiMode): void {
  if (next === mode) return;
  mode = next;
  listeners.forEach((fn) => fn(mode));
}

/** AI can run right now (access + the user's on/off toggle). */
export function aiReady(): boolean {
  return (mode === 'server' || mode === 'byok') && store.settings.aiEnabled;
}

function readCache(uid: string): 'server' | 'not_allowlisted' | null {
  try {
    const c = JSON.parse(localStorage.getItem(cacheKey(uid)) || 'null') as { mode: 'server' | 'not_allowlisted'; at: number } | null;
    return c && Date.now() - c.at < ACCESS_CACHE_MS ? c.mode : null;
  } catch { return null; }
}
function writeCache(uid: string, m: 'server' | 'not_allowlisted'): void {
  try { localStorage.setItem(cacheKey(uid), JSON.stringify({ mode: m, at: Date.now() })); } catch { /* ignore */ }
}

/** Re-evaluates access for the current user. BYOK always takes priority over the shared key. */
export async function refreshAiAccess(user: AuthUser | null, force = false): Promise<void> {
  try { await checkAccess(user, force); } finally { settle(); }
}

async function checkAccess(user: AuthUser | null, force: boolean): Promise<void> {
  userId = user?.id ?? null;

  // User's own key always wins over the shared fallback (and works for guests too).
  if (hasByokKey() && (store.settings.aiPreferByok || !user || !SHARED_AI_ENABLED || !CLOUD_CONFIGURED)) {
    set(lastByokError ? 'byok-error' : 'byok');
    return;
  }

  if (!user) {
    set('guest');
    return;
  }

  if (!CLOUD_CONFIGURED || !SHARED_AI_ENABLED) {
    set('needs-key');
    return;
  }

  const cached = force ? null : readCache(user.id);
  if (cached) {
    set(cached === 'server' ? 'server' : 'needs-key');
    return;
  }

  set('checking');
  try {
    const { serverCall, AiError } = await import('./client');
    try {
      await serverCall('status', {} as Record<string, never>);
      writeCache(user.id, 'server');
      set('server');
    } catch (e) {
      if (e instanceof AiError && (e.code === 'not_allowlisted' || e.code === 'shared_disabled')) {
        writeCache(user.id, 'not_allowlisted');
        set(hasByokKey() ? 'byok' : 'needs-key');
      } else {
        set(hasByokKey() ? 'byok' : 'needs-key');
      }
    }
  } catch {
    set(hasByokKey() ? 'byok' : 'needs-key');
  }
}

/** The server said 403 not_allowlisted or shared_disabled mid-session. */
export function markNotAllowlisted(): void {
  if (userId) writeCache(userId, 'not_allowlisted');
  set(hasByokKey() ? (lastByokError ? 'byok-error' : 'byok') : (userId ? 'needs-key' : 'guest'));
}

/** A BYOK call failed with bad_key mid-session: pause background calls and surface recovery UI. */
export function markByokInvalid(reason: string): void {
  lastByokError = reason;
  setByokHealth({ ok: false, code: 'invalid_key', message: reason, checkedAt: Date.now() });
  if (hasByokKey()) set('byok-error');
}

/** Clears a mid-session BYOK error after a key passes validation again. */
export function clearByokInvalid(): void {
  lastByokError = null;
  if (hasByokKey()) set('byok');
}

/** After the user adds, updates, or removes their own key. */
export function byokKeyChanged(user: AuthUser | null = null): void {
  lastByokError = null;
  if (hasByokKey()) {
    set('byok');
    return;
  }
  // Key was removed: fall back to cached shared status if signed in, otherwise needs-key/guest.
  if (userId) {
    const cached = SHARED_AI_ENABLED && CLOUD_CONFIGURED ? readCache(userId) : null;
    if (cached === 'server') { set('server'); return; }
    if (user && SHARED_AI_ENABLED && CLOUD_CONFIGURED) { void refreshAiAccess(user, false); return; }
    set('needs-key');
  } else {
    set('guest');
  }
}
