import { inboxId } from '../actions';
import { currentUser } from '../cloud/auth';
import { store } from '../data/store';
import { serverCurrent, syncNow, syncState } from '../data/sync';
import type { Link } from '../data/types';
import { openByokModal } from '../ui/aiUi';
import { showToast } from '../ui/toast';
import { aiReady, aiSettled, ownKeyReady } from './access';
import { AI_LIMIT_SHOWN_PREFIX } from './byok';
import { AiError, ownKeyCall, serverCall, type AiLimit, type RunResult } from './client';
import { checkNewForDuplicates } from './related';
import { announceMoved, applyResult, folderContext } from './sortResult';

// Sorting happens on the server, which has a job for every new save and works
// through them even when the app is closed. This asks it to start right away,
// announces results as they arrive through sync, and handles the daily limit:
// the person's own Gemini key steps in if there is one, otherwise a message
// says when sorting continues.

/** The most links one request may name. */
const IDS_PER_CALL = 5;
const MAX_OWN_KEY = 20;
/** The own key allows a burst, then one call every few seconds. Longer waits aren't worth it. */
const MAX_WAIT_S = 15;
const SYNC_AFTER_TIMEOUT_MS = 10_000;
/** Older results are not news. */
const FRESH_MS = 2 * 60_000;

/** Saves made since the app was opened: the own key sorts these after a limit. */
const newSaves = new Set<string>();
/** What the server has a sort job for: nothing decided yet, and no folder or no title. */
const needsSort = (l: Link) => !l.aiMeta && (!l.title || l.folderId === inboxId());

// ---- Asking the server ----
let last: Promise<unknown> = Promise.resolve();
let next: { tapped: Set<string>; result: Promise<RunResult | null> } | null = null;

/**
 * Asks the server to sort now, once this device's changes have synced. One
 * request runs at a time, and those made meanwhile share the next one. Without
 * ids it works on whatever is waiting. Ids are only for links the person tapped
 * to sort: each costs one of their daily calls. null: it couldn't be asked.
 */
export function requestSort(ids: string[] = []): Promise<RunResult | null> {
  if (!aiReady()) return Promise.resolve(null);
  if (!next) {
    const tapped = new Set<string>();
    next = { tapped, result: last.then(() => { next = null; return run(tapped); }).catch(() => null) };
    last = next.result;
  }
  for (const id of ids) next.tapped.add(id);
  return next.result;
}

/** A new save: the server already has a job for it. */
export async function sortNewSave(id: string): Promise<void> {
  await aiSettled(); // a shared link can be saved before the account is known
  if (!aiReady()) return;
  newSaves.add(id);
  await requestSort();
}

async function run(tapped: Set<string>): Promise<RunResult | null> {
  const uid = currentUser()?.id;
  const allowed = () => aiReady() && currentUser()?.id === uid;
  if (!allowed()) return null;
  await syncNow();
  if (!allowed() || !serverCurrent(syncState())) return null;

  const wanted = (id: string) => { const l = store.link(id); return !!l && (tapped.has(id) || needsSort(l)); };
  const unsent = new Set((await store.db.outboxAll()).filter((e) => e.kind === 'links').map((e) => e.id));
  // Newest first, so one save Gemini can't handle doesn't hold up later ones.
  const all = [...new Set([...tapped, ...[...newSaves].reverse()])].filter(wanted);
  const synced = all.filter((id) => !unsent.has(id));
  if (all.length && !synced.length) return null;

  const ids = synced.filter((id) => tapped.has(id));
  const out: RunResult = { done: [], waiting: 0, limit: null };
  let answered = false;
  for (let i = 0; (i === 0 || i < ids.length) && !out.limit; i += IDS_PER_CALL) {
    const batch = ids.slice(i, i + IDS_PER_CALL);
    try {
      const r = await serverCall('sort', batch.length ? { ids: batch } : {});
      out.done.push(...r.done);
      out.waiting = r.waiting;
      out.limit = r.limit;
      answered = true;
    } catch (e) {
      // The server goes on after we stop waiting, so these still wait. Fetch the results soon.
      if (e instanceof AiError && e.code === 'timeout') {
        answered = true;
        out.waiting = batch.length;
        setTimeout(() => { if (allowed()) void syncNow(); }, SYNC_AFTER_TIMEOUT_MS);
      }
      break;
    }
  }
  if (!answered || !allowed()) return null;

  if (out.done.length) await syncNow(); // brings the results, which announces them
  // `done` leaves out saves that needed no sorting, but those can be duplicates too.
  void checkNewForDuplicates([...new Set([...out.done, ...newSaves])]);
  if (out.limit) {
    const waits = synced.filter((id) => !out.done.includes(id) && wanted(id));
    const now = tapped.size ? waits.filter((id) => tapped.has(id)) : waits;
    await atLimit(out, out.limit, now, !tapped.size);
    // New saves get their turn after what was tapped.
    if (!out.limit && now.length < waits.length) void requestSort();
  }
  return out;
}

