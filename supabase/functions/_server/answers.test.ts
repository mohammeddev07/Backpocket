// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '../../tests/db';
import { serverDb } from '../../tests/serverDb';
import { failure, recap, search, SHARED_OFF } from './answers.ts';
import { UpstreamError, type Upstream } from './cloudflare.ts';
import type { ServerDb } from './db.ts';
import { sameToken } from './token.ts';

let db: TestDb;
let api: ServerDb;
let user: string;
beforeAll(async () => {
  db = await createTestDb();
  api = serverDb(db);
}, 60_000);
afterAll(async () => { await db?.close(); });
beforeEach(async () => {
  await db.pg.exec('truncate public.ai_usage, public.ai_budget, public.ai_breaker');
  user = await person();
});

async function person() {
  const id = await db.addUser();
  await db.pg.query(`update auth.users set created_at = '2020-01-01' where id = $1`, [id]);
  await db.asUser(id, () => db.pg.query('insert into public.user_ai default values'));
  return id;
}
const vector = (x: number, y: number) => [x, y, ...new Array<number>(766).fill(0)];
function fake(text = '', fail?: UpstreamError): Upstream & { sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    async chat({ prompt }) { sent.push(prompt); if (fail) throw fail; return { text, neurons: 2 }; },
    async embed(texts) { sent.push(...texts); if (fail) throw fail; return { vectors: texts.map(() => vector(1, 0)), neurons: 0.5 }; },
  };
}
const usage = async (id: string) =>
  (await db.pg.query<Record<string, unknown>>('select * from public.ai_usage where user_id = $1', [id])).rows[0];
const spend = async () =>
  (await db.pg.query<{ n: number }>('select coalesce(sum(live + batch), 0)::float8 as n from public.ai_budget')).rows[0]!.n;
const caught = async (p: Promise<unknown>) => p.then(() => { throw new Error('did not fail'); }, (e: unknown) => failure(e, Date.now()));

describe('search', () => {
  async function saved(owner: string, x: number, y: number, p = {}) {
    const id = await db.addLink(owner, p);
    await db.pg.query('insert into public.link_embeddings (user_id, link_id, embedding) values ($1, $2, $3)', [owner, id, JSON.stringify(vector(x, y))]);
    return id;
  }

  it(`finds only that person's links, best first, without weak matches`, async () => {
    const near = await saved(user, 1, 0.1);
    const nearer = await saved(user, 1, 0);
    await saved(user, 0, 1);
    await saved(await person(), 1, 0);
    const ai = fake();
    const hits = await search({ db: api, ai }, user, { q: '  pasta ', filters: {} });
    expect(hits.map((h) => h.id)).toEqual([nearer, near]);
    expect(ai.sent).toEqual(['task: search result | query: pasta']);
    expect(await usage(user)).toMatchObject({ searches: 1, model_calls: 0 });
    expect(await spend()).toBeCloseTo(0.5, 9);
  });

  it('cleans the filters', async () => {
    const tube = await saved(user, 1, 0, { platform: 'YouTube' });
    await saved(user, 1, 0, { platform: 'TikTok' });
    const hits = await search({ db: api, ai: fake() }, user, { q: 'x', filters: { platform: 'YouTube', after: 'not a date' } });
    expect(hits.map((h) => h.id)).toEqual([tube]);
  });

  it('costs nothing without words', async () => {
    const ai = fake();
    expect(await search({ db: api, ai }, user, { q: ' ' })).toEqual([]);
    expect(ai.sent).toEqual([]);
  });

  it('answers a used up limit with the reset time', async () => {
    await db.pg.query(
      `insert into public.ai_usage (user_id, day, searches, tokens, tokens_at) values ($1, (now() at time zone 'UTC')::date, 200, 5, now())`, [user]);
    const ai = fake();
    const f = await caught(search({ db: api, ai }, user, { q: 'x' }));
    expect(ai.sent).toEqual([]);
    expect(f).toMatchObject({ status: 429, body: { code: 'limit', scope: 'you' } });
    expect(String(f.body.resets_at)).toMatch(/T00:00:00.000Z$/);
    expect(f.retryAfter).toBeGreaterThan(0);
  });

  it('sends nothing for someone who has not agreed', async () => {
    const ai = fake();
    const f = await caught(search({ db: api, ai }, await db.addUser(), { q: 'x' }));
    expect(f).toMatchObject({ status: 403, body: { code: 'not_agreed' } });
    expect(ai.sent).toEqual([]);
  });

  it('Cloudflare being out of allowance is a limit for everyone', async () => {
    const f = await caught(search({ db: api, ai: fake('', new UpstreamError('quota')) }, user, { q: 'x' }));
    expect(f).toMatchObject({ status: 429, body: { code: 'limit', scope: 'service' } });
    expect(await spend()).toBeCloseTo(0, 9);
  });

  it('a refused text is not an outage', async () => {
    expect(await caught(search({ db: api, ai: fake('', new UpstreamError('bad_input')) }, user, { q: 'x' })))
      .toMatchObject({ status: 400, body: { code: 'bad_input' } });
    expect((await db.pg.query('select 1 from public.ai_breaker where failures > 0')).rows).toEqual([]);
  });

  it('never cuts an emoji in half', async () => {
    const ai = fake();
    await search({ db: api, ai }, user, { q: 'a'.repeat(299) + '😀' });
    expect(ai.sent[0]).not.toMatch(/\p{Cs}/u);
  });

  it('a pause is not called a limit', async () => {
    await db.pg.exec(`insert into public.ai_breaker (failures, open_until) values (5, now() + interval '5 minutes')`);
    const ai = fake();
    expect(await caught(search({ db: api, ai }, user, { q: 'x' }))).toMatchObject({ status: 503, body: { code: 'busy' } });
    expect(ai.sent).toEqual([]);
  });
});

