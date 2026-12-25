// Works through waiting AI jobs: embeds links, then files new Inbox saves by a vote
// of similar links or, when that is unclear, by asking the model. Every job it claims
// is finished, put off or released before it returns.

import { linkEmbedText, NUMBERED_SYSTEM, numberedPrompt, parseClassify } from '../_shared/classify.ts';
import { AI_CONFIG, SHARED_AI } from '../_shared/config.ts';
import { textHash } from '../_shared/prompts.ts';
import type { ClassifyOutput, FolderContext } from '../_shared/schemas.ts';
import { neighbourVote } from '../_shared/vote.ts';
import { estimateChars, estimateNeurons, UpstreamError, type Upstream, type UpstreamCode } from './cloudflare.ts';
import { rpc, type Db, type LinkRow } from './db.ts';
import { charge, metered, nextUtcMidnight, type Charge, type Grant } from './meter.ts';

export interface RunResult {
  /** Links that got a sorting result. */
  done: string[];
  /** Links this run looked at that still wait to be sorted. */
  waiting: number;
  /** Set when a daily limit is what they wait for. */
  limit: { scope: 'you' | 'service'; resetAt: string } | null;
}

interface Job {
  id: number;
  kind: 'sort' | 'embed';
  user_id: string;
  link_id: string;
  forced: boolean;
  created_at: string;
  attempts: number;
  last_error: string | null;
}

interface Run {
  db: Db;
  ai: Upstream;
  now: () => number;
  rand: () => number;
  worker: string;
  endsAt: number;
  /** Claimed, and not yet finished, put off or released. */
  held: Map<number, Job>;
  done: Set<string>;
  waiting: Set<string>;
  limit: RunResult['limit'];
  /** People who can't use the model for now. */
  modelLimits: Map<string, { until: string; scope?: 'you' }>;
  /** No more calls are possible, for anyone. */
  stopped: boolean;
}

const BATCH = 50;
/** Keeps a run within the 2 seconds of CPU a free function gets. */
const MAX_BATCHES = 20;
/** The app sorts its own new saves right away; the schedule takes what is left. */
const MIN_AGE = '30 seconds';
/** With less time than this left, nothing new starts. */
const MIN_LEFT_MS = 10_000;
/** Kept free after a call, to write down its result. */
const SPARE_MS = 2_000;
const LIVE_FOR_MS = 10 * 60_000;
/** claim_ai_jobs in 20261225000002_ai_jobs.sql has the same waits; a test compares them. */
export const RETRY_MS = [30_000, 120_000, 600_000, 3_600_000, 21_600_000];
/** The database marks a job failed at this many tries. */
const MAX_TRIES = RETRY_MS.length + 1;

export async function runJobs(
  deps: { db: Db; ai: Upstream; now?: () => number; rand?: () => number },
  o: { user?: string; maxMs: number },
): Promise<RunResult> {
  const now = deps.now ?? Date.now;
  const run: Run = {
    db: deps.db, ai: deps.ai, now, rand: deps.rand ?? Math.random,
    worker: crypto.randomUUID(), endsAt: now() + o.maxMs,
    held: new Map(), done: new Set(), waiting: new Set(), limit: null, modelLimits: new Map(), stopped: false,
  };
  for (let i = 0; i < MAX_BATCHES && canStart(run); i++) {
    const jobs = await rpc<Job[]>(run.db, 'claim_ai_jobs', {
      p_worker: run.worker, p_limit: BATCH, p_user: o.user ?? null, p_min_age: o.user ? '0' : MIN_AGE,
    });
    if (!jobs.length) break;
    await runBatch(run, jobs);
    // Someone is waiting for the answer, so leave the rest of their library to the schedule.
    if (o.user && !jobs.some((j) => j.kind === 'sort')) break;
  }
  return { done: [...run.done], waiting: run.waiting.size, limit: run.limit };
}

const timeLeft = (run: Run) => run.endsAt - run.now();
const canStart = (run: Run) => !run.stopped && timeLeft(run) >= MIN_LEFT_MS;
const timeout = (run: Run, ms: number) => Math.min(ms, timeLeft(run) - SPARE_MS);

