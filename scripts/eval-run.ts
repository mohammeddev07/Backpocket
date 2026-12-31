// Runs today's sorting over the golden set and records it in Phoenix as an
// experiment:
//   node scripts/eval-run.ts <backup.json> [name]
// Uses the code that ships. The person's own rules are not applied. Makes one
// experiment for dev and one for test, so test can be left unread until needed.

import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { cloudflare, UpstreamError } from '../supabase/functions/_server/cloudflare.ts';
import { linkEmbedText, NUMBERED_SYSTEM, parseClassify, settleFolders } from '../supabase/functions/_shared/classify.ts';
import { SHARED_AI } from '../supabase/functions/_shared/config.ts';
import { folderChoices, namedFolders, neighbourVote } from '../supabase/functions/_shared/vote.ts';
import { library, nearest, patiently, prompt, sampleLinks } from './ai-eval.ts';
import { NAME, phoenix, PHOENIX } from './eval-dataset.ts';

const EMBED_BATCH = 50;
/** Cloudflare allows 300 text requests a minute. */
const GAP_MS = 210;

export interface Expected { case: string; folderIds: string[] }
export interface Sorted {
  /** The folder the vote moved the link to. */
  moved: string | null;
  /** What the Inbox card offers when it wasn't moved. */
  card: Array<{ folderId: string | null; newFolderPath: string | null }>;
}

/** The scores that apply to one link, 1 for right and 0 for wrong. */
export function judge({ case: how, folderIds }: Expected, { moved, card }: Sorted): Record<string, number> {
  const has = how === 'clear' || how === 'either';
  const onCard = card.some((c) => c.folderId && folderIds.includes(c.folderId));
  const offersNew = !moved && card.some((c) => c.newFolderPath);
  const right = has ? (moved ? folderIds.includes(moved) : onCard) : how === 'new' ? offersNew : !moved;
  return {
    correct: Number(right),
    ...(moved && { move_right: Number(folderIds.includes(moved)) }),
    ...(has && !moved && { card_has_it: Number(onCard) }),
    ...(how === 'new' && { new_folder_offered: Number(offersNew) }),
  };
}

export interface Deps {
  backup: unknown;
  dataset: string;
  name: string;
  accountId: string;
  token: string;
  fetchImpl?: typeof fetch;
  print: (line: string) => void;
  sleep: (ms: number) => Promise<unknown>;
}

export const post = (path: string, body: unknown) =>
  phoenix(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export async function run({ backup, dataset, name, accountId, token, fetchImpl, print, sleep }: Deps): Promise<void> {
  const found = (await phoenix(`/v1/datasets?name=${encodeURIComponent(dataset)}`)).data[0];
  if (!found) throw new Error('No dataset yet. Run scripts/eval-dataset.ts first.');

  const lib = library(backup);
  const samples = new Map(sampleLinks(backup, Infinity).map((s) => [s.link.id, s]));
  const client = cloudflare({ accountId, token, fetchImpl });
  const none = () => {};
  const embed = async (texts: string[]) => {
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += EMBED_BATCH) {
      await sleep(GAP_MS);
      out.push(...(await patiently(sleep, none, () => client.embed(texts.slice(i, i + EMBED_BATCH), SHARED_AI.timeoutsMs.chat))).vectors);
    }
    return out;
  };
  const byId = (ids: string[], vectors: number[][]) => new Map(ids.map((id, i) => [id, vectors[i]]));
  // Every link as filed now, for when it is a neighbour, and as first saved, for
  // when it is the one being sorted.
  const filed = byId(lib.filed.map((l) => l.id), await embed(lib.filed.map((l) => linkEmbedText(l))));
  const saved = byId([...samples.keys()], await embed([...samples.values()].map((s) => linkEmbedText(s.link))));
  const path = new Map([...samples.values()].flatMap((s) => s.folders).map((f) => [f.id, f.path]));

  for (const split of ['dev', 'test']) {
    const { examples, version_id } = (await phoenix(`/v1/datasets/${found.id}/examples?split=${split}`)).data;
    if (!examples.length) continue;
    const experiment = (await post(`/v1/datasets/${found.id}/experiments`, {
      name: `${name}-${split}`, version_id, splits: [split],
      metadata: { model: SHARED_AI.chatModel, embedModel: SHARED_AI.embedModel, vote: SHARED_AI.vote },
    })).data;
    const totals = new Map<string, [right: number, of: number]>();
    for (const example of examples) {
      const sample = samples.get(example.id);
      if (!sample) throw new Error('This backup is not the one the dataset was made from.');
      const start = new Date().toISOString();
      const near = nearest(lib.filed, sample.link, filed, saved);
      const moved = neighbourVote(near)?.folderId ?? null;
      let card: Sorted['card'] = [];
      // A moved link has no card, so the model is not needed to score it.
      if (!moved) {
        const input = prompt(sample.link, sample.folders);
        await sleep(GAP_MS);
        let answer = null;
        try {
          const reply = await patiently(sleep, none, () => client.chat({
            system: NUMBERED_SYSTEM, prompt: input.prompt, maxTokens: SHARED_AI.maxReplyTokens, timeoutMs: SHARED_AI.timeoutsMs.chat,
          }));
          const parsed = parseClassify(reply.text, input.folderIds);
          answer = parsed && settleFolders(parsed, sample.folders);
        } catch (e) {
          if (!(e instanceof UpstreamError) || e.code !== 'bad_output') throw e;
        }
        const { title, titleSource, note, caption, url } = sample.link;
        const named = namedFolders([titleSource === 'ai' ? null : title, note, caption, url], sample.folders);
        card = folderChoices(near, answer && { folderId: answer.folder_id, newFolderPath: answer.new_folder_path }, named);
      }
      const end = new Date().toISOString();
      const run = (await post(`/v1/experiments/${experiment.id}/runs`, {
        dataset_example_id: example.node_id, repetition_number: 1, start_time: start, end_time: end,
        output: {
          moved: moved && path.get(moved),
          card: card.map((c) => (c.folderId ? path.get(c.folderId) : `new: ${c.newFolderPath}`)),
        },
      })).data;
      for (const [score, value] of Object.entries(judge(example.output, { moved, card }))) {
        await post('/v1/experiment_evaluations', {
          experiment_run_id: run.id, name: score, annotator_kind: 'CODE', start_time: end, end_time: end,
          result: { score: value, label: value ? 'right' : 'wrong' },
        });
        const total = totals.get(score) ?? [0, 0];
        totals.set(score, [total[0] + value, total[1] + 1]);
      }
    }
    // Test is recorded but not shown, so it stays unread.
    if (split === 'dev') {
      for (const [score, [right, of]] of totals) print(`${score}: ${right} of ${of} (${Math.round((100 * right) / of)}%)`);
    }
    print(`Recorded ${examples.length} ${split} runs as ${name}-${split}.`);
  }
  print(`${PHOENIX}/datasets/${found.id}/experiments`);
}

async function main([file, name = 'baseline']: string[]): Promise<void> {
  const { CLOUDFLARE_ACCOUNT_ID: accountId, CLOUDFLARE_API_TOKEN: token } = process.env;
  if (!file) throw new Error('Usage: node scripts/eval-run.ts <backup.json> [name]');
  if (!accountId || !token) throw new Error('Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN first.');
  await run({
    backup: JSON.parse(await readFile(file, 'utf8')), dataset: NAME, name, accountId, token,
    print: (line) => console.log(line), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2)).catch((e) => { console.log(e.message); process.exitCode = 1; });
}
