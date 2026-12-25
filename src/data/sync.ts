import { getSupabase } from '../cloud/supabase';
import type { MergeOutcome } from './accountMerge';
import { createLiveChannel } from './liveChannel';
import type { OutboxEntry } from './localStore';
import { INBOX_COLOR, INBOX_NAME } from './migrate';
import { store } from './store';
import {
  CHUNK, isInvalidRow, isLimitError, isMissingBackend, knownIds, msFromIso, pullAllSince, pullSince, readChangedAt, upsertRows,
} from './supabaseStore';
import type { Kind, RowByKind, Snapshot } from './types';

// Offline-first sync. The UI only ever reads/writes the local store; this
// pushes the outbox (rows changed locally) and pulls rows changed on the
// server since the last cursor. Conflicts: last write wins, per row, by
// updated_at (enforced on the server by a trigger, and here on apply).

const KINDS: Kind[] = ['folders', 'links', 'plans'];
/** Re-read this much before the cursor, in case a slow transaction committed late. */
const OVERLAP_MS = 30_000;
const PERIODIC_MS = 90_000;
const PERIODIC_MAX_MS = 600_000;
const BACKOFF_BASE_MS = 15_000;
const BACKOFF_MAX_MS = 300_000;
/** How long to leave rows the server refused before trying them again. */
const REFUSED_RETRY_MS = 3_600_000;
/** Refused batches to split per sync; what is left goes on in the next one. */
const MAX_SPLITS = 40;
const META_LINKED = 'linkedUserId';
const cursorKey = (uid: string, kind: Kind) => `syncCursor:${uid}:${kind}`;
const changedKey = (uid: string) => `syncChangedAt:${uid}`;

/** Retry delay after `failures` in a row: 15 s doubling to 5 min, spread so devices don't retry in step. */
export function backoffDelay(failures: number, rand = Math.random): number {
  const cap = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (failures - 1));
  return Math.round(cap / 2 + rand() * (cap / 2));
}

/**
 * Time to the next background poll: 90 s while things change, stretching to 10 min
 * when idle, always +-20%. With the push channel up, polling is only a safety net.
 */
export function pollDelay(idleStreak: number, rand = Math.random, live = false): number {
  const base = live ? PERIODIC_MAX_MS : Math.min(PERIODIC_MAX_MS, PERIODIC_MS * 1.5 ** idleStreak);
  return Math.round(base * (0.8 + rand() * 0.4));
}

export type SyncStatus = 'local' | 'signed-out' | 'pending-link' | 'syncing' | 'synced' | 'offline' | 'error';
export interface SyncState {
  status: SyncStatus;
  lastSyncedAt: number | null;
  message?: string;
  /** With 'error': the sync worked except for rows the server refused, and `message` is written for people. */
  refused?: boolean;
}

