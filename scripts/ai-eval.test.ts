// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SHARED_AI } from '../supabase/functions/_shared/config.ts';
import { run, sampleLinks, score, type Deps } from './ai-eval.ts';

const folder = (id: string, name: string, extra: object = {}) =>
  ({ id, parentId: null, name, isSystem: false, createdAt: 1, deletedAt: null, ...extra });
const link = (id: string, folderId: string, i: number, extra: object = {}) => ({
  id, folderId, url: `https://example.com/${id}`, platform: 'Link', title: `secret title ${id}`, titleSource: 'user',
  note: null, sharedText: null, tags: [], createdAt: i, deletedAt: null, ...extra,
});

/** Two filed folders of `per` links, one link in the Inbox, one deleted, one in a deleted folder. */
function backup(per = 6) {
  const links = [];
  for (let i = 0; i < per; i++) links.push(link('cook' + i, 'fc', i), link('gym' + i, 'fg', i));
  links.push(link('inbox', 'root', 1), link('gone', 'fc', 1, { deletedAt: 5 }), link('orphan', 'fd', 1));
  return {
    app: 'backpocket', schemaVersion: 2,
    folders: [
      folder('root', 'Inbox', { isSystem: true }), folder('fc', 'Secretcooking'),
      folder('fg', 'Secretgym', { parentId: 'fc' }), folder('fd', 'Dead', { deletedAt: 3 }),
    ],
    links, plans: [],
  };
}

describe('sampleLinks', () => {
  it('takes filed links only, evenly across folders', () => {
    const s = sampleLinks(backup(), 4);
    expect(s.map((x) => x.folderId).sort()).toEqual(['fc', 'fc', 'fg', 'fg']);
    expect(sampleLinks(backup(), 100)).toHaveLength(12);
    expect(sampleLinks(backup(), 100).map((x) => x.link.id)).not.toContain('inbox');
  });

  it('gives the same links each time, and a smaller sample is the start of a bigger one', () => {
    const ids = (n: number) => sampleLinks(backup(), n).map((x) => x.link.id);
    expect(ids(4)).toEqual(ids(8).slice(0, 4));
  });

  it("leaves the tested link out of its folder's examples", () => {
    for (const s of sampleLinks(backup(), 100)) {
      const examples = s.folders.flatMap((f) => f.examples);
      expect(examples).not.toContain(s.link.title);
      expect(s.folders.find((f) => f.id === s.folderId)!.examples).toHaveLength(3);
      expect(s.folders.map((f) => f.id).sort()).toEqual(['fc', 'fg']);
    }
    expect(sampleLinks(backup(), 1)[0].folders.find((f) => f.id === 'fg')!.path).toBe('Secretcooking › Secretgym');
  });

  it('leaves out a second copy of the same address, however it was shared', () => {
    const b = backup();
    b.links = [link('a', 'fc', 1), link('b', 'fc', 2, { url: 'https://www.example.com/a/?utm_source=x' })];
    const a = sampleLinks(b, 100).find((s) => s.link.id === 'a')!;
    expect(a.folders.find((f) => f.id === 'fc')!.examples).toEqual([]);
  });

  it("drops the AI's title from the tested link only, not from examples", () => {
    const b = backup();
    b.links = [link('a', 'fc', 1, { titleSource: 'ai' }), link('b', 'fc', 2, { titleSource: 'ai' })];
    const a = sampleLinks(b, 100).find((s) => s.link.id === 'a')!;
    expect(a.link.title).toBeNull();
    expect(a.folders.find((f) => f.id === 'fc')!.examples).toEqual(['secret title b']);
  });

  it('refuses a file that is not a backup', () => {
    expect(() => sampleLinks({ hello: 1 }, 5)).toThrow();
  });
});

describe('score', () => {
  const r = (folderId: string | null, extra: object = {}) => ({ expected: 'a', folderId, invalid: false, neurons: 2, ...extra });
  // a1 is a folder in a.
  const topOf = (id: string) => id[0];

  it('counts placed links, right and near ones, unusable replies and neurons', () => {
    const s = score([r('a'), r('b'), r('a1'), r(null), r('a', { invalid: true, neurons: 4 })], topOf);
    expect(s).toEqual({ total: 5, placed: 3, right: 1, near: 2, precision: 1 / 3, placedShare: 0.6, invalid: 1, neuronsPerLink: 2.4 });
  });

  it('has no precision without moves', () => {
    expect(score([]).precision).toBeNull();
  });
});

const TOKEN = 'tok-SECRET';
const ACCOUNT = 'acct-SECRET';

