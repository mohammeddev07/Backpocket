// Loads the hand-labelled golden set into Phoenix on this computer:
//   node scripts/eval-dataset.ts <backup.json> <labels.csv>
// The labelling rule is docs/eval/labelling-rule.md. Prints row numbers and
// counts only. Rows that break the rule are left out, never corrected.

import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { textHash } from '../supabase/functions/_shared/prompts.ts';
import { sampleLinks } from './ai-eval.ts';

/** Local only: the examples are a person's own links. */
export const PHOENIX = 'http://127.0.0.1:6006';
export const NAME = 'backpocket-folder-sorting';
const COLUMNS = ['no', 'site', 'title', 'note', 'caption', 'url', 'expected', 'also_ok', 'case', 'why'];
const CASES = ['clear', 'either', 'new', 'unclear'];
/** Of every 10 links, this many are kept for the test part. */
const TEST_TENTHS = 3;

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const s = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (s[i + 1] === '"') cell += s[++i];
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell || row.length) rows.push([...row, cell]);
  return rows;
}

export interface Example {
  id: string;
  input: Record<string, string | null>;
  output: { case: string; folderIds: string[]; folders: string[] };
  metadata: { row: number; why: string };
  split: 'dev' | 'test';
}

export function goldenSet(backup: unknown, csv: string): { examples: Example[]; problems: string[] } {
  const samples = sampleLinks(backup, Infinity);
  const links = new Map(samples.map((s) => [s.link.id, s.link]));
  const folders = new Map(samples.flatMap((s) => s.folders).map((f) => [f.id, f.path]));
  /** By full path, or by the folder's own name where only one folder has it. */
  const find = (name: string) => {
    const want = name.toLowerCase();
    const all = [...folders];
    const exact = all.filter(([, path]) => path.toLowerCase() === want);
    const found = exact.length ? exact : all.filter(([, path]) => path.split(' › ').pop()!.toLowerCase() === want);
    return found.length === 1 ? found[0] : null;
  };

  const [header, ...rows] = parseCsv(csv);
  // The id column is read by position: a spreadsheet may rename its heading.
  if (!header || COLUMNS.some((c, i) => header[i] !== c)) throw new Error('not a label sheet');
  const examples: Example[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const cells of rows) {
    const [no, , , , , , expected = '', alsoOk = '', kind = '', why = '', id = ''] = cells.map((c) => c.trim());
    const skip = (reason: string) => problems.push(`Row ${no}: ${reason}`);
    const link = links.get(id);
    const how = kind.toLowerCase();
    const names = [expected, ...alsoOk.split(';').map((n) => n.trim())].filter(Boolean);
    if (!link) skip('the link is not in this backup');
    else if (seen.has(id)) skip('the link appears twice');
    else if (!CASES.includes(how)) skip('case must be clear, either, new or unclear');
    else if ((how === 'new' || how === 'unclear') && names.length) skip(`${how} must have no folder`);
    else if ((how === 'clear' || how === 'either') && !expected) skip(`${how} needs an expected folder`);
    else if (how === 'clear' && alsoOk) skip('clear must have nothing in also_ok');
    else if (how === 'either' && names.length < 2) skip('either needs a folder in also_ok');
    else if (names.some((n) => !find(n))) skip('a folder name matches no single folder');
    else {
      seen.add(id);
      const chosen = names.map((n) => find(n)!);
      const { url, platform, title, titleSource, note, caption } = link;
      examples.push({
        id,
        input: { url, platform, title, titleSource, note, caption },
        output: { case: how, folderIds: chosen.map(([f]) => f), folders: chosen.map(([, path]) => path) },
        metadata: { row: Number(no), why },
        // By the id, so a link stays in its part when others are added.
        split: parseInt(textHash(id).slice(0, 8), 16) % 10 < TEST_TENTHS ? 'test' : 'dev',
      });
    }
  }
  return { examples, problems };
}

export async function phoenix(path: string, init?: RequestInit): Promise<any> {
  const res = await fetch(PHOENIX + path, init);
  if (!res.ok) throw new Error(`Phoenix answered ${res.status}: ${await res.text()}`);
  return res.json();
}

async function main(args: string[]): Promise<void> {
  if (args.length !== 2) throw new Error('Usage: node scripts/eval-dataset.ts <backup.json> <labels.csv>');
  const [backup, csv] = await Promise.all(args.map((path) => readFile(path, 'utf8')));
  const { examples, problems } = goldenSet(JSON.parse(backup), csv);
  problems.forEach((p) => console.log(p));
  if (!examples.length) throw new Error('No row could be used.');
  const exists = (await phoenix(`/v1/datasets?name=${NAME}`)).data.length > 0;
  const { data } = await phoenix('/v1/datasets/upload?sync=true', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      // "update" matches examples by id and records the change as a new version.
      action: exists ? 'update' : 'create',
      name: NAME,
      description: 'Hand-labelled links and the folders that are right for them. Rule: docs/eval/labelling-rule.md, version 1.',
      inputs: examples.map((e) => e.input),
      outputs: examples.map((e) => e.output),
      metadata: examples.map((e) => e.metadata),
      splits: examples.map((e) => e.split),
      example_ids: examples.map((e) => e.id),
    }),
  });
  const test = examples.filter((e) => e.split === 'test').length;
  console.log(`Loaded ${examples.length} examples (${examples.length - test} dev, ${test} test), left out ${problems.length}.`);
  console.log(`${PHOENIX}/datasets/${data.dataset_id}/examples`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2)).catch((e) => { console.log(e.message); process.exitCode = 1; });
}
