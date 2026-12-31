// Tests the server's sorting on the owner's own filed links, from a backup file:
//   node scripts/ai-eval.ts <backup.json> [--links 100]
// Uses the code that ships. Never prints a title, address, note or folder name,
// so every message below is fixed text and counts. Saves the answers as ids and
// numbers, so other rules can be compared without sending anything again.

import { readFile, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { normalizeUrl } from '../src/data/normalizeUrl.ts';
import { cloudflare, estimateChars, estimateNeurons, UpstreamError, type Upstream } from '../supabase/functions/_server/cloudflare.ts';
import { linkEmbedText, NUMBERED_SYSTEM, numberedPrompt, parseClassify, settleFolders } from '../supabase/functions/_shared/classify.ts';
import { AI_CONFIG, SHARED_AI } from '../supabase/functions/_shared/config.ts';
import { textHash } from '../supabase/functions/_shared/prompts.ts';
import type { FolderContext } from '../supabase/functions/_shared/schemas.ts';
import { closestFolders, folderChoices, neighbourVote, type Near } from '../supabase/functions/_shared/vote.ts';

const USAGE = 'Usage: node scripts/ai-eval.ts <backup.json> [--links 100]';
/** Git ignores ai-eval-*.json. */
const ANSWERS_FILE = 'ai-eval-answers.json';
const PARTIAL_FILE = 'ai-eval-partial.json';
const FREE_NEURONS = 10_000;
const BAR = 0.9;
/** Models whose suggestions are this close count as equally good. */
const CLOSE = 0.05;
const FEW_MOVES = 20;
const MAX_REPLY_TOKENS = SHARED_AI.maxReplyTokens;
const TIMEOUT_MS = SHARED_AI.timeoutsMs.chat;
const EMBED_BATCH = 50;
/** Cloudflare allows 300 text requests a minute. */
const GAP_MS = 210;
const RETRY_WAITS_MS = [5_000, 15_000, 30_000];
/** The vote costs nothing once embedded, so it can be measured on far more links. */
const VOTE_LINKS = 1000;
const SMALL_DIMS = 256;

const NAMES: Record<string, string> = {
  '@cf/ibm-granite/granite-4.0-h-micro': 'Granite 4.0 micro',
  '@cf/meta/llama-3.1-8b-instruct-fp8-fast': 'Llama 3.1 8B',
  '@cf/zai-org/glm-4.7-flash': 'GLM 4.7 Flash',
};
const MODELS = Object.keys(NAMES);

// ---------------------------------------------------------------- the backup

export interface EvalLink {
  id: string;
  folderId: string;
  url: string;
  /** The address as the app compares copies. */
  address: string;
  platform: string;
  title: string | null;
  titleSource: 'user' | 'oembed' | 'ai' | null;
  note: string | null;
  caption: string | null;
  tags: string[];
  createdAt: number;
}

export interface Sample {
  link: EvalLink;
  folderId: string;
  folders: FolderContext[];
}

interface Folder { id: string; parentId: string | null; name: string; createdAt: number }
interface Library { folders: Map<string, Folder>; filed: EvalLink[] }

const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v : null);

/** Live links in live folders other than the Inbox. */
export function library(backup: unknown): Library {
  const b = backup as { schemaVersion?: unknown; folders?: unknown; links?: unknown } | null;
  if (!b || typeof b.schemaVersion !== 'number' || b.schemaVersion < 2 || !Array.isArray(b.folders) || !Array.isArray(b.links)) {
    throw new Error('not a backup');
  }
  const folders = new Map<string, Folder>();
  for (const f of b.folders) {
    if (!f || typeof f.id !== 'string' || f.deletedAt != null || f.isSystem) continue;
    folders.set(f.id, { id: f.id, parentId: f.parentId ?? null, name: String(f.name), createdAt: Number(f.createdAt) || 0 });
  }
  const filed: EvalLink[] = [];
  for (const l of b.links) {
    if (!l || typeof l.id !== 'string' || typeof l.url !== 'string' || l.deletedAt != null || !folders.has(l.folderId)) continue;
    filed.push({
      id: l.id,
      folderId: l.folderId,
      url: l.url,
      address: normalizeUrl(l.url),
      platform: text(l.platform) ?? 'Link',
      title: text(l.title),
      // As the app's import reads it: a title of unknown origin was typed.
      titleSource: l.titleSource ?? (text(l.title) ? 'user' : null),
      note: text(l.note),
      caption: text(l.sharedText),
      tags: Array.isArray(l.tags) ? l.tags.filter((t: unknown) => typeof t === 'string') : [],
      createdAt: Number(l.createdAt) || 0,
    });
  }
  return { folders, filed };
}

