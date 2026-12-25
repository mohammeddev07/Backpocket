// Tests the server's sorting on the owner's own filed links, from a backup file:
//   node scripts/ai-eval.ts <backup.json> [--links 100]
// Uses the code that ships. Never prints a title, address, note or folder name,
// so every message below is fixed text and counts.

import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { cloudflare, estimateChars, estimateNeurons, UpstreamError, type Upstream } from '../supabase/functions/_server/cloudflare.ts';
import { linkEmbedText, NUMBERED_SYSTEM, numberedPrompt, parseClassify } from '../supabase/functions/_shared/classify.ts';
import { AI_CONFIG, SHARED_AI } from '../supabase/functions/_shared/config.ts';
import { textHash } from '../supabase/functions/_shared/prompts.ts';
import type { FolderContext } from '../supabase/functions/_shared/schemas.ts';
import { neighbourVote } from '../supabase/functions/_shared/vote.ts';

const USAGE = 'Usage: node scripts/ai-eval.ts <backup.json> [--links 100]';
const FREE_NEURONS = 10_000;
const BAR = 0.9;
const FEW_MOVES = 20;
const MAX_REPLY_TOKENS = 300;
const TIMEOUT_MS = 30_000;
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
  platform: string;
  title: string | null;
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
function library(backup: unknown): Library {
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
      platform: text(l.platform) ?? 'Link',
      // A link being sorted for the first time has no title from the AI yet.
      title: l.titleSource === 'ai' ? null : text(l.title),
      note: text(l.note),
      caption: text(l.sharedText),
      tags: Array.isArray(l.tags) ? l.tags.filter((t: unknown) => typeof t === 'string') : [],
      createdAt: Number(l.createdAt) || 0,
    });
  }
  return { folders, filed };
}

/** Another copy of the same address would give the answer away. */
const others = (links: EvalLink[], tested: EvalLink) => links.filter((l) => l.id !== tested.id && l.url !== tested.url);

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
  return evenly(lib.filed, n).map((link) => ({ link, folderId: link.folderId, folders: folderContext(lib, link) }));
}

// ---------------------------------------------------------------- scoring

export interface Result {
  expected: string;
  folderId: string | null;
  confidence: number;
  invalid: boolean;
  neurons: number;
}

export interface Score {
  total: number;
  moved: number;
  right: number;
  precision: number | null;
  movedShare: number;
  invalid: number;
  neuronsPerLink: number;
}