async function runBatch(run: Run, jobs: Job[]): Promise<void> {
  for (const job of jobs) run.held.set(job.id, job);
  try {
    const links = new Map((await run.db.links([...new Set(jobs.map((j) => j.link_id))])).map((l) => [l.id, l]));
    await finish(run, jobs.filter((j) => !links.has(j.link_id)));
    await embedLinks(run, jobs.filter((j) => links.has(j.link_id)), links);
    for (const job of jobs) {
      if (!canStart(run)) break;
      if (job.kind !== 'sort' || !run.held.has(job.id)) continue;
      try {
        await sortLink(run, job, links.get(job.link_id)!);
      } catch (e) {
        // One bad link must not hold up the others. Only the code: messages can quote a link.
        const code = (e as { code?: string } | null)?.code;
        await retryLater(run, [job], code ? 'sort_failed ' + code : 'sort_failed');
      }
    }
    await putOff(run, [...run.held.values()], isoNow(run));
  } catch (e) {
    // If the database is what failed, this fails too and the leases run out instead.
    await retryLater(run, [...run.held.values()], 'run_failed').catch(() => {});
    throw e;
  }
}

// ---------------------------------------------------------------- embedding

interface Item { link: LinkRow; jobs: Job[]; text: string; hash: string; neurons: number }
interface Group { user: string; pool: Charge['pool']; retry: boolean; items: Item[] }

const embedText = (l: LinkRow) =>
  linkEmbedText({ title: l.title, note: l.note, caption: l.shared_text, tags: l.tags, url: l.url });
const isEmbedded = (l: LinkRow) =>
  l.embedded?.model === SHARED_AI.embedModel && l.embedded.hash === textHash(embedText(l));

/** One call for every link without a current embedding, whoever they belong to. */
async function embedLinks(run: Run, jobs: Job[], links: Map<string, LinkRow>): Promise<void> {
  const groups = embedGroups(run, jobs, links);
  const grants = await Promise.allSettled(groups.map((g) => charge(run.db, {
    user: g.user, kind: 'embed', units: g.items.length, neurons: g.items.reduce((sum, i) => sum + i.neurons, 0), pool: g.pool, retry: g.retry,
  })));

  const send: Item[] = [];
  const charges: Charge[] = [];
  const refused: Array<{ group: Group; grant: Grant; items: Item[] }> = [];
  const broken: Item[] = [];
  for (const [i, group] of groups.entries()) {
    const result = grants[i];
    if (result.status === 'rejected') {
      broken.push(...group.items);
      continue;
    }
    const grant = result.value;
    if (grant.charge) charges.push(grant.charge);
    send.push(...group.items.slice(0, grant.granted));
    if (grant.granted < group.items.length) refused.push({ group, grant, items: group.items.slice(grant.granted) });
  }
  // What was granted goes first: the breaker is waiting to hear about it.
  if (send.length) await sendEmbeds(run, send, charges);
  if (broken.length) await retryLater(run, broken.flatMap((i) => i.jobs), 'charge_failed');
  await finish(run, jobs.filter((j) => j.kind === 'embed' && run.held.has(j.id) && isEmbedded(links.get(j.link_id)!)));
  for (const r of refused) await embedsRefused(run, r.group.user, r.grant, r.items);
  if (!send.length && refused.some((r) => r.grant.reason === 'paused')) run.stopped = true;
}

/** Links to embed, apart by who pays, from which budget, and whether they paid before. */
function embedGroups(run: Run, jobs: Job[], links: Map<string, LinkRow>): Group[] {
  const items = new Map<string, Item>();
  const groups = new Map<string, Group>();
  for (const job of jobs) {
    const link = links.get(job.link_id)!;
    const known = items.get(link.id);
    if (known) known.jobs.push(job);
    if (known || isEmbedded(link)) continue;
    const text = embedText(link);
    const item = { link, jobs: [job], text, hash: textHash(text), neurons: estimateNeurons(SHARED_AI.embedModel, estimateChars(text), 0) };
    items.set(link.id, item);
    const [pool, retry] = [poolOf(run, job), paidBefore(job, 'embed')];
    const key = [link.user_id, pool, retry].join();
    const group = groups.get(key) ?? { user: link.user_id, pool, retry, items: [] };
    group.items.push(item);
    groups.set(key, group);
  }
  return [...groups.values()];
}