function fake(o: {
  args?: string[]; answer?: string; env?: Record<string, string>; file?: string;
  chat?: (model: string, folderNo: number, n: number) => Response | null;
  vector?: (text: string) => number;
} = {}) {
  const out: string[] = [];
  const requests: Array<{ url: string; body: any }> = [];
  const waits: number[] = [];
  const files: Record<string, string> = {};
  let chats = 0;
  let asked = 0;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    requests.push({ url, body });
    if (body.input) {
      const data = (body.input as string[]).map((t) => {
        const v = new Array(SHARED_AI.embedDims).fill(0);
        v[o.vector?.(t) ?? (/example\.com\/cook/.test(t) ? 0 : 1)] = 1;
        return { embedding: v };
      });
      return Response.json({ success: true, result: { data } });
    }
    const prompt = body.messages[1].content as string;
    // The right answer: the number of the folder named after the link's address.
    const name = /url: https:\/\/example\.com\/cook/.test(prompt) ? 'Secretcooking' : 'Secretcooking › Secretgym';
    const no = Number(prompt.match(new RegExp(`- (\\d+) \\| ${name}(?: \\||\\n)`))?.[1]);
    const model = url.split('/ai/run/')[1];
    return o.chat?.(model, no, ++chats) ?? reply({ folder_id: no, confidence: 0.95 });
  }) as typeof fetch;
  const deps: Deps = {
    args: o.args ?? ['backup.json'],
    env: o.env ?? { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: TOKEN },
    readFile: async () => o.file ?? JSON.stringify(backup(12)),
    writeFile: async (path, text) => { files[path] = text; },
    print: (line) => { out.push(line); },
    ask: async () => { asked++; return o.answer ?? 'yes'; },
    fetchImpl,
    sleep: async (ms) => { waits.push(ms); },
  };
  return { deps, out, requests, waits, files, text: () => out.join('\n'), asked: () => asked };
}

/** Places every link on its own, so that no vote is clear. */
const alone = () => {
  const seen = new Map<string, number>();
  return (text: string) => seen.get(text) ?? seen.set(text, seen.size).size - 1;
};
const reply = (json: unknown) => Response.json({ success: true, result: { response: JSON.stringify(json) } });
const failure = (status: number, code: number) => Response.json({ success: false, errors: [{ code, message: 'secret' }] }, { status });
const LEAKS = /secret|example\.com/i;