let state: SyncState = { status: 'local', lastSyncedAt: null };
const listeners = new Set<(s: SyncState) => void>();
export function syncState(): SyncState { return state; }
export function onSyncState(fn: (s: SyncState) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function setSyncState(patch: Partial<SyncState>): void {
  state = { ...state, refused: undefined, ...patch };
  listeners.forEach((fn) => fn(state));
}

let activeUser: string | null = null;
const liveChannel = createLiveChannel({
  client: async () => {
    const sb = await getSupabase();
    // A private topic is refused if the join goes out before the user's token is set.
    await sb.realtime.setAuth();
    return sb;
  },
  doc: document,
  onSignal: requestSync,
});
let timer: ReturnType<typeof setTimeout> | undefined;
let queued = false;
let failures = 0;
/** Consecutive syncs that found nothing new; stretches the background poll. */
let idleStreak = 0;
/** Pull everything regardless of the change marker (first sync after linking). */
let forcePull = false;
/** Set once the server answers that sync_state / pull_changes don't exist (migration not applied). */
let fastUnavailable = false;

type Refusal = 'rows' | 'changes' | 'invalid';
const REFUSAL_MESSAGE: Record<Refusal, string> = {
  rows: 'Your account is full. Delete some saves to make room.',
  changes: 'Too many changes today. Syncing will continue tomorrow.',
  invalid: 'Some changes could not be synced. They are safe on this device.',
};
const refusalOf = (e: unknown): Refusal | null => isLimitError(e) ?? (isInvalidRow(e) ? 'invalid' : null);

/** No room for a new row, no room for a longer edit, or a value the server doesn't accept. */
type Held = 'new' | 'edit' | 'invalid';
/** Outbox rows the server refused, by key. `at` is the refused version, so a new edit is tried at once. */
const refused = new Map<string, { at: number; until: number; why: Held }>();
/** After the daily change limit, nothing is sent until then. */
let pushPausedUntil = 0;
/** Set by Retry: the next push also tries what is being held back. */
let retryHeld = false;

export async function linkedUserId(): Promise<string | null> {
  return (await store.db.getMeta<string | null>(META_LINKED)) ?? null;
}

/** The account's complete data plus the cursors to continue from. */
export interface AccountData { snapshot: Snapshot; cursors: Record<Kind, string | null> }

export async function fetchAccount(): Promise<AccountData> {
  const sb = await getSupabase();
  const snapshot: Snapshot = { folders: [], links: [], plans: [] };
  const cursors = { folders: null, links: null, plans: null } as Record<Kind, string | null>;
  for (const kind of KINDS) {
    cursors[kind] = await pullSince(sb, kind, null, (rows) => { (snapshot[kind] as RowByKind[typeof kind][]).push(...rows); });
  }
  return { snapshot, cursors };
}

async function pushSnapshot(userId: string, s: Snapshot): Promise<void> {
  const sb = await getSupabase();
  // Folders first, so links never reference a folder the server hasn't seen.
  for (const kind of KINDS) await upsertRows(sb, kind, s[kind] as never, userId);
}

/**
 * Makes this device mirror the account. With a merge outcome (guest upload),
 * the new rows are uploaded first and the local data is only replaced once
 * that succeeded - if the upload fails, nothing local changes.
 */
export async function adoptAccount(userId: string, account: AccountData, merge?: MergeOutcome): Promise<void> {
  const snapshot = merge ? merge.merged : account.snapshot;
  const upload: Snapshot = merge ? merge.upload : { folders: [], links: [], plans: [] };
  if (!snapshot.folders.some((f) => f.isSystem && f.deletedAt == null)) {
    const now = Date.now();
    const inbox = { id: userId, parentId: null, name: INBOX_NAME, color: INBOX_COLOR, isSystem: true, position: 0, createdAt: now, updatedAt: now, deletedAt: null };
    snapshot.folders.push(inbox);
    upload.folders.push(inbox);
  }
  try { await pushSnapshot(userId, upload); } catch (e) {
    const why = refusalOf(e);
    throw why ? new Error(REFUSAL_MESSAGE[why], { cause: e }) : e;
  }
  await store.db.outboxClear();
  await store.replaceAll(snapshot);
  await store.db.setMeta(META_LINKED, userId);
  for (const kind of KINDS) await store.db.setMeta(cursorKey(userId, kind), account.cursors[kind]);
  startSync(userId);
}

/** Forget the account link (sign out and wipe, account deleted). Local rows stay unless replaced. */
export async function unlinkAccount(): Promise<void> {
  const uid = await linkedUserId();
  await store.db.setMeta(META_LINKED, null);
  if (uid) {
    for (const kind of KINDS) await store.db.setMeta(cursorKey(uid, kind), null);
    await store.db.setMeta(changedKey(uid), null);
  }
  await store.db.outboxClear();
  store.trackOutbox = false;
}

export function startSync(userId: string): void {
  activeUser = userId;
  store.trackOutbox = true;
  failures = 0;
  idleStreak = 0;
  forcePull = true;
  refused.clear();
  pushPausedUntil = 0;
  retryHeld = false;
  requestSync(0);
  liveChannel.start(userId); // also leaves the previous account's channel
}

export function stopSync(status: 'local' | 'signed-out' | 'pending-link', message?: string): void {
  activeUser = null;
  liveChannel.stop();
  clearTimeout(timer);
  setSyncState({ status, message });
}

/** Debounced: many edits in a row become one sync. */
export function requestSync(delayMs = 1500): void {
  if (!activeUser) return;
  clearTimeout(timer);
  timer = setTimeout(() => void run(), delayMs);
}

/** The person asked to try again: includes refused rows, once. */
export function retrySync(): void {
  retryHeld = true;
  requestSync(0);
}

/** Runs a sync right away, after any sync already in flight (tests, "Retry"). */
export async function syncNow(): Promise<void> {
  clearTimeout(timer);
  if (inflight) await inflight;
  await run();
}

let inflight: Promise<void> | null = null;
function run(): Promise<void> {
  if (!activeUser) return Promise.resolve();
  if (inflight) { queued = true; return inflight; }
  inflight = runOnce().finally(() => {
    inflight = null;
    if (queued) { queued = false; requestSync(300); }
  });
  return inflight;
}

async function runOnce(): Promise<void> {
  if (!navigator.onLine) { setSyncState({ status: 'offline', message: undefined }); return; }
  setSyncState({ status: 'syncing', message: undefined });
  try {
    const { sent, refusal } = await push();
    const changed = await pull();
    idleStreak = sent || changed ? 0 : idleStreak + 1;
    failures = 0;
    // Refused rows are not a failure: `failures` stays 0, so the normal poll keeps pulling.
    if (refusal) setSyncState({ status: 'error', message: REFUSAL_MESSAGE[refusal], refused: true });
    else setSyncState({ status: 'synced', lastSyncedAt: Date.now(), message: undefined });
  } catch (e) {
    failures++;
    const offline = !navigator.onLine || (e instanceof TypeError && /fetch|network/i.test(e.message));
    setSyncState({ status: offline ? 'offline' : 'error', message: offline ? undefined : (e as Error)?.message });
    // Back off: 15s, 30s, 60s … capped at 5 min, with jitter.
    if (activeUser) timer = setTimeout(() => void run(), backoffDelay(failures));
  }
}

interface Waiting { entry: OutboxEntry; row: RowByKind[Kind] }

/** Sends the outbox. Rows the server refuses stay in it, and `refusal` says why. */
async function push(): Promise<{ sent: boolean; refusal: Refusal | null }> {
  const uid = activeUser!;
  const retry = retryHeld;
  retryHeld = false;
  if (retry) pushPausedUntil = 0;
  const entries = await store.db.outboxAll();
  const keys = new Set(entries.map((e) => e.key));
  for (const key of refused.keys()) if (!keys.has(key)) refused.delete(key);
  if (!entries.length) return { sent: false, refusal: null };
  const now = Date.now();
  if (now < pushPausedUntil) return { sent: false, refusal: 'changes' };

  const waiting: Waiting[] = [];
  const orphans: OutboxEntry[] = [];
  for (const entry of entries) {
    const row = store.map(entry.kind).get(entry.id);
    if (row) waiting.push({ entry, row }); else orphans.push(entry);
  }
  if (orphans.length) await store.db.outboxRemove(orphans);

  const isDue = ({ entry }: Waiting) => {
    const r = refused.get(entry.key);
    return retry || !r || r.at !== entry.at || now >= r.until;
  };
  const heldFor = (w: Waiting) => refused.get(w.entry.key)?.why;
  /** In a new folder the server refused: sending it would point at a folder no other device has. */
  const folderMissing = ({ row }: Waiting) => 'folderId' in row && refused.get('folders:' + row.folderId)?.why === 'new';
  const makesRoom = waiting.some((w) => w.row.deletedAt != null && isDue(w));
  const ready = waiting.filter((w) => isDue(w) || (makesRoom && heldFor(w) !== 'invalid'));

  const sb = await getSupabase();
  let sent = false;
  /** Kinds with no room left, found by a single new row being refused. */
  const full = new Set<Kind>();
  let splits = 0;
  const refuse = (batch: Waiting[], why: Held) => {
    for (const { entry } of batch) refused.set(entry.key, { at: entry.at, until: now + REFUSED_RETRY_MS, why });
  };

  /** Smallest first: once one new row doesn't fit, no later one does either. */
  const bySize = (batch: Waiting[]) => batch
    .map((w) => ({ w, size: JSON.stringify(w.row).length })).sort((a, b) => a.size - b.size).map((x) => x.w);

  /** Sends one batch, halving it when refused until only the rows at fault are left. */
  const send = async (kind: Kind, batch: Waiting[], origin: 'new' | 'known' | 'unsure'): Promise<void> => {
    if (!batch.length || activeUser !== uid) return;
    let why: Refusal | null = null;
    if (full.has(kind) && origin !== 'known') why = 'rows';
    else {
      try { await upsertRows(sb, kind, batch.map((w) => w.row) as never, uid); } catch (e) {
        why = refusalOf(e);
        if (!why || why === 'changes') throw e;
      }
    }
    if (!why) {
      sent = true;
      await store.db.outboxRemove(batch.map((w) => w.entry));
      for (const { entry } of batch) refused.delete(entry.key);
    } else if (why === 'rows' && origin === 'new' && full.has(kind)) {
      refuse(batch, 'new');
    } else if (batch.length === 1 && (why === 'invalid' || origin !== 'unsure')) {
      refuse(batch, why === 'invalid' ? why : origin === 'new' ? 'new' : 'edit');
      if (why === 'rows' && origin === 'new') full.add(kind);
    } else if (splits++ >= MAX_SPLITS) {
      // Left waiting but not held: with this run's refused rows out of the way, the next sync gets further.
    } else if (why === 'rows' && origin === 'unsure') {
      // A full account still takes edits that don't grow it, so new rows are tried apart from edits.
      const known = await knownIds(sb, kind, batch.map((w) => w.row.id));
      await send(kind, batch.filter((w) => known.has(w.row.id)), 'known');
      await send(kind, bySize(batch.filter((w) => !known.has(w.row.id))), 'new');
    } else {
      const half = Math.ceil(batch.length / 2);
      await send(kind, batch.slice(0, half), origin);
      await send(kind, batch.slice(half), origin);
    }
  };

  try {
    // Deletes first, to make room. Then folders before links, so a link never
    // references a folder the server hasn't seen.
    for (const deleted of [true, false]) {
      for (const kind of KINDS) {
        const mine = ready.filter((w) => w.entry.kind === kind && (w.row.deletedAt != null) === deleted
          && (deleted || !folderMissing(w)));
        // Rows refused before go last, so they can't use up the splits that fresh ones need.
        const groups = [
          ['unsure', mine.filter((w) => !heldFor(w))],
          ['unsure', mine.filter((w) => heldFor(w) === 'invalid')],
          ['known', mine.filter((w) => heldFor(w) === 'edit')],
          ['new', bySize(mine.filter((w) => heldFor(w) === 'new'))],
        ] as const;
        for (const [origin, rows] of groups) {
          for (let i = 0; i < rows.length; i += CHUNK) await send(kind, rows.slice(i, i + CHUNK), origin);
        }
      }
    }
  } catch (e) {
    if (isLimitError(e) !== 'changes') throw e;
    if (activeUser === uid) pushPausedUntil = now + REFUSED_RETRY_MS;
    return { sent, refusal: 'changes' };
  }
  const reasons = [...refused.values()].map((r) => r.why);
  return { sent, refusal: reasons.some((r) => r !== 'invalid') ? 'rows' : reasons.length ? 'invalid' : null };
}

/** Pulls what changed on the server. Returns true if anything new was applied. */
async function pull(): Promise<boolean> {
  const uid = activeUser!;
  const sb = await getSupabase();
  // An idle poll is one primary-key read: if the account's marker is what we saw
  // last time, nothing changed. Missing backend or any error here just means a full pull.
  let marker: string | null = null;
  if (!fastUnavailable) {
    try {
      marker = await readChangedAt(sb);
      if (!forcePull && marker && marker === await store.db.getMeta<string | null>(changedKey(uid))) return false;
    } catch (e) {
      if (isMissingBackend(e)) fastUnavailable = true;
      marker = null;
    }
  }
  const pending = new Set((await store.db.outboxAll()).map((e) => e.key));
  let applied = 0;
  const apply = <K extends Kind>(kind: K, rows: RowByKind[K][]) => { applied += applyIncoming(kind, rows, pending); };
  const cursors = {} as Record<Kind, string | null>;
  const since = {} as Record<Kind, string | null>;
  for (const kind of KINDS) {
    cursors[kind] = (await store.db.getMeta<string | null>(cursorKey(uid, kind))) ?? null;
    const cursorMs = msFromIso(cursors[kind]);
    since[kind] = cursorMs != null ? new Date(cursorMs - OVERLAP_MS).toISOString() : null;
  }
  let next: Record<Kind, string | null> | null = null;
  if (!fastUnavailable) {
    try { next = await pullAllSince(sb, since, apply); } catch (e) {
      if (!isMissingBackend(e)) throw e;
      fastUnavailable = true;
    }
  }
  if (!next) {
    next = { ...since };
    for (const kind of KINDS) {
      next[kind] = await pullSince(sb, kind, since[kind], (rows) => apply(kind, rows));
      if (activeUser !== uid) return applied > 0; // signed out mid-sync
    }
  }
  if (activeUser !== uid) return applied > 0;
  for (const kind of KINDS) {
    const newest = next[kind];
    if (newest && newest !== cursors[kind]) await store.db.setMeta(cursorKey(uid, kind), newest);
  }
  // Marker read before the pull, so a write that lands meanwhile triggers another one.
  if (marker) await store.db.setMeta(changedKey(uid), marker);
  forcePull = false;
  return applied > 0;
}

function applyIncoming<K extends Kind>(kind: K, rows: RowByKind[K][], pending: Set<string>): number {
  const map = store.map(kind);
  const accept: RowByKind[K][] = [];
  const requeue: OutboxEntry[] = [];
  for (const r of rows) {
    const cur = map.get(r.id);
    if (!cur || r.updatedAt > cur.updatedAt) accept.push(r);
    // The server holds an older version and nothing is queued: our newer local
    // edit never made it up (e.g. made while signed out) - push it again.
    else if (r.updatedAt < cur.updatedAt && !pending.has(kind + ':' + r.id)) {
      requeue.push({ key: kind + ':' + r.id, kind, id: r.id, at: cur.updatedAt });
    }
  }
  store.applyRemote(kind, accept);
  if (requeue.length) void store.db.putRows(kind, [], requeue).then(() => requestSync(1000));
  return accept.length;
}

let triggersInstalled = false;
/** Sync on regaining focus, on coming back online, after local edits, and gently while open. */
export function installSyncTriggers(): void {
  if (triggersInstalled) return;
  triggersInstalled = true;
  let lastFocusSync = 0;
  const onFocus = () => {
    if (document.visibilityState !== 'visible' || Date.now() - lastFocusSync < 5000) return;
    lastFocusSync = Date.now();
    requestSync(0);
  };
  window.addEventListener('online', () => requestSync(0));
  window.addEventListener('offline', () => { if (activeUser) setSyncState({ status: 'offline' }); });
  window.addEventListener('focus', onFocus);
  document.addEventListener('visibilitychange', onFocus);
  store.subscribe((c) => { if (!c.remote && c.kind !== 'settings') { idleStreak = 0; requestSync(1500); } });
  // Self-pacing poll; while retries are backing off they own the schedule.
  const poll = () => setTimeout(() => {
    if (document.visibilityState === 'visible' && failures === 0) requestSync(0);
    poll();
  }, pollDelay(idleStreak, Math.random, liveChannel.isLive()));
  poll();
}