async function sendEmbeds(run: Run, items: Item[], charges: Charge[]): Promise<void> {
  let vectors: number[][];
  try {
    ({ vectors } = await metered(run.db, charges, () =>
      run.ai.embed(items.map((i) => i.text), timeout(run, SHARED_AI.timeoutsMs.embed))));
  } catch (e) {
    if (!(e instanceof UpstreamError)) throw e;
    return callFailed(run, items.flatMap((i) => i.jobs), 'embed', e.code);
  }
  const stored = await Promise.all(items.map((item, i) => rpc<boolean>(run.db, 'store_embedding', {
    p_worker: run.worker, p_user: item.link.user_id, p_link: item.link.id, p_seen: item.link.updated_at,
    p_embedding: JSON.stringify(vectors[i]), p_hash: item.hash, p_model: SHARED_AI.embedModel,
  })));
  for (const [i, item] of items.entries()) if (stored[i]) item.link.embedded = { hash: item.hash, model: SHARED_AI.embedModel };
  // Changed while it was being embedded: look at it afresh.
  await putOff(run, items.filter((_, i) => !stored[i]).flatMap((i) => i.jobs), isoNow(run));
}

async function embedsRefused(run: Run, user: string, grant: Grant, items: Item[]): Promise<void> {
  const jobs = items.flatMap((i) => i.jobs);
  if (grant.reason === 'user_daily') {
    // Sort jobs stay: a new save can be sorted without its embedding, and must not
    // wait because a big library used up the day.
    await putOff(run, jobs.filter((j) => j.kind === 'embed'), grant.retryAt!);
    await rpc(run.db, 'delay_user_embeds', { p_user: user, p_run_after: grant.retryAt });
  } else {
    await refusedFor(run, jobs, grant);
  }
}

// ---------------------------------------------------------------- sorting

async function sortLink(run: Run, job: Job, link: LinkRow): Promise<void> {
  const inInbox = link.folder_id === link.user_id;
  const untitled = !link.title?.trim();
  // Only links without a result get such a job, so one that has it was sorted since,
  // by the app with the person's own key or by a worker that died before finishing.
  // Not judged by time: the device's clock may be wrong.
  if (!job.forced && (link.ai_meta || (!inInbox && !untitled))) return finishSort(run, job, link);

  const vote = inInbox && !job.forced && isEmbedded(link) ? await askNeighbours(run, link) : null;
  let reply: ClassifyOutput | null = null;
  if (!vote || untitled) {
    const answer = await askModel(run, job, link);
    if (!answer) return;
    reply = answer.reply;
  }
  await apply(run, job, link, decide(link, vote, reply, run.now()));
}

async function askNeighbours(run: Run, link: LinkRow): Promise<ReturnType<typeof neighbourVote>> {
  const near = await rpc<Array<{ folder_id: string; similarity: number }>>(run.db, 'sort_neighbours', { p_user: link.user_id, p_link: link.id });
  return neighbourVote(near.map((n) => ({ folderId: n.folder_id, similarity: n.similarity })));
}

