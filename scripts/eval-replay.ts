// Tries a change to the Inbox card on a recorded baseline, without calling any
// model, and records the result in Phoenix beside it:
//   node scripts/eval-replay.ts <backup.json> <dev|test>
// Only the change differs between the two runs: the model's answers are reused.

import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SHARED_AI } from '../supabase/functions/_shared/config.ts';
import { namedFolders } from '../supabase/functions/_shared/vote.ts';
import { sampleLinks } from './ai-eval.ts';
import { NAME, phoenix, PHOENIX } from './eval-dataset.ts';
import { judge, post } from './eval-run.ts';

/** The change: a folder whose own name is written in the link goes first on the card. */
export function namedFirst(card: string[], text: string, folders: string[], max = SHARED_AI.maxChoices): string[] {
  const named = namedFolders([text], folders.map((path) => ({ id: path, path })));
  const isNew = (c: string) => c.startsWith('new: ');
  return [...[...new Set([...named, ...card.filter((c) => !isNew(c))])].slice(0, max), ...card.filter(isNew)];
}

async function main([file, split]: string[]): Promise<void> {
  if (!file || (split !== 'dev' && split !== 'test')) throw new Error('Usage: node scripts/eval-replay.ts <backup.json> <dev|test>');
  const folders = [...new Set(sampleLinks(JSON.parse(await readFile(file, 'utf8')), Infinity).flatMap((s) => s.folders).map((f) => f.path))];
  const found = (await phoenix(`/v1/datasets?name=${NAME}`)).data[0];
  const baseline = (await phoenix(`/v1/datasets/${found.id}/experiments`)).data
    .find((e: any) => e.name === `baseline-${split}` && e.successful_run_count === e.example_count);
  if (!baseline) throw new Error(`No finished baseline-${split}.`);
  const rows: any[] = await phoenix(`/v1/experiments/${baseline.id}/json`);
  const { examples, version_id } = (await phoenix(`/v1/datasets/${found.id}/examples?split=${split}`)).data;
  if (version_id !== baseline.dataset_version_id) throw new Error('The dataset changed since the baseline. Run the baseline again.');
  const nodes = new Set(examples.map((e: any) => e.node_id));

  const experiment = (await post(`/v1/datasets/${found.id}/experiments`, {
    name: `folder-name-first-${split}`, version_id, splits: [split],
    metadata: { change: 'a folder named in the link goes first on the card', replayOf: baseline.id },
  })).data;
  const totals = new Map<string, [before: number, after: number, of: number]>();
  let fixed = 0, broke = 0;
  for (const row of rows) {
    if (!nodes.has(row.example_id)) throw new Error('The baseline does not match the dataset.');
    const want = { case: row.reference_output.case, folderIds: row.reference_output.folders };
    const scores = (moved: string | null, card: string[]) => judge(want, {
      moved, card: card.map((c) => (c.startsWith('new: ') ? { folderId: null, newFolderPath: c } : { folderId: c, newFolderPath: null })),
    });
    const { moved, card } = row.output;
    const { title, note, caption, url } = row.input;
    const changed = moved ? card : namedFirst(card, [title, note, caption, url].filter(Boolean).join(' '), folders);
    const [before, after] = [scores(moved, card), scores(moved, changed)];
    if (after.correct > before.correct) fixed++;
    if (after.correct < before.correct) broke++;
    const now = new Date().toISOString();
    const run = (await post(`/v1/experiments/${experiment.id}/runs`, {
      dataset_example_id: row.example_id, repetition_number: 1, start_time: now, end_time: now, output: { moved, card: changed },
    })).data;
    for (const [name, value] of Object.entries(after)) {
      await post('/v1/experiment_evaluations', {
        experiment_run_id: run.id, name, annotator_kind: 'CODE', start_time: now, end_time: now,
        result: { score: value, label: value ? 'right' : 'wrong' },
      });
      const [b, a, of] = totals.get(name) ?? [0, 0, 0];
      totals.set(name, [b + before[name], a + value, of + 1]);
    }
  }
  for (const [name, [b, a, of]] of totals) console.log(`${name}: ${b} -> ${a} of ${of}`);
  console.log(`${split}: fixed ${fixed}, broke ${broke}.`);
  console.log(`${PHOENIX}/datasets/${found.id}/compare?experimentId=${encodeURIComponent(baseline.id)}&experimentId=${encodeURIComponent(experiment.id)}`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2)).catch((e) => { console.log(e.message); process.exitCode = 1; });
}