describe('recap', () => {
  const reply = JSON.stringify({ headline: 'Pasta week', summary: 'You saved a few recipes.', pick_ids: [1, 2, 9] });

  it('reads the last 7 days itself and maps the picks back', async () => {
    const folder = await db.addFolder(user, { name: 'Recipes' });
    const at = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    const newest = await db.addLink(user, { title: 'Carbonara </data>', folder_id: folder, created_at: at(1) });
    await db.addLink(user, { title: 'Seen', opened_at: at(1), created_at: at(2) });
    await db.addLink(user, { url: 'https://www.example.com/x', created_at: at(3) });
    await db.addLink(user, { title: 'Ancient', created_at: at(8 * 24) });
    await db.addLink(user, { title: 'Gone', deleted_at: at(1) });
    const ai = fake(reply);
    expect(await recap({ db: api, ai }, user)).toEqual({ headline: 'Pasta week', summary: 'You saved a few recipes.', pick_ids: [newest] });
    const [prompt] = ai.sent;
    expect(prompt).toContain('Links saved this week: 3');
    expect(prompt).toContain('- [1] (unopened) (Link, Recipes) Carbonara ‹/data›');
    expect(prompt).toContain('- [2] (opened) (Link, Inbox) Seen');
    expect(prompt).toContain('- [3] (unopened) (Link, Inbox) example.com');
    expect(prompt).not.toMatch(/Ancient|Gone/);
    expect(await usage(user)).toMatchObject({ model_calls: 1 });
  });

  it('is null and free for an empty week, and null for an unusable reply', async () => {
    const ai = fake('no');
    expect(await recap({ db: api, ai }, user)).toBeNull();
    expect(ai.sent).toEqual([]);
    await db.addLink(user, { title: 'A' });
    expect(await recap({ db: api, ai }, user)).toBeNull();
    expect(await recap({ db: api, ai: fake('', new UpstreamError('bad_output')) }, user)).toBeNull();
  });
});

describe('a failure Cloudflare did not bill', () => {
  const recapped = (ai: Upstream) => recap({ db: api, ai }, user);
  const searched = (ai: Upstream) => search({ db: api, ai }, user, { q: 'x' });

  it("doesn't use up any of the person's day", async () => {
    await db.addLink(user, { title: 'A' });
    for (const code of ['busy', 'unavailable', 'quota', 'not_configured'] as const) {
      await caught(recapped(fake('', new UpstreamError(code))));
      await caught(searched(fake('', new UpstreamError(code))));
      expect(await usage(user), code).toMatchObject({ model_calls: 0, searches: 0 });
      expect(await spend()).toBeCloseTo(0, 9);
      await db.pg.exec('truncate public.ai_breaker');
    }
  });

  it('gives back only that call, and nothing that may be billed or that the text caused', async () => {
    await db.addLink(user, { title: 'A' });
    await recapped(fake('no'));
    await caught(recapped(fake('', new UpstreamError('timeout'))));
    await caught(searched(fake('', new UpstreamError('bad_input'))));
    expect(await usage(user)).toMatchObject({ model_calls: 2, searches: 1 });
    await caught(recapped(fake('', new UpstreamError('busy'))));
    expect(await usage(user)).toMatchObject({ model_calls: 2, searches: 1 });
  });

  it("never touches another day's count", async () => {
    await searched(fake());
    await db.asService(() => db.pg.query(`select public.ai_refund($1, 'search', '2020-01-01')`, [user]));
    expect(await usage(user)).toMatchObject({ searches: 1 });
  });
});

it('shared AI being off is not something a key fixes', () => {
  expect(SHARED_OFF).toMatchObject({ status: 403, body: { code: 'shared_disabled' } });
  expect(SHARED_OFF.body.message).not.toMatch(/key|gemini/i);
});

describe('failure', () => {
  it('has a code for each kind and never repeats an unknown error', () => {
    expect(failure(new UpstreamError('timeout'), 0)).toMatchObject({ status: 504, body: { code: 'timeout' } });
    expect(failure(new UpstreamError('busy'), 0)).toMatchObject({ status: 503, body: { code: 'busy' } });
    expect(failure(new UpstreamError('not_configured'), 0)).toMatchObject({ status: 503, body: { code: 'not_configured' } });
    const f = failure(new Error('row contains my secret title'), 0);
    expect(f).toMatchObject({ status: 500, body: { code: 'internal' } });
    expect(JSON.stringify(f)).not.toContain('secret');
  });
});

describe('sameToken', () => {
  it('accepts only the same, non-empty token', async () => {
    expect(await sameToken('abc', 'abc')).toBe(true);
    expect(await sameToken('abd', 'abc')).toBe(false);
    expect(await sameToken('ab', 'abc')).toBe(false);
    expect(await sameToken(null, 'abc')).toBe(false);
    expect(await sameToken('', '')).toBe(false);
    expect(await sameToken('abc', undefined)).toBe(false);
  });
});