/** The model's answer, null in it after two unusable replies. Nothing at all when the job was put off. */
async function askModel(run: Run, job: Job, link: LinkRow): Promise<{ reply: ClassifyOutput | null } | undefined> {
  const retry = paidBefore(job, 'chat');
  const limit = run.modelLimits.get(job.user_id);
  if (limit && !retry && Date.parse(limit.until) > run.now()) return putOff(run, [job], limit.until, limit.scope);

  const folders = await rpc<FolderContext[]>(run.db, 'sort_context', { p_user: link.user_id });
  const { prompt, folderIds } = numberedPrompt({
    url: link.url,
    platform: link.platform,
    title: link.title_source === 'user' ? link.title : null,
    oembedTitle: link.title_source === 'oembed' ? link.title : null,
    caption: link.shared_text,
    note: link.note,
    folders,
  });
  const maxTokens = SHARED_AI.maxReplyTokens;
  const grant = await charge(run.db, {
    user: link.user_id, kind: 'model', units: 1, pool: poolOf(run, job), retry,
    neurons: estimateNeurons(SHARED_AI.chatModel, estimateChars(NUMBERED_SYSTEM + prompt), maxTokens),
  });
  if (!grant.charge) {
    if (grant.reason === 'user_daily' || grant.reason === 'user_rate') {
      run.modelLimits.set(job.user_id, { until: grant.retryAt!, scope: grant.reason === 'user_daily' ? 'you' : undefined });
    }
    if (grant.reason === 'paused') run.stopped = true;
    return refusedFor(run, [job], grant);
  }

  let reply: ClassifyOutput | null = null;
  try {
    const { text } = await metered(run.db, [grant.charge], () =>
      run.ai.chat({ system: NUMBERED_SYSTEM, prompt, maxTokens, timeoutMs: timeout(run, SHARED_AI.timeoutsMs.chat) }));
    reply = parseClassify(text, folderIds);
  } catch (e) {
    if (!(e instanceof UpstreamError)) throw e;
    if (e.code !== 'bad_output') return callFailed(run, [job], 'chat', e.code);
  }
  if (!reply && job.last_error !== 'chat_bad_output') return retryLater(run, [job], 'chat_bad_output');
  return { reply };
}

interface Decision { folder: string | null; title: string | null; tags: string[] | null; meta: Record<string, unknown> }

/** The same result, in the same shape, as applyResult in src/ai/sortOnSave.ts. */
function decide(link: LinkRow, vote: { folderId: string; share: number } | null, reply: ClassifyOutput | null, at: number): Decision {
  const sure = vote || (reply && reply.confidence >= AI_CONFIG.autoApplyConfidence);
  const output = vote
    ? { ...reply, folder_id: vote.folderId, new_folder_path: null, confidence: vote.share, reason: 'Similar to your other saves there' }
    : reply;
  const inInbox = link.folder_id === link.user_id;
  const folder = inInbox && sure ? output!.folder_id : null;
  const suggested = inInbox && !folder && !!(output?.folder_id || output?.new_folder_path);
  return {
    folder,
    title: reply?.title || null,
    tags: reply?.tags.length ? reply.tags : null,
    meta: {
      source: 'server',
      model: vote && !reply ? SHARED_AI.embedModel : SHARED_AI.chatModel,
      at,
      output,
      outcome: folder ? 'moved' : suggested ? 'suggested' : 'kept',
      suggestion: suggested
        ? { folderId: output!.folder_id, newFolderPath: output!.new_folder_path, reason: output!.reason, confidence: output!.confidence }
        : null,
    },
  };
}

async function apply(run: Run, job: Job, link: LinkRow, d: Decision): Promise<void> {
  const write = (seen: string) => rpc<'applied' | 'changed' | 'gone'>(run.db, 'apply_sort', {
    p_user: link.user_id, p_link: link.id, p_seen: seen, p_folder: d.folder, p_title: d.title, p_tags: d.tags, p_ai_meta: d.meta,
  });
  let result = await write(link.updated_at);
  if (result === 'changed') {
    const [fresh] = await run.db.links([link.id]);
    // Deleted, moved or sorted meanwhile: that wins.
    if (!fresh || fresh.folder_id !== link.folder_id || JSON.stringify(fresh.ai_meta) !== JSON.stringify(link.ai_meta)) {
      return finish(run, [job]);
    }
    if (embedText(fresh) !== embedText(link)) return putOff(run, [job], isoNow(run));
    // Only opened, say. The answer still holds, and another would cost a model call.
    if (fresh.updated_at !== link.updated_at) result = await write(fresh.updated_at);
    // The folder is gone, or the link keeps changing.
    if (result === 'changed') return retryLater(run, [job], 'sort_changed');
  }
  if (result === 'applied') run.done.add(link.id);
  await finishSort(run, job, link);
}