describe('run', () => {
  it('says what it will send and sends nothing without a yes', async () => {
    const f = fake({ answer: 'y' });
    await run(f.deps);
    expect(f.requests).toHaveLength(0);
    expect(f.asked()).toBe(1);
    expect(f.text()).toMatch(/24 links/);
    expect(f.text()).toMatch(/neurons/);
    expect(f.text()).toMatch(/title.*note.*folder names/is);
    expect(f.text()).toMatch(/Nothing was sent/);
  });

  it('prints one table and a verdict, and no link text or secrets', async () => {
    const f = fake();
    expect(await run(f.deps)).toBe(0);
    const t = f.text();
    for (const row of ['Granite 4.0 micro', 'Llama 3.1 8B', 'GLM 4.7 Flash', 'Vote, 768', 'Vote, 256']) expect(t).toContain(row);
    expect(t).toMatch(/100% \(24 of 24\)/);
    expect(t).toMatch(/The vote was right on 100% \(24 of 24\) moves, which meets the 90% bar/);
    // The vote moved them all, so there was nothing left to suggest.
    expect(t).toMatch(/not enough suggestions to choose a model/);
    expect(t).toMatch(/spread evenly over folders, so everyday results can differ/);
    expect(t).toMatch(/256.*good enough/);
    expect(t).not.toMatch(LEAKS);
    expect(f.requests.filter((r) => r.body.messages)).toHaveLength(72);
  });

  it('says when the vote is below 90%', async () => {
    // Four groups that look alike, each with five links of one folder and a stray of the other.
    const group = (kind: string, i: number) => (kind === 'gym'
      ? (i < 5 ? 0 : i < 10 ? 1 : i - 8) : (i < 2 ? i : i < 7 ? 2 : 3));
    const f = fake({ vector: (t) => { const [, kind, i] = t.match(/example\.com\/(cook|gym)(\d+)/)!; return group(kind, Number(i)); } });
    await run(f.deps);
    expect(f.text()).toMatch(/The vote was right on 83% \(20 of 24\) moves, which is below the 90% bar/);
  });

  it('shows how often a wrong folder is at least a neighbour of the right one', async () => {
    const f = fake({ chat: (_m, no) => reply({ folder_id: no === 1 ? 2 : 1, confidence: 0.9 }) });
    await run(f.deps);
    expect(f.text()).toMatch(/Granite 4\.0 micro\s+24\s+100%\s+0% \(0 of 24\)\s+100%/);
    expect(f.text()).toMatch(/Closest \+ Granite 4\.0 micro\s+24\s+0%\s+none/);
  });

  it('picks the cheapest model that suggests about as well as the best, only on links the vote leaves', async () => {
    const wrongOn = (some: (n: number) => boolean) => {
      let n = 0;
      return fake({ vector: alone(), chat: (m, no) => (m.includes('granite') && some(n++) ? reply({ folder_id: no === 1 ? 2 : 1, confidence: 1 }) : null) });
    };
    const one = wrongOn((n) => n === 0);
    await run(one.deps);
    expect(one.text()).toMatch(/for up to 100% of the links\. Cheapest within 5 points: 3 with Granite 4\.0 micro, 95%/);
    const half = wrongOn((n) => n % 2 === 0);
    await run(half.deps);
    expect(half.text()).toMatch(/Cheapest within 5 points: 3 with Llama 3\.1 8B, 100%/);
  });

  it('counts an unusable reply as not placed when it is combined with the closest saves', async () => {
    let n = 0;
    const f = fake({ chat: (m) => (m.includes('granite') && n++ % 2 ? Response.json({ success: true, result: { response: 'secret prose' } }) : null) });
    await run(f.deps);
    expect(f.text()).toMatch(/Closest \+ Granite 4\.0 micro\s+24\s+50%\s+100% \(12 of 12\)\s+100%\s+12/);
  });

  it('counts the card as right when any of its folders is', async () => {
    // Granite is always wrong. Links come in pairs that look alike, too few for a vote.
    const f = fake({
      vector: (t) => { const [, kind, i] = t.match(/example\.com\/(cook|gym)(\d+)/)!; return Math.floor(Number(i) / 2) + (kind === 'cook' ? 0 : 20); },
      chat: (m, no) => (m.includes('granite') ? reply({ folder_id: no === 1 ? 2 : 1, confidence: 1 }) : null),
    });
    await run(f.deps);
    expect(f.text()).toMatch(/\n3 with Granite 4\.0 micro\s+24\s+100%\s+100% \(24 of 24\)/);
    expect(f.text()).toMatch(/\nGranite 4\.0 micro\s+24\s+100%\s+0% \(0 of 24\)/);
  });

  it('counts a suggestion whatever confidence the model claims', async () => {
    const f = fake({ chat: (_m, no) => reply({ folder_id: no, confidence: 0.1 }) });
    await run(f.deps);
    expect(f.text()).toMatch(/Granite 4\.0 micro\s+24\s+100%\s+100% \(24 of 24\)/);
  });

  it('saves the answers as ids and numbers only', async () => {
    const f = fake();
    await run(f.deps);
    const text = f.files['ai-eval-answers.json'];
    expect(text).not.toMatch(LEAKS);
    const { folders, links } = JSON.parse(text);
    expect(folders).toContainEqual({ id: 'fg', parentId: 'fc' });
    expect(links).toHaveLength(24);
    expect(links[0].near).toHaveLength(8);
    expect(links[0].models['Llama 3.1 8B']).toEqual([links[0].folderId, 0.95, false]);
  });

  it('keeps the results when the answers cannot be saved', async () => {
    const f = fake();
    f.deps.writeFile = async () => { throw new Error('secret path'); };
    expect(await run(f.deps)).toBe(0);
    expect(f.text()).toMatch(/Could not save the answers/);
    expect(f.text()).not.toMatch(LEAKS);
  });

  it('counts new folders, with the right one hidden and with it there', async () => {
    const b = backup(12);
    b.folders.push(folder('fw', 'Secretwork'));
    let there = 0;
    const f = fake({
      file: JSON.stringify(b),
      vector: alone(),
      // One needless new folder. With the right one hidden, `no` is not a number.
      chat: (m, no) => (!no || (m.includes('granite') && there++ === 0)
        ? reply({ folder_id: 1, fits: false, new_folder_path: 'Secretnew', confidence: 0.9 }) : null),
    });
    await run(f.deps);
    expect(f.text()).toMatch(/hidden, the card offers a new one for 100% \(24 of 24\)/);
    expect(f.text()).toMatch(/there, the card adds a new one for 4% \(1 of 24\)/);
    expect(f.text()).not.toMatch(LEAKS);
    expect(f.requests.filter((r) => r.body.messages)).toHaveLength(96);
    expect(f.requests.at(-1)!.body.messages[1].content).not.toMatch(/Secretcooking|Secretgym/);
  });

  it('counts prose as unusable', async () => {
    const f = fake({ chat: () => Response.json({ success: true, result: { response: 'secret prose' } }) });
    await run(f.deps);
    expect(f.text()).toMatch(/Granite 4\.0 micro\s+24\s+0%\s+none\s+-\s+24\s+0/);
    expect(f.text()).not.toMatch(LEAKS);
  });

  it('waits and tries again when Cloudflare is busy', async () => {
    const f = fake({ chat: (_m, _no, n) => (n === 1 ? failure(429, 3040) : null) });
    await run(f.deps);
    expect(f.waits).toContain(5000);
    expect(f.text()).toMatch(/100% \(24 of 24\)/);
  });

  it('keeps under 300 requests a minute', async () => {
    const f = fake();
    await run(f.deps);
    expect(f.waits.filter((ms) => ms >= 200).length).toBeGreaterThanOrEqual(72);
  });

  it('stops at the daily allowance and prints what it has', async () => {
    const f = fake({ chat: (_m, _no, n) => (n > 9 ? failure(429, 3036) : null) });
    expect(await run(f.deps)).toBe(0);
    expect(f.requests.filter((r) => r.body.messages)).toHaveLength(10);
    expect(f.text()).toMatch(/daily allowance/);
    expect(f.text()).toMatch(/partial/);
    expect(Object.keys(f.files)).toEqual(['ai-eval-partial.json']); // a complete run's answers stay
    expect(f.text()).toMatch(/100% \(3 of 3\)/);
    expect(f.text()).not.toMatch(LEAKS);
  });

  it('decides nothing after stopping at the daily allowance', async () => {
    for (const after of [0, 9, 69]) {
      const f = fake({ chat: (_m, _no, n) => (n > after ? failure(429, 3036) : null) });
      await run(f.deps);
      expect(f.text()).toMatch(/nothing is decided/);
      expect(f.text()).not.toMatch(/the card offers|90% bar|good enough|keep halfvec/);
      expect(f.text()).toContain('Vote, 256');
    }
  });

  it('drops a model that keeps failing, shows the failures and never picks it', async () => {
    // The dropped model is the cheapest and was right until it stopped.
    let granite = 0;
    const f = fake({ file: JSON.stringify(backup(20)), vector: alone(), chat: (m) => (m.includes('granite') && ++granite > 25 ? failure(400, 5006) : null) });
    await run(f.deps);
    expect(f.text()).toMatch(/Granite 4\.0 micro stopped answering/);
    expect(f.text()).toMatch(/Granite 4\.0 micro \(left out\)\s+25\s+100%\s+100% \(25 of 25\)\s+100%\s+0\s+3 /);
    expect(f.text()).toMatch(/Cheapest within 5 points: 3 with Llama 3\.1 8B, 100%/);
  });

  it('counts a single failed call without dropping the model', async () => {
    const f = fake({ chat: (_m, _no, n) => (n >= 2 && n <= 5 ? failure(500, 5006) : null) });
    await run(f.deps);
    expect(f.text()).toMatch(/Llama 3\.1 8B\s+23\s+100%\s+100% \(23 of 23\)\s+100%\s+0\s+1 /);
  });

  it('counts retried calls in the neurons used', async () => {
    const used = async (busy: boolean) => {
      const f = fake({ chat: (_m, _no, n) => (busy && n <= 3 ? failure(429, 3040) : null) });
      await run(f.deps);
      return Number(f.text().match(/About ([\d,]+) neurons used/)![1].replace(/,/g, ''));
    };
    expect(await used(true)).toBeGreaterThan(await used(false));
  });

  it('never lets the vote count the tested link itself', async () => {
    // Three a folder: two neighbours are not enough, three with itself would be.
    const f = fake({ file: JSON.stringify(backup(3)) });
    await run(f.deps);
    expect(f.text()).toMatch(/Vote, 768 numbers\s+6\s+0%\s+none/);
  });

  it('decides no size when 256 numbers give too few moves', async () => {
    // Only the first four links a folder differ within the first 256 numbers.
    const f = fake({
      file: JSON.stringify(backup(12)),
      vector: (t) => {
        const [, kind, i] = t.match(/example\.com\/(cook|gym)(\d+)/)!;
        return (Number(i) < 4 ? 0 : 300) + (kind === 'cook' ? 0 : 1);
      },
    });
    await run(f.deps);
    expect(f.text()).toMatch(/Vote, 256 numbers\s+24\s+33%/);
    expect(f.text()).toMatch(/Not enough moves to decide between 256 and 768/);
    expect(f.text()).not.toMatch(/good enough|keep halfvec/);
  });

  it('gives the model the titles the app would, and embeds the tested link as first saved', async () => {
    const b = backup();
    b.links = [
      link('cook1', 'fc', 1, { titleSource: 'oembed', title: 'fetched words' }),
      link('cook2', 'fc', 2, { title: 'typed words' }),
      link('cook3', 'fc', 3, { titleSource: 'ai', title: 'invented words', tags: ['madeup'] }),
    ];
    const f = fake({ file: JSON.stringify(b) });
    await run(f.deps);
    const sent = (id: string) => f.requests.map((r) => r.body.messages?.[1].content as string | undefined)
      .find((p) => p?.includes(`url: https://example.com/${id}\n`))!;
    expect(sent('cook1')).toContain('video title: fetched words');
    expect(sent('cook1')).not.toContain('title the user gave');
    expect(sent('cook2')).toContain('title the user gave: typed words');
    expect(sent('cook3')).not.toMatch(/(video title|title the user gave):/);
    expect(sent('cook1')).toContain('invented words');
    const embedded = f.requests.flatMap((r) => r.body.input ?? []).filter((t: string) => t.includes('/cook3'));
    expect(embedded).toHaveLength(2);
    expect(embedded.filter((t: string) => /invented|madeup/.test(t))).toHaveLength(1);
  });

  it('stops with a plain sentence when the token is refused', async () => {
    const f = fake();
    f.deps.fetchImpl = (async () => failure(401, 10000)) as typeof fetch;
    expect(await run(f.deps)).toBe(1);
    expect(f.text()).toMatch(/Workers AI is not set up/);
    expect(f.text()).not.toMatch(LEAKS);
  });

  it('takes the token and account id from the environment only', async () => {
    const missing = fake({ env: {} });
    expect(await run(missing.deps)).toBe(1);
    expect(missing.text()).toMatch(/Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN/);
    const arg = fake({ args: ['backup.json', '--token', 'secret'] });
    expect(await run(arg.deps)).toBe(1);
    expect(arg.text()).toMatch(/Usage:/);
    expect(arg.text()).not.toMatch(LEAKS);
    expect(missing.requests.length + arg.requests.length).toBe(0);
  });

  it('never prints what is in a broken file', async () => {
    const f = fake({ file: 'secret title {' });
    expect(await run(f.deps)).toBe(1);
    expect(f.text()).not.toMatch(LEAKS);
  });

  it('takes --links, and lowers it to stay within the free neurons', async () => {
    const few = fake({ args: ['--links', '4', 'backup.json'] });
    await run(few.deps);
    expect(few.requests.filter((r) => r.body.messages)).toHaveLength(12);

    const big = backup();
    big.links = [];
    for (let i = 0; i < 1500; i++) big.links.push(link('cook' + i, 'fc', i), link('gym' + i, 'fg', i));
    const f = fake({ args: ['backup.json', '--links', '3000'], answer: 'no', file: JSON.stringify(big) });
    await run(f.deps);
    expect(f.text()).toMatch(/more than the free 10,000 neurons/);
    const estimate = Number(f.text().match(/about ([\d,]+) neurons/)![1].replace(/,/g, ''));
    expect(estimate).toBeLessThanOrEqual(10_000);
  });
});

/** Runs a script with plain node; both of these are expected to fail. */
function node(file: string, ...flags: string[]) {
  const script = fileURLToPath(new URL(file, import.meta.url));
  try {
    execFileSync(process.execPath, [...flags, script], { encoding: 'utf8', env: {}, stdio: 'pipe' });
  } catch (e) {
    return e as { status: number; stdout: string };
  }
  throw new Error('should have failed');
}

it('loads with plain node, directly and through the launcher', () => {
  for (const file of ['./ai-eval.ts', './ai-eval.mjs']) {
    expect(node(file)).toMatchObject({ status: 1, stdout: expect.stringMatching(/Usage:/) });
  }
});

it('says plainly when this node cannot run TypeScript', () => {
  const r = node('./ai-eval.mjs', '--no-experimental-strip-types');
  expect(r.status).toBe(1);
  expect(r.stdout).toMatch(/needs Node 22\.18 or newer/);
});