/** What to say when requestSort gave null. */
export function sortFailedMessage(): string {
  return navigator.onLine ? 'Couldn\'t sort right now. Try again in a moment.' : 'You\'re offline. Try again when you\'re connected.';
}

// ---- The daily limit ----
async function atLimit(out: RunResult, limit: AiLimit, ids: string[], saving: boolean): Promise<void> {
  const left = ids.map((id) => store.link(id)).filter((l): l is Link => !!l).slice(0, MAX_OWN_KEY);
  if (!left.length) { out.limit = null; return; } // whatever still waits isn't what the person just did
  if (aiReady() && ownKeyReady()) {
    const tapWaits = () => saving && !!next?.tapped.size;
    const { handled, error } = await sortWithOwnKey(left, tapWaits);
    out.done.push(...left.slice(0, handled).map((l) => l.id));
    if (aiReady() && showKeyRejected(error)) return;
    if (handled === left.length || tapWaits()) { out.limit = null; return; }
  }
  if (aiReady()) showLimit({ ...limit, saving });
}

/**
 * Sorts with the person's own Gemini key, one link at a time, and stops at the
 * first failure or once `stop` says so. Only for after the server reported a
 * limit. `handled`: how many links it got through, from the start of the list.
 */
export async function sortWithOwnKey(links: Link[], stop = () => false): Promise<{ handled: number; error?: unknown }> {
  const uid = currentUser()?.id;
  const moved: string[] = [];
  let handled = 0;
  let error: unknown;
  try {
    for (const { id } of links.slice(0, MAX_OWN_KEY)) {
      if (stop()) break;
      const before = store.link(id)?.aiMeta;
      const answer = await classify(id);
      if (!aiReady() || currentUser()?.id !== uid) break;
      // Another result, or an Undo, arrived meanwhile: leave the link alone.
      if (answer && store.link(id)?.aiMeta === before && applyResult(id, answer.result, answer.model) === 'moved') moved.push(id);
      handled++;
    }
  } catch (e) { error = e; }
  await announceMoved(moved);
  return { handled, error };
}

async function classify(id: string) {
  const send = async () => {
    const link = store.link(id);
    return link && ownKeyCall('classify', { input: {
      url: link.url, platform: link.platform,
      title: link.titleSource === 'user' ? link.title : null,
      oembedTitle: link.titleSource === 'oembed' ? link.title : null,
      caption: link.sharedText, note: link.note,
      folders: folderContext(),
    } });
  };
  try {
    return await send();
  } catch (e) {
    if (!(e instanceof AiError) || e.code !== 'rate_limited' || !e.retryAfter || e.retryAfter > MAX_WAIT_S) throw e;
    const seconds = e.retryAfter;
    await new Promise((r) => setTimeout(r, seconds * 1000));
    return send();
  }
}

/** A key that stopped working needs the person; the limit can wait. False: that wasn't the problem. */
export function showKeyRejected(e: unknown): boolean {
  if (!(e instanceof AiError) || e.code !== 'bad_key') return false;
  showToast('Your Gemini key was rejected.', false, [{ label: 'Fix key', onClick: () => openByokModal() }], 8000);
  return true;
}

interface LimitNotice extends AiLimit { saving: boolean }

export function limitMessage(o: LimitNotice): string {
  // Some browsers put a narrow no-break space before AM and PM.
  const time = new Date(o.resetAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(/\s/g, ' ');
  return (o.scope === 'you' ? 'You\'ve reached today\'s AI limit. ' : 'Backpocket\'s AI is busy today. ')
    + (o.saving ? 'New saves will be sorted after it resets at ' : 'It resets at ') + time + '.';
}

/** For saves once per UTC day, for something the person tapped every time. */
export function showLimit(o: LimitNotice): void {
  if (o.saving) {
    const key = AI_LIMIT_SHOWN_PREFIX + currentUser()?.id;
    // The reset time names the day, so a wrong device clock doesn't matter.
    const day = o.resetAt.slice(0, 10);
    try {
      if (localStorage.getItem(key) === day) return;
      localStorage.setItem(key, day);
    } catch { /* storage blocked: show it */ }
  }
  showToast(limitMessage(o), false, undefined, 5000);
}

// ---- Results that arrive through sync ----
const announced = new Set<string>();

export function initServerSort(): void {
  store.subscribe((c) => {
    if (!c.remote || c.kind !== 'links') return;
    void announceMoved(c.ids.filter((id) => {
      const meta = store.link(id)?.aiMeta;
      if (meta?.source !== 'server' || meta.outcome !== 'moved' || Math.abs(Date.now() - meta.at) > FRESH_MS) return false;
      const key = id + ':' + meta.at;
      if (announced.has(key)) return false;
      announced.add(key);
      return true;
    }));
  });
}
