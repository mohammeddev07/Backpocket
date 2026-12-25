import { getSupabase } from '../cloud/supabase';
import type { MergeOutcome } from './accountMerge';
import { createLiveChannel } from './liveChannel';
import { AccountMovedError, META_LINKED, type OutboxEntry } from './localStore';
import { INBOX_COLOR, INBOX_NAME } from './migrate';
import { store } from './store';
import {
  CHUNK, isInvalidRow, isLimitError, isMissingBackend, knownIds, msFromIso, pullAllSince, pullSince, readChangedAt, upsertRows,
} from './supabaseStore';
import { pathOf } from './tree';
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
/** Refused uploads per sync before the rest is left for a later one. */
const MAX_SPLITS = 40;
const LEFTOVER_RETRY_MS = 60_000;
const cursorKey = (uid: string, kind: Kind) => `syncCursor:${uid}:${kind}`;
const changedKey = (uid: string) => `syncChangedAt:${uid}`;
/** How far the repair below got and when it may start, or 'done'. */
const repairKey = (uid: string) => `strandedRepair:${uid}`;
type RepairState = { kind: number; after: string; due: number } | 'done';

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
  /** With 'error': the sync worked except for rows the server refused, and why. `message` is then written for people. */
  refused?: Refusal;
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
let repairTimer: ReturnType<typeof setTimeout> | undefined;
/** Set once the server answers that sync_state / pull_changes don't exist (migration not applied). */
let fastUnavailable = false;

/** The account is full, changed too much today, or a value isn't accepted. */
export type Refusal = 'rows' | 'changes' | 'invalid';
const REFUSAL_MESSAGE: Record<Refusal, string> = {
  rows: 'Your account is full. Delete some saves to make room.',
  changes: 'Too many changes today. Syncing will continue tomorrow.',
  invalid: 'Some changes could not be synced. They are safe on this device.',
};
const refusalOf = (e: unknown): Refusal | null => isLimitError(e) ?? (isInvalidRow(e) ? 'invalid' : null);

type RowRefusal = Exclude<Refusal, 'changes'>;
/** Outbox rows the server refused, by key. `at` is the refused version, so any other version is tried at once. */
const refused = new Map<string, { at: number; until: number; why: RowRefusal }>();
/** By outbox key, whether the server has the row at all. Only filled in for rows it matters for. */
const onServer = new Map<string, boolean>();
/** After the daily change limit, nothing is sent until then. */
let pushPausedUntil = 0;
/** Set by Retry: the next push also tries what is being held back. */
let retryHeld = false;

/** The server has every change that isn't in the outbox, and still takes writes today. */
export function serverCurrent(s: SyncState): boolean {
  return s.status === 'synced' || (!!s.refused && s.refused !== 'changes');
}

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
 * that succeeded - if the upload fails, nothing local changes. With `seen`, it
 * throws SavedMeanwhileError instead of replacing anything stored since.
 */
export async function adoptAccount(userId: string, account: AccountData, merge?: MergeOutcome, seen?: Snapshot): Promise<void> {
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
  // In one step, so another tab never sees these rows under the last account.
  await store.replaceAll(snapshot, userId, seen);
  for (const kind of KINDS) await store.db.setMeta(cursorKey(userId, kind), account.cursors[kind]);
  await store.db.setMeta(repairKey(userId), 'done'); // everything here just came from the server
  startSync(userId);
}

/**
 * Forget the account link (sign out and wipe, account deleted). Local rows stay, unless `instead`
 * replaces them: in the same step, so they are never left here as nobody's. Throws only if neither happened.
 */
export async function unlinkAccount(instead?: Snapshot): Promise<void> {
  const uid = await linkedUserId();
  if (instead) await store.replaceAll(instead, null); else await store.setOwner(null);
  try {
    if (uid) {
      for (const kind of KINDS) await store.db.setMeta(cursorKey(uid, kind), null);
      await store.db.setMeta(changedKey(uid), null);
    }
    await store.db.outboxClear();
  } catch { /* leftovers without saves: the next sign-in replaces them */ }
}

export function startSync(userId: string): void {
  activeUser = userId;
  failures = 0;
  idleStreak = 0;
  forcePull = true;
  refused.clear();
  onServer.clear();
  pushPausedUntil = 0;
  retryHeld = false;
  requestSync(0);
  void scheduleRepair(userId).catch(() => {});
  liveChannel.start(userId); // also leaves the previous account's channel
}