/** Another copy of the same address would give the answer away. */
const others = (links: EvalLink[], tested: EvalLink) => links.filter((l) => l.id !== tested.id && l.address !== tested.address);

/** The tested link before any sorting: no title or tags the AI may have written. */
const firstSaved = (l: EvalLink): EvalLink => ({ ...l, title: l.titleSource === 'ai' ? null : l.title, tags: [] });

function pathOf(folders: Map<string, Folder>, id: string): string {
  const names: string[] = [];
  const seen = new Set<string>();
  for (let f = folders.get(id); f && !seen.has(f.id); f = f.parentId ? folders.get(f.parentId) : undefined) {
    seen.add(f.id);
    names.unshift(f.name);
  }
  return names.join(' › ');
}

/** The folder list as the server builds it: most recently used first, a few example titles each. */
function folderContext({ folders, filed }: Library, tested: EvalLink): FolderContext[] {
  const byFolder = new Map<string, EvalLink[]>();
  for (const l of others(filed, tested).sort((a, b) => b.createdAt - a.createdAt)) {
    const list = byFolder.get(l.folderId);
    if (list) list.push(l);
    else byFolder.set(l.folderId, [l]);
  }
  const lastUsed = (f: Folder) => byFolder.get(f.id)?.[0].createdAt ?? f.createdAt;
  return [...folders.values()]
    .sort((a, b) => lastUsed(b) - lastUsed(a) || a.id.localeCompare(b.id))
    .slice(0, AI_CONFIG.maxFolders)
    .map((f) => ({
      id: f.id,
      path: pathOf(folders, f.id),
      examples: (byFolder.get(f.id) || []).flatMap((l) => (l.title ? [l.title] : [])).slice(0, AI_CONFIG.maxExamplesPerFolder),
    }));
}

/** One link from each folder in turn, in a fixed but arbitrary order. */
function evenly(filed: EvalLink[], n: number): EvalLink[] {
  const order = (a: string, b: string) => textHash(a).localeCompare(textHash(b)) || a.localeCompare(b);
  const groups = new Map<string, EvalLink[]>();
  for (const l of [...filed].sort((a, b) => order(a.id, b.id))) {
    const group = groups.get(l.folderId);
    if (group) group.push(l);
    else groups.set(l.folderId, [l]);
  }
  const queues = [...groups.keys()].sort(order).map((id) => groups.get(id)!);
  const out: EvalLink[] = [];
  for (let round = 0; out.length < Math.min(n, filed.length); round++) {
    for (const q of queues) if (round < q.length && out.length < n) out.push(q[round]);
  }
  return out;
}

export function sampleLinks(backup: unknown, n: number): Sample[] {
  const lib = library(backup);
  return evenly(lib.filed, n).map((link) => ({ link: firstSaved(link), folderId: link.folderId, folders: folderContext(lib, link) }));
}

// ---------------------------------------------------------------- scoring

export interface Result {
  expected: string;
  folderId: string | null;
  invalid: boolean;
  neurons: number;
}

export interface Score {
  total: number;
  placed: number;
  right: number;
  /** Right, or elsewhere under the same top folder. */
  near: number;
  precision: number | null;
  placedShare: number;
  invalid: number;
  neuronsPerLink: number;
}

export function score(results: Result[], topOf: (folderId: string) => string = (id) => id): Score {
  const placed = results.filter((r) => !r.invalid && r.folderId);
  const right = placed.filter((r) => r.folderId === r.expected).length;
  const total = results.length;
  return {
    total,
    placed: placed.length,
    right,
    near: placed.filter((r) => topOf(r.folderId!) === topOf(r.expected)).length,
    precision: placed.length ? right / placed.length : null,
    placedShare: total ? placed.length / total : 0,
    invalid: results.filter((r) => r.invalid).length,
    neuronsPerLink: total ? results.reduce((sum, r) => sum + r.neurons, 0) / total : 0,
  };
}