/** A link sorted without its embedding (see embedsRefused) still needs one. */
async function finishSort(run: Run, job: Job, link: LinkRow): Promise<void> {
  if (!isEmbedded(link)) {
    await rpc(run.db, 'bp_queue_jobs', { p_links: [link.id], p_kinds: ['embed'], p_priorities: [1], p_forced: false });
  }
  await finish(run, [job]);
}

// ---------------------------------------------------------------- what happens to a job

const isoNow = (run: Run) => new Date(run.now()).toISOString();
const poolOf = (run: Run, job: Job): Charge['pool'] => (run.now() - Date.parse(job.created_at) < LIVE_FOR_MS ? 'live' : 'batch');
/** A retry costs the person nothing, but only if the same kind of call is what failed. */
const paidBefore = (job: Job, call: 'embed' | 'chat') => job.attempts > 0 && !!job.last_error?.startsWith(call + '_');

function letGo(run: Run, jobs: Job[], waits: boolean): void {
  for (const job of jobs) {
    run.held.delete(job.id);
    if (job.kind !== 'sort') continue;
    if (waits) run.waiting.add(job.link_id);
    else run.waiting.delete(job.link_id);
  }
}

async function finish(run: Run, jobs: Job[]): Promise<void> {
  if (!jobs.length) return;
  await rpc(run.db, 'finish_ai_jobs', { p_worker: run.worker, p_ids: jobs.map((j) => j.id) });
  letGo(run, jobs, false);
}

/** Waits without using a try. With `until` now, that releases the job. */
async function putOff(run: Run, jobs: Job[], until: string, scope?: 'you' | 'service'): Promise<undefined> {
  // The last error stays, because it says what the person has already paid for.
  for (const [error, group] of groupBy(jobs, (j) => j.last_error)) {
    await rpc(run.db, 'delay_ai_jobs', {
      p_worker: run.worker, p_ids: group.map((j) => j.id), p_run_after: until, p_count_try: false, p_error: error,
    });
  }
  letGo(run, jobs, true);
  if (scope && jobs.some((j) => j.kind === 'sort')) run.limit = { scope, resetAt: new Date(until).toISOString() };
}

/** Uses a try, and waits longer after each. */
async function retryLater(run: Run, jobs: Job[], error: string): Promise<undefined> {
  for (const [attempts, group] of groupBy(jobs, (j) => j.attempts)) {
    const wait = RETRY_MS[Math.min(attempts, RETRY_MS.length - 1)] * (1 + 0.2 * run.rand());
    await rpc(run.db, 'delay_ai_jobs', {
      p_worker: run.worker, p_ids: group.map((j) => j.id), p_run_after: new Date(run.now() + wait).toISOString(), p_count_try: true, p_error: error,
    });
    letGo(run, group, attempts + 1 < MAX_TRIES);
  }
}

async function refusedFor(run: Run, jobs: Job[], grant: Grant): Promise<undefined> {
  // AI is off, which has already deleted the jobs.
  if (grant.reason === 'not_agreed') {
    await finish(run, jobs);
    return;
  }
  const scope = grant.reason === 'user_daily' ? 'you' : grant.reason === 'service_daily' ? 'service' : undefined;
  return putOff(run, jobs, grant.retryAt!, scope);
}

async function callFailed(run: Run, jobs: Job[], call: 'embed' | 'chat', code: UpstreamCode): Promise<undefined> {
  if (code !== 'quota') return retryLater(run, jobs, call + '_' + code);
  run.stopped = true;
  return putOff(run, jobs, nextUtcMidnight(run.now()), 'service');
}

function groupBy<T, K>(list: T[], key: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of list) {
    const k = key(item);
    const group = groups.get(k);
    if (group) group.push(item);
    else groups.set(k, [item]);
  }
  return groups;
}
