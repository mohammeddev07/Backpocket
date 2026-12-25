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
/** Tapped links, each with its result at that moment: a new one since then is the answer to the tap. */
type Tapped = Map<string, Link['aiMeta'] | undefined>;
type Answer = RunResult | null;
/** In an object, so that the next request waits for the server only, and not for the own key. */
interface Slot { answer: Answer | Promise<Answer> }

let last: Promise<unknown> = Promise.resolve();
let next: { tapped: Tapped; result: Promise<Answer> } | null = null;

/** Sorted, undone or deleted since `meta` was read. A pull can bring an equal copy, so not by identity. */
function changed(id: string, meta: Link['aiMeta'] | undefined): boolean {
  const l = store.link(id);
  return !l || l.aiMeta?.at !== meta?.at || l.aiMeta?.outcome !== meta?.outcome;
}

/**
 * Asks the server to sort now, once this device's changes have synced. One
 * request runs at a time, and those made meanwhile share the next one. While the
 * own key works through a backlog, they join that instead. Without
 * ids it works on whatever is waiting. Ids are only for links the person tapped
 * to sort: each costs one of their daily calls. null: it couldn't be asked.
 */
export function requestSort(ids: string[] = []): Promise<Answer> {
  if (!aiReady()) return Promise.resolve(null);
  if (!next) {
    const tapped: Tapped = new Map();
    const slot = last.then(() => { next = null; return run(tapped); }).catch((): Slot => ({ answer: null }));
    last = slot;
    next = { tapped, result: slot.then((s) => s.answer) };
  }
  for (const id of ids) next.tapped.set(id, store.link(id)?.aiMeta);
  return next.result;
}

/** A new save: the server already has a job for it. */
export async function sortNewSave(id: string): Promise<void> {
  await aiSettled(); // a shared link can be saved before the account is known
  if (!aiReady()) return;
  newSaves.add(id);
  await requestSort();
}

async function run(tapped: Tapped): Promise<Slot> {
  const uid = currentUser()?.id;
  const allowed = () => aiReady() && currentUser()?.id === uid;
  if (!allowed()) return { answer: null };
  const out: RunResult = { done: [], waiting: 0, limit: null };
  const active = backlog;
  if (active && active.uid === uid) {
    if (Date.now() < active.endsAt) return { answer: join(active, tapped, [...newSaves].reverse()) };
    // The server sorts again. First let the link the own key is busy with finish.
    await active.finished;
  }
  await syncNow();
  if (!allowed()) return { answer: null };
  // Sorted since the tap, by a request that was open already, or undone after that: don't sort it twice.
  for (const [id, meta] of tapped) if (changed(id, meta)) { out.done.push(id); tapped.delete(id); }
  if (out.done.length && !tapped.size) {
    // A new save may share this run.
    if ([...newSaves].some((id) => { const l = store.link(id); return l && needsSort(l); })) void requestSort();
    return { answer: out };
  }
  if (!serverCurrent(syncState())) return { answer: null };

  const wanted = (id: string) => { const l = store.link(id); return !!l && (tapped.has(id) || needsSort(l)); };
  const unsent = new Set((await store.db.outboxAll()).filter((e) => e.kind === 'links').map((e) => e.id));
  // Newest first, so one save Gemini can't handle doesn't hold up later ones.
  const all = [...new Set([...tapped.keys(), ...[...newSaves].reverse()])].filter(wanted);
  const synced = all.filter((id) => !unsent.has(id));
  if (all.length && !synced.length) return { answer: null };

  const ids = synced.filter((id) => tapped.has(id));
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
  if (!answered || !allowed()) return { answer: null };

  if (out.done.length) await syncNow(); // brings the results, which announces them
  // `done` leaves out saves that needed no sorting, but those can be duplicates too.
  void checkNewForDuplicates([...new Set([...out.done, ...newSaves])]);
  const { limit } = out;
  if (!limit) return { answer: out };

  const waits = synced.filter((id) => !out.done.includes(id) && wanted(id));
  const mine: Tapped = new Map([...tapped].filter(([id]) => waits.includes(id)));
  if (!mine.size) out.limit = null; // whatever still waits isn't what the person tapped
  if (!waits.length || !allowed()) return { answer: out };
  if (!ownKeyReady()) {
    showLimit({ ...limit, saving: !mine.size });
    return { answer: out };
  }
  const answer = sortWithOwnKey({ uid, limit }, mine, waits);
  return { answer: mine.size ? answer.then((r) => r && { ...r, done: [...out.done, ...r.done], waiting: out.waiting }) : out };
}

/** What to say when requestSort gave null. */
export function sortFailedMessage(): string {
  return navigator.onLine ? 'Couldn\'t sort right now. Try again in a moment.' : 'You\'re offline. Try again when you\'re connected.';
}