function cosine(a: number[], b: number[]): number {
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    aa += a[i] * a[i];
    bb += b[i] * b[i];
  }
  return aa && bb ? dot / Math.sqrt(aa * bb) : 0;
}

type Vectors = Map<string, number[]>;

/** The most similar filed links, closest first, as sort_neighbours gives them. */
export function nearest(filed: EvalLink[], link: EvalLink, vectors: Vectors, asSaved: Vectors): Near {
  const own = asSaved.get(link.id)!;
  return others(filed, link).map((l) => ({ folderId: l.folderId, similarity: cosine(own, vectors.get(l.id)!) }))
    .sort((a, b) => b.similarity - a.similarity).slice(0, SHARED_AI.vote.count);
}

// ---------------------------------------------------------------- report

const percent = (x: number) => Math.floor(x * 100 + 1e-9) + '%';
const count = (n: number) => Math.round(n).toLocaleString('en-US');
const rightWhenPlaced = (s: Score) => (s.precision === null ? 'none' : `${percent(s.precision)} (${s.right} of ${s.placed})`);
const enough = (s: Score) => s.placed >= FEW_MOVES;
const passes = (s: Score) => s.precision !== null && s.precision >= BAR - 1e-9;

interface Row {
  name: string;
  s: Score;
  /** Only for models: the others make no calls of their own. */
  calls?: { failed: number; dropped: boolean };
}

function table(rows: Row[]): string {
  const cells = [
    ['Way of sorting', 'Links', 'Placed', 'Right', 'Same top folder', 'Unusable', 'Failed', 'Neurons a link'],
    ...rows.map(({ name, s, calls }) => [
      name + (calls?.dropped ? ' (left out)' : ''), String(s.total), percent(s.placedShare), rightWhenPlaced(s),
      s.placed ? percent(s.near / s.placed) : '-',
      calls ? String(s.invalid) : '-', calls ? String(calls.failed) : '-', s.neuronsPerLink.toFixed(s.neuronsPerLink < 0.1 ? 3 : 2),
    ]),
  ];
  const widths = cells[0].map((_, i) => Math.max(...cells.map((row) => row[i].length)));
  return cells.map((row) => row.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd()).join('\n');
}

/** On the links the vote leaves in the Inbox: that is where the card offers folders. */
function offerVerdict(offered: Row[]): string {
  const usable = offered.filter((r) => !r.calls?.dropped && enough(r.s));
  if (!usable.length) return 'There are not enough suggestions to choose a model yet.';
  const share = (r: Row) => r.s.right / r.s.total;
  const best = Math.max(...usable.map(share));
  const pick = usable.filter((r) => share(r) >= best - CLOSE - 1e-9).reduce((a, b) => (b.s.neuronsPerLink < a.s.neuronsPerLink ? b : a));
  return `Where the vote is unclear, the card offers the right folder for up to ${percent(best)} of the links. `
    + `Cheapest within ${CLOSE * 100} points: ${pick.name}, ${percent(share(pick))}.`;
}

function voteVerdict(vote: Score): string {
  if (!enough(vote)) return `The vote moved ${vote.placed} links, too few to judge it. At least ${FEW_MOVES} are needed.`;
  return `The vote was right on ${rightWhenPlaced(vote)} moves, which ${passes(vote) ? 'meets' : 'is below'} the 90% bar.`;
}

function sizeVerdict(full: Score, small: Score): string {
  if (!enough(full) || !enough(small)) {
    return `Not enough moves to decide between ${SMALL_DIMS} and ${SHARED_AI.embedDims} numbers `
      + `(${small.placed} and ${full.placed}, at least ${FEW_MOVES} are needed on each).`;
  }
  const close = (full.precision! - small.precision!) * 100 <= 2 + 1e-9;
  return `${SMALL_DIMS} numbers: right ${percent(small.precision!)} when moving, against ${percent(full.precision!)} at ${SHARED_AI.embedDims} `
    + `(moved ${percent(small.placedShare)} against ${percent(full.placedShare)}). `
    + (close ? `Within 2 points, so halfvec(${SMALL_DIMS}) is good enough.` : `More than 2 points lower, so keep halfvec(${SHARED_AI.embedDims}).`);
}

// ---------------------------------------------------------------- the run