export function stopSync(status: 'local' | 'signed-out' | 'pending-link', message?: string): void {
  activeUser = null;
  liveChannel.stop();
  clearTimeout(timer);
  clearTimeout(repairTimer);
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
  const uid = activeUser;
  setSyncState({ status: 'syncing', message: undefined });
  try {
    const { sent, refusal } = await push();
    const changed = await pull();
    if (activeUser !== uid) return;
    idleStreak = sent || changed ? 0 : idleStreak + 1;
    failures = 0;
    // Refused rows are not a failure: `failures` stays 0, so the normal poll keeps pulling.
    if (refusal) setSyncState({ status: 'error', message: REFUSAL_MESSAGE[refusal], refused: refusal });
    else setSyncState({ status: 'synced', lastSyncedAt: Date.now(), message: undefined });
  } catch (e) {
    if (activeUser !== uid) return; // signed out or switched account meanwhile
    if (e instanceof AccountMovedError) { store.onAccountMoved(null); return; }
    failures++;
    const offline = !navigator.onLine || (e instanceof TypeError && /fetch|network/i.test(e.message));
    setSyncState({ status: offline ? 'offline' : 'error', message: offline ? undefined : (e as Error)?.message });
    // Back off: 15s, 30s, 60s … capped at 5 min, with jitter.
    if (activeUser) timer = setTimeout(() => void run(), backoffDelay(failures));
  }
}

/** Long after the start, and spread so an update doesn't make every device ask at once. */
export function repairDelay(rand = Math.random): number { return Math.round(60_000 + rand() * 240_000); }

/** The due time is kept, so sessions shorter than the delay get there too. */
async function scheduleRepair(uid: string): Promise<void> {
  let at = await store.db.getMeta<RepairState | null>(repairKey(uid));
  if (at === 'done') return;
  if (!at) {
    at = { kind: 0, after: '', due: Date.now() + repairDelay() };
    await store.db.setMeta(repairKey(uid), at);
  }
  if (activeUser !== uid) return;
  clearTimeout(repairTimer);
  // At least 10 s, to let the first sync go first; at most the longest delay, in case the clock was set back.
  repairTimer = setTimeout(() => void repairStranded(), Math.min(300_000, Math.max(10_000, at.due - Date.now())));
}

/**
 * Once per device and account: older versions could drop another tab's outbox
 * entry before its row went up. A live row that isn't queued and that the
 * server doesn't know never got there: the server keeps deleted rows, so one
 * deleted elsewhere is still known. (If it ever starts purging those, this
 * must go, or it revives them.) Any failure waits for the next start.
 */
export async function repairStranded(): Promise<void> {
  const PAGE = 100; // one request
  const uid = activeUser;
  if (!uid) return;
  try {
    let at = (await store.db.getMeta<RepairState | null>(repairKey(uid))) ?? { kind: 0, after: '', due: 0 };
    while (at !== 'done') {
      const kind = KINDS[at.kind]!;
      const rows = await store.db.page(kind, at.after, PAGE);
      const live = rows.filter((r) => r.deletedAt == null && !('isSystem' in r && r.isSystem)).map((r) => r.id);
      const known = await knownIds(await getSupabase(), kind, live);
      if (activeUser !== uid) return;
      if (await store.db.requeue(uid, kind, live.filter((id) => !known.has(id)))) requestSync(1000);
      if (rows.length === PAGE) at = { ...at, after: rows[PAGE - 1]!.id };
      else at = at.kind + 1 < KINDS.length ? { ...at, kind: at.kind + 1, after: '' } : 'done';
      await store.db.setMeta(repairKey(uid), at);
    }
  } catch { /* the next start goes on from the last page */ }
}

interface Waiting { entry: OutboxEntry; row: RowByKind[Kind] }

/**
 * Sends the outbox. Rows the server refuses stay in it, and `refusal` says why.
 * Each kind goes up in whole batches; only the rows of a refused batch are
 * looked at more closely (see `sendAll`), and refused rows then wait a while.
 */