// ---- The daily limit: the person's own Gemini key ----
interface Tap { tapped: Tapped; left: Set<string>; resolve: (r: Answer | Promise<Answer>) => void }
/** What the own key is working through, one link at a time. Taps join it at the front, new saves at the end. */
interface Backlog {
  uid: string | undefined;
  limit: AiLimit;
  jobs: Array<{ id: string; meta: Link['aiMeta'] | undefined }>;
  current?: string;
  /** How many more saves it takes. */
  room: number;
  taps: Tap[];
  /** When the server sorts again. Never, if the device's clock was past that from the start: it must be wrong. */
  endsAt: number;
  finished: Promise<void>;
}
let backlog: Backlog | null = null;

/** Only for after the server reported a limit. Answers once the tapped links are done; the saves go on after that. */
function sortWithOwnKey(from: Pick<Backlog, 'uid' | 'limit'>, tapped: Tapped, saves: string[]): Promise<Answer> {
  const resetAt = Date.parse(from.limit.resetAt);
  const endsAt = Date.now() < resetAt ? resetAt : Infinity;
  const b: Backlog = { ...from, jobs: [], room: MAX_OWN_KEY, taps: [], endsAt, finished: Promise.resolve() };
  const answer = join(b, tapped, saves);
  backlog = b;
  b.finished = work(b, b.taps[0]);
  return answer;
}

function join(b: Backlog, tapped: Tapped, saves: string[]): Promise<Answer> {
  // Also the link that is being sorted right now: its result removes it again.
  b.jobs = [...[...tapped].map(([id, meta]) => ({ id, meta })), ...b.jobs.filter((j) => !tapped.has(j.id))];
  const known = new Set([b.current, ...b.jobs.map((j) => j.id)]);
  for (const id of saves) {
    const l = store.link(id);
    if (!b.room || !l || !needsSort(l) || known.has(id)) continue;
    b.jobs.push({ id, meta: l.aiMeta });
    b.room--;
  }
  if (!tapped.size) return Promise.resolve({ done: [], waiting: 0, limit: null });
  return new Promise((resolve) => { b.taps.push({ tapped, left: new Set(tapped.keys()), resolve }); });
}

/** Runs until the list is empty, the limit resets or the first failure. `first`: the tap that already asked the server. */
async function work(b: Backlog, first: Tap | undefined): Promise<void> {
  const allowed = () => aiReady() && currentUser()?.id === b.uid;
  const moved = new Set<string>();
  const announce = (ids: Iterable<string>) => announceMoved([...ids].filter((id) => moved.delete(id)));
  const done = (t: Tap) => [...t.tapped.keys()].filter((id) => !t.left.has(id));
  /** Answers every tap whose links are all done. */
  const settle = async (sorted?: string) => {
    for (const t of [...b.taps]) {
      for (const id of t.left) if (id === sorted || changed(id, t.tapped.get(id))) t.left.delete(id);
      if (t.left.size) continue;
      b.taps = b.taps.filter((x) => x !== t);
      await announce(t.tapped.keys());
      t.resolve({ done: done(t), waiting: 0, limit: null });
    }
  };

  let error: unknown;
  try {
    let sorted: string | undefined;
    while (allowed()) {
      await settle(sorted);
      sorted = undefined;
      const job = Date.now() < b.endsAt ? b.jobs.shift() : undefined;
      if (!job) break;
      if (changed(job.id, job.meta)) continue;
      b.current = job.id;
      const answer = await classify(job.id);
      b.current = undefined;
      // Another result, or an Undo, arrived meanwhile: leave the link alone.
      if (!allowed() || !answer || changed(job.id, job.meta)) continue;
      if (applyResult(job.id, answer.result, answer.model) === 'moved') moved.add(job.id);
      b.jobs = b.jobs.filter((j) => j.id !== job.id);
      sorted = job.id;
    }
  } catch (e) { error = e; }
  if (backlog === b) backlog = null;

  await announce([...moved]);
  if (!allowed()) { for (const t of b.taps) t.resolve(null); return; }
  const rejected = showKeyRejected(error);
  // Its own tap has asked the server already, so a failure ends here for it.
  if (error && b.taps.every((t) => t === first)) {
    for (const t of b.taps) t.resolve({ done: done(t), waiting: 0, limit: b.limit });
    if (!rejected) showLimit({ ...b.limit, saving: !b.taps.length });
    return;
  }
  // Taps that joined haven't. They ask together, so each gets the server's answer or a message.
  for (const t of b.taps) t.resolve(requestSort([...t.left]).then((r) => r && { ...r, done: [...done(t), ...r.done] }));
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