export interface Deps {
  args: string[];
  env: Record<string, string | undefined>;
  readFile: (path: string) => Promise<string>;
  writeFile: (path: string, text: string) => Promise<unknown>;
  print: (line: string) => void;
  ask: (question: string) => Promise<string>;
  fetchImpl?: typeof fetch;
  sleep: (ms: number) => Promise<unknown>;
}

function options(args: string[]): { file: string; links: number } | null {
  try {
    const { values, positionals } = parseArgs({ args, options: { links: { type: 'string', default: '100' } }, allowPositionals: true });
    const links = Number(values.links);
    return positionals.length === 1 && Number.isInteger(links) && links > 0 ? { file: positionals[0], links } : null;
  } catch {
    return null;
  }
}

/** Waits and retries a few times when Cloudflare is busy or slow. */
export async function patiently<T>(sleep: Deps['sleep'], onFail: () => void, call: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await call();
    } catch (e) {
      onFail();
      const passing = e instanceof UpstreamError && ['busy', 'timeout', 'unavailable'].includes(e.code);
      if (!passing || i >= RETRY_WAITS_MS.length) throw e;
      await sleep(RETRY_WAITS_MS[i]);
    }
  }
}

export async function run(deps: Deps): Promise<number> {
  const { print, sleep } = deps;
  const opts = options(deps.args);
  if (!opts) {
    print(USAGE);
    return 1;
  }
  const accountId = deps.env.CLOUDFLARE_ACCOUNT_ID;
  const token = deps.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !token) {
    print('Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN in your environment first.');
    return 1;
  }
  let lib: Library;
  try {
    lib = library(JSON.parse(await deps.readFile(opts.file)));
  } catch {
    print('Could not read that file. Use a JSON backup exported from Backpocket.');
    return 1;
  }
  if (!lib.filed.length) {
    print('That backup has no links filed in a folder, so there is nothing to test.');
    return 1;
  }

  // Every link as it is now, for when it is a neighbour, and each tested link as
  // it was first saved where that reads differently.
  const voteTested = evenly(lib.filed, VOTE_LINKS);
  const texts = lib.filed.map((l) => linkEmbedText(l));
  const fullText = new Map(lib.filed.map((l, i) => [l.id, texts[i]]));
  const extras = voteTested
    .map((l) => ({ id: l.id, text: linkEmbedText(firstSaved(l)) }))
    .filter((e) => e.text !== fullText.get(e.id));
  texts.push(...extras.map((e) => e.text));
  const embedCost = (batch: string[]) => estimateNeurons(SHARED_AI.embedModel, estimateChars(batch.join('')), 0);
  const topOf = (id: string): string => {
    const seen = new Set<string>();
    for (let f = lib.folders.get(id); f && !seen.has(f.id); f = f.parentId ? lib.folders.get(f.parentId) : undefined) { seen.add(f.id); id = f.id; }
    return id;
  };
  /** The folders left without the right one and everything around it, as if the link fitted nowhere. */
  const nowhere = (link: EvalLink, folders: FolderContext[]) => folders.filter((f) => topOf(f.id) !== topOf(link.folderId));
  let estimate = embedCost(texts);
  const tested: Sample[] = [];
  const wanted = evenly(lib.filed, opts.links);
  for (const link of wanted) {
    const folders = folderContext(lib, link);
    const chars = estimateChars(NUMBERED_SYSTEM + prompt(link, folders).prompt);
    // Twice for the model in use: it is also asked with the right folder hidden.
    const cost = [...MODELS, SHARED_AI.chatModel].reduce((sum, m) => sum + estimateNeurons(m, chars, MAX_REPLY_TOKENS), 0);
    if (estimate + cost > FREE_NEURONS) break;
    estimate += cost;
    tested.push({ link: firstSaved(link), folderId: link.folderId, folders });
  }
  if (!tested.length) {
    print('This library is too big to test within the free 10,000 neurons a day. Nothing was sent.');
    return 1;
  }
  if (tested.length < wanted.length) {
    print(`Testing ${wanted.length} links would cost more than the free 10,000 neurons a day, so this tests ${tested.length}.`);
  }
  print(`This sends ${count(lib.filed.length)} links from your folders to Cloudflare Workers AI, to compare them with each other.`);
  print(`${count(tested.length)} of them are also sent to ${MODELS.length} models to be sorted.`);
  print('Sent for each link: web address, site name, title, your note, the shared caption and tags.');
  print('Sent with each sorted link: your folder names and up to 3 titles from each folder.');
  print(`It should cost about ${count(estimate)} neurons of the free 10,000 a day. Anything already used today counts too.`);
  if ((await deps.ask('Type yes to send them: ')).trim().toLowerCase() !== 'yes') {
    print('Nothing was sent.');
    return 0;
  }

  const client = (chatModel?: string): Upstream => cloudflare({ accountId, token, chatModel, fetchImpl: deps.fetchImpl });
  const embedded: number[][] = [];
  let embedNeurons = 0;
  // Calls that failed may still be billed, so they count as their estimate.
  let lost = 0;
  try {
    for (let i = 0; i < texts.length; i += EMBED_BATCH) {
      const batch = texts.slice(i, i + EMBED_BATCH);
      await sleep(GAP_MS);
      const reply = await patiently(sleep, () => { lost += embedCost(batch); }, () => client().embed(batch, TIMEOUT_MS));
      embedded.push(...reply.vectors);
      embedNeurons += reply.neurons;
    }
  } catch (e) {
    print(failure(e) + ' The links could not be compared, so there are no results.');
    print(`About ${count(embedNeurons + lost)} neurons used.`);
    return 1;
  }
  const vectors: Vectors = new Map(lib.filed.map((l, i) => [l.id, embedded[i]]));
  const asSaved: Vectors = new Map(vectors);
  extras.forEach((e, i) => asSaved.set(e.id, embedded[lib.filed.length + i]));

  const results = new Map<string, Result[]>(MODELS.map((m) => [m, []]));
  const failed = new Map<string, number>(MODELS.map((m) => [m, 0]));
  const inARow = new Map<string, number>(MODELS.map((m) => [m, 0]));
  /** Per link, each model's folder, how sure it was, and whether there was a new folder to offer. */
  const picks = new Map<string, Record<string, unknown>>(tested.map((t) => [t.link.id, {}]));
  const dropped = (model: string) => inARow.get(model)! >= 3;
  let stopped = '';
  // Every model sorts a link before the next link, so partial results stay comparable.
  sorting: for (const [index, { link, folderId, folders }] of tested.entries()) {
    const input = prompt(link, folders);
    for (const model of MODELS) {
      if (dropped(model)) continue;
      const base = { expected: folderId, folderId: null, invalid: true };
      const cost = estimateNeurons(model, estimateChars(NUMBERED_SYSTEM + input.prompt), MAX_REPLY_TOKENS);
      try {
        await sleep(GAP_MS);
        const reply = await patiently(sleep, () => { lost += cost; }, () => client(model).chat({
          system: NUMBERED_SYSTEM, prompt: input.prompt, maxTokens: MAX_REPLY_TOKENS, timeoutMs: TIMEOUT_MS,
        }));
        const answer = parseClassify(reply.text, input.folderIds);
        const parsed = answer && settleFolders(answer, folders);
        results.get(model)!.push(parsed
          ? { ...base, folderId: parsed.folder_id, invalid: false, neurons: reply.neurons }
          : { ...base, neurons: reply.neurons });
        picks.get(link.id)![NAMES[model]] = parsed && [parsed.folder_id, parsed.confidence, !!parsed.new_folder_path];
        inARow.set(model, 0);
      } catch (e) {
        const code = e instanceof UpstreamError ? e.code : null;
        if (code === 'bad_output') {
          // Counted as a result, so not also as lost.
          lost -= cost;
          results.get(model)!.push({ ...base, neurons: cost });
          picks.get(link.id)![NAMES[model]] = null;
          inARow.set(model, 0);
          continue;
        }
        if (code === null || code === 'quota' || code === 'busy') {
          stopped = failure(e);
          break sorting;
        }
        failed.set(model, failed.get(model)! + 1);
        inARow.set(model, inARow.get(model)! + 1);
        if (dropped(model)) print(`${NAMES[model]} stopped answering, so it was left out from here on. ${failure(e)}`);
      }
    }
    if ((index + 1) % 10 === 0) print(`Sorted ${index + 1} of ${tested.length} links.`);
  }

  /** Whether the card for this link offers a new folder. Without a card the link was moved. */
  const offersNew = (n: Near, model: { folder_id: string | null; new_folder_path: string | null } | null) => !neighbourVote(n)
    && folderChoices(n, model && { folderId: model.folder_id, newFolderPath: model.new_folder_path }).some((c) => c.newFolderPath);
  const hidden = { asked: 0, offered: 0, neurons: 0 };
  if (!stopped) {
    for (const { link, folders } of tested) {
      const rest = nowhere(link, folders);
      if (!rest.length) continue;
      const input = prompt(link, rest);
      const cost = estimateNeurons(SHARED_AI.chatModel, estimateChars(NUMBERED_SYSTEM + input.prompt), MAX_REPLY_TOKENS);
      try {
        await sleep(GAP_MS);
        const reply = await patiently(sleep, () => { lost += cost; }, () => client().chat({
          system: NUMBERED_SYSTEM, prompt: input.prompt, maxTokens: MAX_REPLY_TOKENS, timeoutMs: TIMEOUT_MS,
        }));
        hidden.neurons += reply.neurons;
        hidden.asked++;
        const parsed = parseClassify(reply.text, input.folderIds);
        const others = lib.filed.filter((l) => topOf(l.folderId) !== topOf(link.folderId));
        if (offersNew(nearest(others, link, vectors, asSaved), parsed && settleFolders(parsed, rest))) hidden.offered++;
      } catch (e) {
        // An extra: the results above stand without it.
        if (!(e instanceof UpstreamError)) throw e;
        print(`The new folder check stopped early. ${failure(e)}`);
        break;
      }
    }
  }

  const perLink = embedNeurons / texts.length;
  const cut = (all: Vectors): Vectors => new Map([...all].map(([id, v]) => [id, v.slice(0, SMALL_DIMS)]));
  const nears = (v: Vectors, saved: Vectors) => new Map(voteTested.map((l) => [l.id, nearest(lib.filed, l, v, saved)]));
  const [near, nearSmall] = [nears(vectors, asSaved), nears(cut(vectors), cut(asSaved))];
  const scored = (from: Map<string, Near>, pick: (near: Near, id: string, expected: string) => string | null, links = voteTested, neurons = perLink) =>
    score(links.map((l) => ({ expected: l.folderId, folderId: pick(from.get(l.id)!, l.id, l.folderId), invalid: false, neurons })), topOf);
  const byVote = (n: Near) => neighbourVote(n)?.folderId ?? null;
  const vote = scored(near, byVote);
  const small = scored(nearSmall, byVote);
  const models: Row[] = MODELS.map((m) => ({
    name: NAMES[m], s: score(results.get(m)!, topOf), calls: { failed: failed.get(m)!, dropped: dropped(m) },
  }));
  // On the links the models got, so the shares can be compared.
  const sampled = voteTested.filter((l) => picks.has(l.id));
  const left = sampled.filter((l) => !byVote(near.get(l.id)!));
  const leadingFolder = (n: Near) => closestFolders(n)[0] ?? null;
  const closest: Row = { name: 'Closest saves', s: scored(near, leadingFolder, sampled) };
  const closestUnclear: Row = { name: closest.name, s: scored(near, leadingFolder, left) };
  /** A model's row for the links it answered, unusable replies included; `rule` decides from its folder. */
  const rowsFor = (links: EvalLink[], name: (model: string) => string, rule: (picked: string | null, near: Near, expected: string) => string | null): Row[] =>
    models.map((m) => {
      const pickOf = (id: string) => picks.get(id)![m.name] as [string | null, number] | null | undefined;
      const answered = links.filter((l) => pickOf(l.id) !== undefined);
      const s = scored(near, (n, id, expected) => rule(pickOf(id)?.[0] ?? null, n, expected), answered, m.s.neuronsPerLink);
      return { name: name(m.name), s: { ...s, invalid: answered.filter((l) => !pickOf(l.id)).length }, calls: m.calls };
    });
  const unclear = rowsFor(left, (n) => n, (picked) => picked);
  // Right when any folder on the card is.
  const offered = rowsFor(left, (n) => `${SHARED_AI.maxChoices} with ${n}`, (picked, n, expected) => {
    const ids = folderChoices(n, { folderId: picked, newFolderPath: null }).map((c) => c.folderId);
    return ids.includes(expected) ? expected : ids[0] ?? null;
  });
  const agreeing = rowsFor(sampled, (n) => 'Closest + ' + n, (picked, n) => (leadingFolder(n) === picked ? picked : null));
  const spent = embedNeurons + lost + hidden.neurons + [...results.values()].flat().reduce((sum, r) => sum + r.neurons, 0);

  print('');
  if (stopped) print(`Stopped early. ${stopped} These are partial results.`);
  print('Moves a link by itself:');
  print(table([{ name: `Vote, ${SHARED_AI.embedDims} numbers`, s: vote }, { name: `Vote, ${SMALL_DIMS} numbers`, s: small }]));
  print('');
  print('Suggests a folder, all links:');
  print(table([...models, closest]));
  print('');
  print('Suggests a folder, only links the vote does not move:');
  print(table([...unclear, closestUnclear]));
  print('');
  print(`Offers up to ${SHARED_AI.maxChoices} folders on the card, only links the vote does not move, right when one of them is:`);
  print(table(offered));
  print('');
  print('Not in use yet, places a link only when both name the same folder:');
  print(table(agreeing));
  print('');
  if (hidden.asked) {
    const answered = tested.filter((t) => picks.get(t.link.id)![NAMES[SHARED_AI.chatModel]] !== undefined);
    const beside = answered.filter((t) => {
      const pick = picks.get(t.link.id)![NAMES[SHARED_AI.chatModel]] as [string | null, number, boolean] | null;
      return offersNew(near.get(t.link.id)!, pick && { folder_id: pick[0], new_folder_path: pick[2] ? 'new' : null });
    }).length;
    print(`New folders, ${NAMES[SHARED_AI.chatModel]}:`);
    print(`With the right folder hidden, the card offers a new one for ${percent(hidden.offered / hidden.asked)} (${hidden.offered} of ${hidden.asked}). Higher is better.`);
    if (answered.length) print(`With the right folder there, the card adds a new one for ${percent(beside / answered.length)} (${beside} of ${answered.length}). Lower is better.`);
    print('');
  }
  print(`About ${count(spent)} neurons used.`);
  print('The sample is spread evenly over folders, so everyday results can differ.');
  if (stopped) print('The run stopped early, so nothing is decided yet. Run it again later.');
  else for (const line of [voteVerdict(vote), offerVerdict(offered), sizeVerdict(vote, small)]) print(line);
  const list = (n: Near | undefined) => n?.map((x) => [x.folderId, Number(x.similarity.toFixed(4))]);
  // A run that stopped early must not replace a complete one.
  const file = stopped ? PARTIAL_FILE : ANSWERS_FILE;
  const answers = JSON.stringify({
    folders: [...lib.folders.values()].map(({ id, parentId }) => ({ id, parentId })),
    links: voteTested.map((l) => ({ id: l.id, folderId: l.folderId, near: list(near.get(l.id)), nearSmall: list(nearSmall.get(l.id)), models: picks.get(l.id) })),
  });
  try {
    await deps.writeFile(file, answers);
    print(`The answers are in ${file}, as ids and numbers without any text. Git ignores that file.`);
  } catch {
    print(`Could not save the answers in ${file}. The results above are complete.`);
  }
  return 0;
}