async function push(): Promise<{ sent: boolean; refusal: Refusal | null }> {
  const uid = activeUser!;
  const retry = retryHeld;
  retryHeld = false;
  if (retry) pushPausedUntil = 0;
  const { queued: stored, meta: linked } = await store.db.outboxRows(META_LINKED);
  // Another tab may have switched the account before this one heard of it.
  if (activeUser !== uid || linked !== uid) throw new AccountMovedError();
  const entries = stored.map((s) => s.entry);
  const keys = new Set(entries.map((e) => e.key));
  for (const key of refused.keys()) if (!keys.has(key)) refused.delete(key);
  if (!entries.length) return { sent: false, refusal: null };
  const now = Date.now();
  if (now < pushPausedUntil) return { sent: false, refusal: 'changes' };

  const deletes: Waiting[] = [];
  const live: Waiting[] = [];
  const orphans: OutboxEntry[] = [];
  for (const { entry, row: theirs } of stored) {
    if (theirs) store.adopt(entry.kind, theirs);
    const row = store.map(entry.kind).get(entry.id);
    if (row) (row.deletedAt == null ? live : deletes).push({ entry, row }); else orphans.push(entry);
  }
  if (orphans.length) await store.db.outboxRemove(orphans);

  const isDue = ({ entry, row }: Waiting) => {
    const r = refused.get(entry.key);
    return retry || !r || r.at !== row.updatedAt || now >= r.until;
  };
  const makesRoom = deletes.some(isDue);
  const isReady = (w: Waiting) => isDue(w) || (makesRoom && refused.get(w.entry.key)?.why === 'rows');

  const sb = await getSupabase();
  const accepted = new Set<string>();
  /** Kinds with no room for even the smallest new row. */
  const full = new Set<Kind>();
  let splits = 0;

  const sameAccount = () => { if (activeUser !== uid) throw new AccountMovedError(); };
  const hold = (rows: Waiting[], why: RowRefusal, ms: number) => {
    for (const { entry, row } of rows) refused.set(entry.key, { at: row.updatedAt, until: now + ms, why });
  };
  const settle = async (rows: Waiting[]) => {
    await store.db.outboxRemove(rows.map((w) => w.entry));
    for (const { entry } of rows) refused.delete(entry.key);
  };

  /** One request. Returns why it was refused, or null once the rows are in. */
  const upload = async (kind: Kind, rows: Waiting[]): Promise<RowRefusal | null> => {
    sameAccount();
    try { await upsertRows(sb, kind, rows.map((w) => w.row) as never, uid); } catch (e) {
      sameAccount();
      const why = refusalOf(e);
      if (!why || why === 'changes') {
        for (const { entry } of rows) onServer.delete(entry.key); // a lost reply may still have been saved
        throw e;
      }
      return why;
    }
    sameAccount();
    for (const { entry } of rows) { accepted.add(entry.key); onServer.set(entry.key, true); }
    await settle(rows);
    return null;
  };

  const learnOnServer = async (kind: Kind, rows: Waiting[]) => {
    const ask = rows.filter((w) => !onServer.has(w.entry.key));
    const known = await knownIds(sb, kind, ask.map((w) => w.row.id));
    sameAccount();
    for (const { entry, row } of ask) onServer.set(entry.key, known.has(row.id));
  };

  /** Halves refused rows until only those at fault are held. */
  const isolate = async (kind: Kind, rows: Waiting[], areNew: boolean, why: RowRefusal): Promise<void> => {
    if (areNew && full.has(kind)) return hold(rows, 'rows', REFUSED_RETRY_MS);
    if (splits >= MAX_SPLITS) return hold(rows, why, LEFTOVER_RETRY_MS);
    const again = await upload(kind, rows);
    if (!again) return;
    splits++;
    if (rows.length === 1) {
      hold(rows, again, REFUSED_RETRY_MS);
      if (areNew && again === 'rows') full.add(kind);
      return;
    }
    const half = Math.ceil(rows.length / 2);
    await isolate(kind, rows.slice(0, half), areNew, again);
    await isolate(kind, rows.slice(half), areNew, again);
  };

  const sendAll = async (kind: Kind, rows: Waiting[]) => {
    const stuck: Waiting[] = [];
    let why: RowRefusal = 'rows';
    for (const batch of chunks(rows.filter((w) => !refused.has(w.entry.key)))) {
      const refusal = await upload(kind, batch);
      if (refusal) { stuck.push(...batch); why = refusal; }
    }
    stuck.push(...rows.filter((w) => refused.has(w.entry.key)));
    if (!stuck.length) return;

    // A full account still takes edits that don't grow it, so those go apart from new rows.
    // For deletes the answer must be fresh: one the server lacks is dropped below.
    for (const { entry, row } of stuck) if (row.deletedAt != null) onServer.delete(entry.key);
    await learnOnServer(kind, stuck);
    const edits = stuck.filter((w) => onServer.get(w.entry.key));
    const added = stuck.filter((w) => !onServer.get(w.entry.key));
    for (const batch of chunks(edits)) await isolate(kind, batch, false, why);
    // The server never had these, so there is nothing to delete there.
    await settle(added.filter((w) => w.row.deletedAt != null));
    const fresh = added.filter((w) => w.row.deletedAt == null);
    // Smallest first: once one doesn't fit, none of the rest will.
    for (const batch of chunks(kind === 'folders' ? fresh : smallestFirst(fresh))) await isolate(kind, batch, true, why);
  };

  /** Live folders the server doesn't have yet. What sits in one waits, or it would point nowhere. */
  const missing = new Set<string>();
  const inMissing = ({ row }: Waiting) => missing.has(('folderId' in row ? row.folderId : 'parentId' in row ? row.parentId : null) ?? '');
  const ofKind = (rows: Waiting[], kind: Kind) => rows.filter((w) => w.entry.kind === kind);

  try {
    // Deletes first, to make room.
    for (const kind of KINDS) await sendAll(kind, ofKind(deletes, kind).filter(isReady));

    // Then folders, one level at a time so parents are there first.
    const levels = new Map<number, Waiting[]>();
    const allFolders = [...store.folders.values()];
    for (const w of ofKind(live, 'folders')) {
      const depth = pathOf(allFolders, w.row.id).length;
      levels.set(depth, [...(levels.get(depth) ?? []), w]);
    }
    for (const [, level] of [...levels].sort((a, b) => a[0] - b[0])) {
      await sendAll('folders', level.filter((w) => isReady(w) && !inMissing(w)));
      const left = level.filter((w) => !accepted.has(w.entry.key));
      await learnOnServer('folders', left);
      for (const w of left) if (!onServer.get(w.entry.key)) missing.add(w.row.id);
    }

    for (const kind of ['links', 'plans'] as const) await sendAll(kind, ofKind(live, kind).filter((w) => isReady(w) && !inMissing(w)));
  } catch (e) {
    if (isLimitError(e) !== 'changes') throw e;
    pushPausedUntil = now + REFUSED_RETRY_MS;
    return { sent: accepted.size > 0, refusal: 'changes' };
  }
  const reasons = [...refused.values()].map((r) => r.why);
  return { sent: accepted.size > 0, refusal: reasons.includes('rows') ? 'rows' : reasons.length ? 'invalid' : null };
}

