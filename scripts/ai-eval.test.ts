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
  const r = (folderId: string | null, confidence: number, extra: object = {}) =>
    ({ expected: 'a', folderId, confidence, invalid: false, neurons: 2, ...extra });

  it('counts confident moves, right ones, unusable replies and neurons', () => {
    const s = score([r('a', 0.8), r('b', 0.9), r('a', 0.79), r(null, 1), r('a', 1, { invalid: true, neurons: 4 })]);
    expect(s).toEqual({ total: 5, moved: 2, right: 1, precision: 0.5, movedShare: 0.4, invalid: 1, neuronsPerLink: 2.4 });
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
    const no = Number(prompt.match(new RegExp(`- (\\d+) \\| ${name}(?: \\||\\n)`))![1]);
    const model = url.split('/ai/run/')[1];
    return o.chat?.(model, no, ++chats) ?? reply({ folder_id: no, confidence: 0.95 });
  }) as typeof fetch;
  const deps: Deps = {
    args: o.args ?? ['backup.json'],
    env: o.env ?? { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: TOKEN },
    readFile: async () => o.file ?? JSON.stringify(backup(12)),
    print: (line) => { out.push(line); },
    ask: async () => { asked++; return o.answer ?? 'yes'; },
    fetchImpl,
    sleep: async (ms) => { waits.push(ms); },
  };
  return { deps, out, requests, waits, text: () => out.join('\n'), asked: () => asked };
}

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
    expect(t).toMatch(/Pick Granite 4\.0 micro/);
    expect(t).toMatch(/spread evenly over folders, so everyday results can differ/);
    expect(t).toMatch(/256.*good enough/);
    expect(t).not.toMatch(LEAKS);
    expect(f.requests.filter((r) => r.body.messages)).toHaveLength(72);
  });

  it('says to stop when no model reaches 90%', async () => {
    const f = fake({ chat: (_m, no) => reply({ folder_id: no === 1 ? 2 : 1, confidence: 0.9 }) });
    await run(f.deps);
    expect(f.text()).toMatch(/No model reached 90%/);
    expect(f.text()).toMatch(/0% \(0 of 24\)/);
  });

  it('counts prose as unusable', async () => {
    const f = fake({ chat: () => Response.json({ success: true, result: { response: 'secret prose' } }) });
    await run(f.deps);
    expect(f.text()).toMatch(/Granite 4\.0 micro\s+24\s+0%\s+no moves\s+24\s+0/);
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
    expect(f.text()).toMatch(/100% \(3 of 3\)/);
    expect(f.text()).not.toMatch(LEAKS);
  });

  it('decides nothing after stopping at the daily allowance', async () => {
    for (const after of [0, 9, 69]) {
      const f = fake({ chat: (_m, _no, n) => (n > after ? failure(429, 3036) : null) });
      await run(f.deps);
      expect(f.text()).toMatch(/nothing is decided/);
      expect(f.text()).not.toMatch(/Pick |No model reached|good enough|keep halfvec/);
      expect(f.text()).toContain('Vote, 256');
    }
  });

  it('does not pick a model on one confident move', async () => {
    const f = fake({ chat: (m, no, n) => reply({ folder_id: no, confidence: m.includes('granite') && n === 1 ? 0.95 : 0.5 }) });
    await run(f.deps);
    expect(f.text()).toMatch(/100% \(1 of 1\)/);
    expect(f.text()).toMatch(/not enough to choose a model/);
    expect(f.text()).not.toMatch(/Pick |No model reached/);
  });

  it('does not say all failed while one has too few moves', async () => {
    const f = fake({ chat: (m, no) => reply({ folder_id: no === 1 ? 2 : 1, confidence: m.includes('llama') ? 0.5 : 0.9 }) });
    await run(f.deps);
    expect(f.text()).toMatch(/not enough to choose a model/);
  });

  it('drops a model that keeps failing, shows the failures and never picks it', async () => {
    // The dropped model is the cheapest and was right until it stopped.
    let granite = 0;
    const f = fake({ file: JSON.stringify(backup(20)), chat: (m) => (m.includes('granite') && ++granite > 25 ? failure(400, 5006) : null) });
    await run(f.deps);
    expect(f.text()).toMatch(/Granite 4\.0 micro stopped answering/);
    expect(f.text()).toMatch(/Granite 4\.0 micro \(left out\)\s+25\s+100%\s+100% \(25 of 25\)\s+0\s+3 /);
    expect(f.text()).toMatch(/Pick Llama 3\.1 8B/);
    expect(f.text()).toMatch(/Granite 4\.0 micro is cheaper but was left out/);
  });

  it('says when a cheaper model made too few moves to judge, but not when it was judged and failed', async () => {
    const pick = async (granite: (no: number) => unknown) => {
      const f = fake({ chat: (m, no) => (m.includes('granite') ? reply(granite(no)) : null) });
      await run(f.deps);
      expect(f.text()).toMatch(/Pick Llama 3\.1 8B/);
      return f.text();
    };
    expect(await pick((no) => ({ folder_id: no, confidence: 0.5 }))).toMatch(/Granite 4\.0 micro is cheaper but made too few confident moves \(0\)/);
    expect(await pick((no) => ({ folder_id: no === 1 ? 2 : 1, confidence: 0.9 }))).not.toMatch(/is cheaper/);
  });

  it('counts a single failed call without dropping the model', async () => {
    const f = fake({ chat: (_m, _no, n) => (n >= 2 && n <= 5 ? failure(500, 5006) : null) });
    await run(f.deps);
    expect(f.text()).toMatch(/Llama 3\.1 8B\s+23\s+100%\s+100% \(23 of 23\)\s+0\s+1 /);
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
    expect(f.text()).toMatch(/Vote, 768 numbers\s+6\s+0%\s+no moves/);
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
    expect(f.text()).toMatch(/Not enough confident moves to decide between 256 and 768/);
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