/** The same fields the app sends (src/ai/sortOnSave.ts). */
export function prompt(link: EvalLink, folders: FolderContext[]) {
  const { url, platform, title, titleSource, note, caption } = link;
  return numberedPrompt({
    url, platform, note, caption, folders,
    title: titleSource === 'user' ? title : null,
    oembedTitle: titleSource === 'oembed' ? title : null,
  });
}

/** Only fixed text: any other error could quote the file or the request. */
function failure(e: unknown): string {
  if (!(e instanceof UpstreamError)) return 'Something unexpected went wrong.';
  if (e.code === 'quota') return 'Your Workers AI daily allowance is used up. It resets at 00:00 UTC.';
  if (e.code === 'not_configured') return e.message + ' Check the account id and the token.';
  return e.message;
}

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  // A closed input counts as no.
  const closed = new Promise<string>((resolve) => rl.once('close', () => resolve('')));
  try {
    return await Promise.race([rl.question(question), closed]);
  } finally {
    rl.close();
  }
}

export async function main(): Promise<void> {
  try {
    process.exitCode = await run({
      args: process.argv.slice(2),
      env: process.env,
      readFile: (path) => readFile(path, 'utf8'),
      writeFile: (path, content) => writeFile(path, content),
      print: (line) => console.log(line),
      ask,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
  } catch (e) {
    console.log(failure(e));
    process.exitCode = 1;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