export function score(results: Result[]): Score {
  const moves = results.filter((r) => !r.invalid && r.folderId && r.confidence >= AI_CONFIG.autoApplyConfidence);
  const right = moves.filter((r) => r.folderId === r.expected).length;
  const total = results.length;
  return {
    total,
    moved: moves.length,
    right,
    precision: moves.length ? right / moves.length : null,
    movedShare: total ? moves.length / total : 0,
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

function voteResults(filed: EvalLink[], tested: EvalLink[], vectors: Map<string, number[]>, neurons: number): Result[] {
  return tested.map((link) => {
    const own = vectors.get(link.id)!;
    const vote = neighbourVote(others(filed, link).map((l) => ({ folderId: l.folderId, similarity: cosine(own, vectors.get(l.id)!) })));
    // A vote that passes its own thresholds always moves.
    return { expected: link.folderId, folderId: vote?.folderId ?? null, confidence: vote ? 1 : 0, invalid: false, neurons };
  });
}

// ---------------------------------------------------------------- report

const percent = (x: number) => Math.floor(x * 100 + 1e-9) + '%';
const count = (n: number) => Math.round(n).toLocaleString('en-US');
const rightWhenMoved = (s: Score) => (s.precision === null ? 'no moves' : `${percent(s.precision)} (${s.right} of ${s.moved})`);
const passes = (s: Score) => s.precision !== null && s.precision >= BAR - 1e-9;
const smallSample = (s: Score) => (s.moved < FEW_MOVES ? ' That is a small sample, so treat it as a hint.' : '');

function table(rows: Array<{ name: string; s: Score; unusable: boolean }>): string {
  const cells = [
    ['Way of sorting', 'Links', 'Moved', 'Right when moved', 'Unusable', 'Neurons a link'],
    ...rows.map(({ name, s, unusable }) => [
      name, String(s.total), percent(s.movedShare), rightWhenMoved(s), unusable ? String(s.invalid) : '-', s.neuronsPerLink.toFixed(s.neuronsPerLink < 0.1 ? 3 : 2),
    ]),
  ];
  const widths = cells[0].map((_, i) => Math.max(...cells.map((row) => row[i].length)));
  return cells.map((row) => row.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd()).join('\n');
}

function verdict(models: Array<{ name: string; s: Score }>, vote: Score, small: Score): string[] {
  const best = models.filter((m) => passes(m.s)).sort((a, b) => a.s.neuronsPerLink - b.s.neuronsPerLink)[0];
  const out = [
    models.every((m) => !m.s.total)
      ? 'No model sorted any links, so there is nothing to choose between yet.'
      : best
      ? `Pick ${best.name}: the cheapest model where at least 90% of confident moves were right (${best.s.right} of ${best.s.moved}).${smallSample(best.s)}`
      : 'No model reached 90% on confident moves. Stop and talk it over before going on.',
    vote.precision === null
      ? 'The vote alone moved nothing.'
      : `The vote alone was right on ${rightWhenMoved(vote)} moves, which ${passes(vote) ? 'meets' : 'is below'} the 90% bar.${smallSample(vote)}`,
  ];
  if (vote.precision === null || small.precision === null) {
    out.push(`Too few moves to compare ${SMALL_DIMS} numbers with ${SHARED_AI.embedDims}, so keep halfvec(${SHARED_AI.embedDims}).`);
  } else {
    const close = (vote.precision - small.precision) * 100 <= 2 + 1e-9;
    out.push(`${SMALL_DIMS} numbers: right ${percent(small.precision)} when moving, against ${percent(vote.precision)} at ${SHARED_AI.embedDims} `
      + `(moved ${percent(small.movedShare)} against ${percent(vote.movedShare)}). `
      + (close ? `Within 2 points, so halfvec(${SMALL_DIMS}) is good enough.` : `More than 2 points lower, so keep halfvec(${SHARED_AI.embedDims}).`)
      + smallSample(small));
  }
  return out;
}

// ---------------------------------------------------------------- the run

export interface Deps {
  args: string[];
  env: Record<string, string | undefined>;
  readFile: (path: string) => Promise<string>;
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
async function patiently<T>(sleep: Deps['sleep'], call: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await call();
    } catch (e) {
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

  const texts = lib.filed.map((l) => linkEmbedText(l));
  const embedEstimate = estimateNeurons(SHARED_AI.embedModel, estimateChars(texts.join('')), 0);
  let estimate = embedEstimate;
  const tested: Sample[] = [];
  const wanted = evenly(lib.filed, opts.links);
  for (const link of wanted) {
    const folders = folderContext(lib, link);
    const chars = estimateChars(NUMBERED_SYSTEM + prompt(link, folders).prompt);
    const cost = MODELS.reduce((sum, m) => sum + estimateNeurons(m, chars, MAX_REPLY_TOKENS), 0);
    if (estimate + cost > FREE_NEURONS) break;
    estimate += cost;
    tested.push({ link, folderId: link.folderId, folders });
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
  const vectors = new Map<string, number[]>();
  let embedNeurons = 0;
  try {
    for (let i = 0; i < texts.length; i += EMBED_BATCH) {
      await sleep(GAP_MS);
      const batch = await patiently(sleep, () => client().embed(texts.slice(i, i + EMBED_BATCH), TIMEOUT_MS));
      batch.vectors.forEach((v, j) => vectors.set(lib.filed[i + j].id, v));
      embedNeurons += batch.neurons;
    }
  } catch (e) {
    print(failure(e) + ' The links could not be compared, so there are no results.');
    return 1;
  }

  const results = new Map<string, Result[]>(MODELS.map((m) => [m, []]));
  const failures = new Map<string, number>();
  let stopped = '';
  // Every model sorts a link before the next link, so partial results stay comparable.
  sorting: for (const [index, { link, folderId, folders }] of tested.entries()) {
    const input = prompt(link, folders);
    for (const model of MODELS) {
      if ((failures.get(model) ?? 0) >= 3) continue;
      const base = { expected: folderId, folderId: null, confidence: 0, invalid: true };
      try {
        await sleep(GAP_MS);
        const reply = await patiently(sleep, () => client(model).chat({
          system: NUMBERED_SYSTEM, prompt: input.prompt, maxTokens: MAX_REPLY_TOKENS, timeoutMs: TIMEOUT_MS,
        }));
        const parsed = parseClassify(reply.text, input.folderIds);
        results.get(model)!.push(parsed
          ? { ...base, folderId: parsed.folder_id, confidence: parsed.confidence, invalid: false, neurons: reply.neurons }
          : { ...base, neurons: reply.neurons });
        failures.delete(model);
      } catch (e) {
        const code = e instanceof UpstreamError ? e.code : null;
        if (code === 'bad_output') {
          results.get(model)!.push({ ...base, neurons: estimateNeurons(model, estimateChars(NUMBERED_SYSTEM + input.prompt), MAX_REPLY_TOKENS) });
          continue;
        }
        if (code === null || code === 'quota' || code === 'busy') {
          stopped = failure(e);
          break sorting;
        }
        const failed = (failures.get(model) ?? 0) + 1;
        failures.set(model, failed);
        if (failed === 3) print(`${NAMES[model]} stopped answering, so it was left out from here on. ${failure(e)}`);
      }
    }
    if ((index + 1) % 10 === 0) print(`Sorted ${index + 1} of ${tested.length} links.`);
  }

  const voteTested = evenly(lib.filed, VOTE_LINKS);
  const perLink = embedNeurons / lib.filed.length;
  const vote = score(voteResults(lib.filed, voteTested, vectors, perLink));
  const smallVectors = new Map([...vectors].map(([id, v]) => [id, v.slice(0, SMALL_DIMS)]));
  const small = score(voteResults(lib.filed, voteTested, smallVectors, perLink));
  const models = MODELS.map((m) => ({ name: NAMES[m], s: score(results.get(m)!) }));
  const spent = embedNeurons + [...results.values()].flat().reduce((sum, r) => sum + r.neurons, 0);

  print('');
  if (stopped) print(`Stopped early. ${stopped} These are partial results.`);
  print(table([
    ...models.map((m) => ({ ...m, unusable: true })),
    { name: `Vote, ${SHARED_AI.embedDims} numbers`, s: vote, unusable: false },
    { name: `Vote, ${SMALL_DIMS} numbers`, s: small, unusable: false },
  ]));
  print('');
  print(`Moved means confidence ${AI_CONFIG.autoApplyConfidence} or more. Test links were taken evenly from your folders. About ${count(spent)} neurons used.`);
  for (const line of verdict(models, vote, small)) print(line);
  return 0;
}

function prompt(link: EvalLink, folders: FolderContext[]) {
  const { url, platform, title, note, caption } = link;
  return numberedPrompt({ url, platform, title, note, caption, folders });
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

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await run({
      args: process.argv.slice(2),
      env: process.env,
      readFile: (path) => readFile(path, 'utf8'),
      print: (line) => console.log(line),
      ask,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
  } catch (e) {
    console.log(failure(e));
    process.exitCode = 1;
  }
}