function chunks<T>(rows: T[]): T[][] {
  return Array.from({ length: Math.ceil(rows.length / CHUNK) }, (_, i) => rows.slice(i * CHUNK, (i + 1) * CHUNK));
}

function smallestFirst(rows: Waiting[]): Waiting[] {
  return rows.map((w) => ({ w, size: JSON.stringify(w.row).length })).sort((a, b) => a.size - b.size).map((x) => x.w);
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
  const apply = <K extends Kind>(kind: K, rows: RowByKind[K][]) => {
    if (activeUser === uid) applied += applyIncoming(kind, rows, pending); // or these belong to the account just left
  };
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
  const requeue: string[] = [];
  for (const r of rows) {
    const cur = map.get(r.id);
    onServer.delete(kind + ':' + r.id); // seen there now, whatever we knew before
    if (!cur) accept.push(r);
    // Deleted rows arrive without their text; keep ours in case Undo is still on screen.
    else if (r.updatedAt > cur.updatedAt) accept.push(r.deletedAt == null ? r : { ...cur, deletedAt: r.deletedAt, updatedAt: r.updatedAt });
    // The server holds an older version and nothing is queued: our newer local
    // edit never made it up (e.g. made while signed out) - push it again.
    else if (r.updatedAt < cur.updatedAt && !pending.has(kind + ':' + r.id)) {
      requeue.push(r.id);
    }
  }
  store.applyRemote(kind, accept);
  if (requeue.length) void store.db.requeue(store.owner, kind, requeue).then(() => requestSync(1000), () => {});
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
