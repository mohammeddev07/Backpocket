// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, type TestDb } from '../../tests/db';
import { serverDb } from '../../tests/serverDb';
import { linkEmbedText } from '../_shared/classify.ts';
import { SHARED_AI } from '../_shared/config.ts';
import { textHash } from '../_shared/prompts.ts';
import { UpstreamError, type Upstream, type UpstreamCode } from './cloudflare.ts';
import type { ServerDb } from './db.ts';
import { RETRY_MS, runJobs } from './worker.ts';

const SLOW = 60_000;
const MINUTE = 60_000;

let db: TestDb;
let api: ServerDb;
beforeAll(async () => {
  db = await createTestDb();
  api = serverDb(db);
}, SLOW);
afterAll(async () => { await db?.close(); });
beforeEach(async () => {
  await db.pg.exec('truncate public.ai_jobs, public.ai_usage, public.ai_budget, public.ai_breaker');
});

// ---------------------------------------------------------------- the fake service
interface Fake extends Upstream {
  chats: Array<{ system: string; prompt: string; maxTokens: number; timeoutMs: number }>;
  embeds: string[][];
}
interface Behaviour {
  chat?: (prompt: string) => string | Promise<string>;
  embed?: (texts: string[]) => unknown;
  neurons?: number;
}
const vector = (lean = 0) => [1, lean, ...new Array<number>(766).fill(0)];
const answer = (o: Record<string, unknown> = {}) =>
  JSON.stringify({ folder_id: null, new_folder_path: null, confidence: 0.9, title: 'A title', tags: ['food'], reason: 'Fits', ...o });
function fake(b: Behaviour = {}): Fake {
  const ai: Fake = {
    chats: [],
    embeds: [],
    async chat(o) {
      ai.chats.push(o);
      return { text: await (b.chat ?? (() => answer()))(o.prompt), neurons: b.neurons ?? 1 };
    },
    async embed(texts) {
      ai.embeds.push(texts);
      await b.embed?.(texts);
      return { vectors: texts.map(() => vector()), neurons: 0.01 * texts.length };
    },
  };
  return ai;
}
const fails = (code: UpstreamCode) => () => { throw new UpstreamError(code); };
/** The number a folder has in a prompt. */
const numberOf = (prompt: string, folder: string) => Number(new RegExp(`- (\\d+) \\| ${folder}`).exec(prompt)![1]);

// ---------------------------------------------------------------- people, links, jobs
async function person(created = '2020-01-01T00:00:00Z'): Promise<string> {
  const id = await db.addUser();
  await db.pg.query('update auth.users set created_at = $2 where id = $1', [id, created]);
  await db.asUser(id, () => db.pg.query('insert into public.user_ai default values'));
  return id;
}
const switchOff = (user: string) => db.asUser(user, () => db.pg.query('update public.user_ai set ai_enabled = false'));
const save = (user: string, p?: Record<string, unknown>) => db.asUser(user, () => db.addLink(user, p));
const edit = (user: string, id: string, set: string) =>
  db.asUser(user, () => db.pg.query(`update public.links set updated_at = now(), ${set} where id = $1`, [id]));
/** How a link looks once the model has named a folder for it. */
const suggests = (folderId: string) => ({ outcome: 'suggested', suggestion: { folderId } });
/** Saves already in a folder and embedded, for the vote. */
async function filed(user: string, folder: string, count: number) {
  for (let i = 0; i < count; i++) {
    const id = await db.addLink(user, { folder_id: folder, title: 'Filed ' + i });
    await db.pg.query(
      `insert into public.link_embeddings (user_id, link_id, embedding, hash, model) values ($1, $2, $3, 'h', 'm')`,
      [user, id, JSON.stringify(vector())]);
  }
  await db.pg.query('delete from public.ai_jobs where user_id = $1', [user]);
}
/** What someone has already used today. */
const used = (user: string, column: 'model_calls' | 'embeds', count: number) =>
  db.pg.query(
    `insert into public.ai_usage (user_id, day, ${column}, tokens, tokens_at)
     values ($1, (now() at time zone 'UTC')::date, $2, 5, now())`, [user, count]);

type Row = Record<string, any>;
const rows = async (sql: string, args: unknown[] = []) => (await db.pg.query<Row>(sql, args)).rows;
const link = async (id: string) => (await rows('select * from public.links where id = $1', [id]))[0]!;
const jobs = (user: string) => rows('select * from public.ai_jobs where user_id = $1 order by id', [user]);
const sorts = async (user: string) => (await jobs(user)).filter((j) => j.kind === 'sort');
const embedding = async (id: string) => (await rows('select hash, model from public.link_embeddings where link_id = $1', [id]))[0];
const usage = async (user: string) => (await rows('select * from public.ai_usage where user_id = $1', [user]))[0]!;
const failures = async () => (await rows('select failures from public.ai_breaker'))[0]?.failures ?? 0;
const budget = async () =>
  (await rows('select coalesce(sum(live), 0)::float8 as live, coalesce(sum(batch), 0)::float8 as batch from public.ai_budget'))[0]!;
/** Everything waiting becomes due, as if its time had come. */
const due = () => db.pg.exec('update public.ai_jobs set run_after = now() where failed_at is null');
const midnight = () => { const d = new Date(); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1); };

/** As the app does: this person's jobs, whatever their age. */
const runFor = (user: string, ai: Upstream, o: { rand?: () => number; now?: () => number; maxMs?: number; db?: ServerDb } = {}) =>
  runJobs({ db: o.db ?? api, ai, rand: o.rand, now: o.now }, { user, maxMs: o.maxMs ?? 60_000 });
/** As the schedule does. */
async function runAll(ai: Upstream, using = api) {
  await db.pg.exec(`update public.ai_jobs set created_at = created_at - interval '1 minute'`);
  return runJobs({ db: using, ai }, { maxMs: 60_000 });
}

// ---------------------------------------------------------------- sorting
describe('sorting a save', () => {
  it('a new Inbox link is embedded, titled and tagged, and gets a suggested folder however sure the model is', async () => {
    const user = await person();
    const folder = await db.addFolder(user, { name: 'Recipes' });
    const id = await save(user, { shared_text: 'Creamy pasta', note: 'for Sunday' });
    const before = (await link(id)).updated_at as Date;
    const ai = fake({ chat: () => answer({ folder_id: 1, title: 'Creamy pasta', tags: ['Pasta'] }) });

    const result = await runFor(user, ai);

    expect(result).toEqual({ done: [id], waiting: 0, limit: null });
    const l = await link(id);
    expect(l).toMatchObject({ folder_id: user, title: 'Creamy pasta', title_source: 'ai', tags: ['pasta'] });
    expect((l.updated_at as Date).getTime() - before.getTime()).toBe(1);
    expect(l.ai_meta).toMatchObject({
      source: 'server', model: SHARED_AI.chatModel, ...suggests(folder),
      output: { folder_id: folder, confidence: 0.9, reason: 'Fits' },
    });
    expect(Math.abs(Date.now() - l.ai_meta.at)).toBeLessThan(MINUTE);
    // The new title is embedded too, in the same run.
    expect(await embedding(id)).toEqual({
      hash: textHash(linkEmbedText({ title: l.title, note: l.note, caption: l.shared_text, tags: l.tags, url: l.url })),
      model: SHARED_AI.embedModel,
    });
    expect(await jobs(user)).toEqual([]);
    expect(ai.chats).toHaveLength(1);
    expect(ai.chats[0]).toMatchObject({ maxTokens: SHARED_AI.maxReplyTokens, timeoutMs: SHARED_AI.timeoutsMs.chat });
  });

  it("an old row pushed over the result is sorted again by the next run, and an Undo isn't", async () => {
    const user = await person();
    const folder = await db.addFolder(user, { name: 'Recipes' });
    await filed(user, folder, 3);
    const ai = fake({ chat: () => answer({ folder_id: 1, title: 'Creamy pasta' }) });
    for (const late of ['opened_at = now(), title = null', `title = 'From YouTube', title_source = 'oembed'`]) {
      const id = await save(user);
      await runFor(user, ai);
      expect(await link(id)).toMatchObject({ folder_id: folder, title: 'Creamy pasta' });
      await edit(user, id, `folder_id = user_id, tags = '{}', ai_meta = null, ${late}`);
      expect(await runAll(ai)).toMatchObject({ done: [id] });
      const l = await link(id);
      expect(l).toMatchObject({ folder_id: folder, title: late.includes('YouTube') ? 'From YouTube' : 'Creamy pasta' });
      await runFor(user, ai); // embeds the new text
      expect((await embedding(id))!.hash)
        .toBe(textHash(linkEmbedText({ title: l.title, note: l.note, caption: l.shared_text, tags: l.tags, url: l.url })));
      await edit(user, id, `folder_id = user_id, ai_meta = ai_meta || '{"outcome":"undone"}'`);
      expect(await runAll(ai)).toMatchObject({ done: [] });
      expect((await link(id)).folder_id).toBe(user);
    }
  });

  it('a clear vote moves it without a model call', async () => {
    const user = await person();
    const folder = await db.addFolder(user);
    await filed(user, folder, 3);
    const id = await save(user, { title: 'Pasta' });
    const ai = fake();
    await runFor(user, ai);
    expect(ai.chats).toEqual([]);
    const l = await link(id);
    expect(l.folder_id).toBe(folder);
    expect(l.ai_meta).toMatchObject({
      source: 'server', model: SHARED_AI.embedModel, outcome: 'moved', output: { folder_id: folder, confidence: 1 },
    });
    expect((await usage(user)).model_calls).toBe(0);
  });

  it('a clear vote decides the folder and the model only names an untitled link', async () => {
    const user = await person();
    const voted = await db.addFolder(user, { name: 'Voted' });
    await filed(user, voted, 3);
    await db.addFolder(user, { name: 'Other' });
    const id = await save(user);
    const ai = fake({ chat: (p) => answer({ folder_id: numberOf(p, 'Other'), title: 'Named' }) });
    await runFor(user, ai);
    expect(ai.chats).toHaveLength(1);
    expect(await link(id)).toMatchObject({ folder_id: voted, title: 'Named' });
  });

  it('a forced job asks the model even when the vote is clear, and the vote decides', async () => {
    const user = await person();
    const voted = await db.addFolder(user, { name: 'Voted' });
    await filed(user, voted, 3);
    await db.addFolder(user, { name: 'Other' });
    const id = await save(user, { title: 'Pasta', ai_meta: { outcome: 'kept' } });
    await api.rpc('queue_sort', { p_user: user, p_links: [id] });
    const ai = fake({ chat: (p) => answer({ folder_id: numberOf(p, 'Other') }) });
    await runFor(user, ai);
    expect(ai.chats).toHaveLength(1);
    expect((await link(id)).folder_id).toBe(voted);
  });

  it('offers up to three folders: the closest, the model\'s, then the next closest, and a new one when unsure', async () => {
    const user = await person();
    const [a, b, c, d] = [await db.addFolder(user, { name: 'A' }), await db.addFolder(user, { name: 'B' }),
      await db.addFolder(user, { name: 'C' }), await db.addFolder(user, { name: 'D' })];
    for (const [folder, count] of [[a, 3], [b, 2], [c, 1]] as const) await filed(user, folder, count);
    const offers = async (chat: (p: string) => string) => {
      await db.pg.exec('truncate public.ai_usage'); // more links than the burst of 5 allows
      const id = await save(user, { title: 'Pasta' });
      await runFor(user, fake({ chat }));
      const l = await link(id);
      expect(l.folder_id).toBe(user);
      await db.pg.query('delete from public.links where id = $1', [id]);
      return l.ai_meta.suggestion;
    };
    const has = (folderId: string) => ({ folderId, newFolderPath: null });
    // The model names no new folder, so its tag does.
    const fromTag = { folderId: null, newFolderPath: 'Food' };
    expect(await offers((p) => answer({ folder_id: numberOf(p, 'D') })))
      .toEqual({ ...has(a), reason: 'Similar to your other saves there', confidence: 0, more: [has(d), has(b), fromTag] });
    expect(await offers((p) => answer({ folder_id: numberOf(p, 'A') }))).toEqual({ ...has(a), reason: 'Fits', confidence: 0.9, more: [has(b), has(c)] });
    // Nothing they have fits, so the new folder comes first.
    expect(await offers((p) => answer({ folder_id: numberOf(p, 'D'), fits: false, new_folder_path: 'Food' })))
      .toEqual({ folderId: null, newFolderPath: 'Food', reason: 'Fits', confidence: 0.9, more: [has(a), has(b), has(c)] });
    // Unsure, because the closest saves are elsewhere: the new folder comes last.
    expect((await offers((p) => answer({ folder_id: numberOf(p, 'D'), new_folder_path: 'Soups' }))).more)
      .toEqual([has(d), has(b), { folderId: null, newFolderPath: 'Soups' }]);
    // Asked for as new, but it is there already.
    expect(await offers(() => answer({ new_folder_path: 'd' }))).toMatchObject({ ...has(a), more: [has(d), has(b)] });
    // Without a usable answer, the closest folders still help.
    expect(await offers(() => answer())).toMatchObject({ ...has(a), more: [has(b), has(c)] });
  });

  it('offers a folder named in the link first, and says why', async () => {
    const user = await person();
    const [other, github] = [await db.addFolder(user, { name: 'Other' }), await db.addFolder(user, { name: 'GitHub' })];
    await filed(user, other, 1);
    const id = await save(user, { title: '7 GitHub repos' });
    await runFor(user, fake({ chat: () => answer() }));

    expect((await link(id)).ai_meta.suggestion).toMatchObject({
      folderId: github, reason: 'The folder name is in this link', confidence: 0, more: [{ folderId: other }],
    });
  });

  it('a forced job with a clear vote and nothing to fill in costs no model call', async () => {
    const user = await person();
    const voted = await db.addFolder(user);
    await filed(user, voted, 3);
    const id = await save(user, { title: 'Pasta', tags: ['x'], ai_meta: { outcome: 'kept' } });
    await api.rpc('queue_sort', { p_user: user, p_links: [id] });
    const ai = fake();
    await runFor(user, ai);
    expect(ai.chats).toEqual([]);
    expect((await link(id)).folder_id).toBe(voted);
  });

  it('taps after an Undo or a dismissed suggestion never let the vote move it back', async () => {
    const user = await person();
    const voted = await db.addFolder(user, { name: 'Voted' });
    await filed(user, voted, 3);
    const other = await db.addFolder(user, { name: 'Other' });
    // 'moved': the person dragged it back to the Inbox.
    for (const outcome of ['undone', 'rejected', 'moved']) {
      const id = await save(user, { title: 'Pasta', ai_meta: { outcome } });
      for (const named of [true, false, true]) {
        await db.pg.exec('truncate public.ai_usage'); // more taps than the burst of 5 allows
        await api.rpc('queue_sort', { p_user: user, p_links: [id] });
        await runFor(user, fake({ chat: (p) => answer({ folder_id: named ? numberOf(p, 'Other') : null }) }));
        const offered = { folderId: voted, more: named ? [{ folderId: other, newFolderPath: null }, { folderId: null, newFolderPath: 'Food' }] : undefined };
        const { folder_id, ai_meta } = await link(id);
        expect(folder_id).toBe(user);
        expect(ai_meta).toMatchObject({ outcome: 'suggested', decided: true, suggestion: { folderId: offered.folderId } });
        expect(ai_meta.suggestion.more).toEqual(offered.more);
      }
    }
  });

  it('an unsure answer or a new folder becomes a suggestion too', async () => {
    const user = await person();
    const folder = await db.addFolder(user, { name: 'Recipes' });
    const unsure = await save(user, { title: 'Unsure' });
    const fresh = await save(user, { title: 'Fresh' });
    const ai = fake({
      chat: (p) => (p.includes('gave: Unsure')
        ? answer({ folder_id: 1, confidence: 0.79 })
        : answer({ new_folder_path: 'Travel › Japan', confidence: 0.95 })),
    });
    await db.pg.query(`update public.links set title_source = 'user' where user_id = $1`, [user]);
    await runFor(user, ai);
    expect(await link(unsure)).toMatchObject({
      folder_id: user, title: 'Unsure',
      ai_meta: { outcome: 'suggested', suggestion: { folderId: folder, newFolderPath: null, reason: 'Fits', confidence: 0.79 } },
    });
    expect(await link(fresh)).toMatchObject({
      folder_id: user,
      ai_meta: { outcome: 'suggested', suggestion: { folderId: null, newFolderPath: 'Travel › Japan', reason: 'Fits', confidence: 0.95 } },
    });
  });

  it('a link saved into a folder without a title is named and never moved', async () => {
    const user = await person();
    const folder_id = await db.addFolder(user, { name: 'Mine' });
    await db.addFolder(user, { name: 'Other' });
    const id = await save(user, { folder_id });
    await runFor(user, fake({ chat: (p) => answer({ folder_id: numberOf(p, 'Other'), title: 'Named' }) }));
    expect(await link(id)).toMatchObject({ folder_id, title: 'Named', tags: ['food'], ai_meta: { outcome: 'kept', suggestion: null } });
  });

  it('a filed link that has a title by now is only embedded', async () => {
    const user = await person();
    const id = await save(user, { folder_id: await db.addFolder(user) });
    await edit(user, id, `title = 'Typed'`);
    const ai = fake();
    await runFor(user, ai);
    expect(ai.chats).toEqual([]);
    expect(await embedding(id)).toBeDefined();
    expect(await jobs(user)).toEqual([]);
  });

  it('tells the model who wrote the title', async () => {
    const user = await person();
    await save(user, { title: 'Typed one', title_source: 'user' });
    await save(user, { title: 'Video one', title_source: 'oembed' });
    await save(user, { title: 'Robot one', title_source: 'ai' });
    const ai = fake();
    await runFor(user, ai);
    const prompts = ai.chats.map((c) => c.prompt).join('\n====\n');
    expect(prompts).toContain('title the user gave: Typed one');
    expect(prompts).toContain('video title: Video one');
    expect(prompts).not.toContain('Robot one');
  });

  it(`a link the app already sorted with the person's own key isn't sorted again`, async () => {
    const user = await person();
    const id = await save(user);
    // The device's clock is an hour slow.
    await edit(user, id, `title = 'By key', ai_meta = '{"source":"byok","outcome":"kept","at":${Date.now() - 3_600_000}}'`);
    const ai = fake();
    const result = await runFor(user, ai);
    expect(ai.chats).toEqual([]);
    expect(result.done).toEqual([]);
    expect((await link(id)).ai_meta.source).toBe('byok');
    expect(await embedding(id)).toBeDefined();
    expect(await jobs(user)).toEqual([]);
  });
});

// ---------------------------------------------------------------- embeddings
describe('a tapped link that waits for the reset', () => {
  /** Tapped at the limit, then sorted by the app with the person's own key. */
  async function tappedAtLimit(outcome: 'moved' | 'undone') {
    const user = await person();
    const folder = await db.addFolder(user);
    const id = await save(user, { title: 'T' });
    await used(user, 'model_calls', 30);
    await api.rpc('queue_sort', { p_user: user, p_links: [id] });
    expect((await runFor(user, fake())).limit).toMatchObject({ scope: 'you' });
    const byKey = (o: string) => `ai_meta = '{"source":"byok","outcome":"${o}"}'`;
    await edit(user, id, `folder_id = '${folder}', ${byKey('moved')}`);
    if (outcome === 'undone') await edit(user, id, `folder_id = '${user}', ${byKey('undone')}`);
    await db.pg.query('delete from public.ai_usage where user_id = $1', [user]); // the reset
    await due();
    return { user, folder, id };
  }

  for (const outcome of ['moved', 'undone'] as const) {
    it(`isn't sorted again once it is ${outcome}`, async () => {
      const { user, folder, id } = await tappedAtLimit(outcome);
      const ai = fake({ chat: () => answer({ folder_id: 1 }) });
      await runFor(user, ai);
      expect(ai.chats).toEqual([]);
      expect(await link(id)).toMatchObject({
        folder_id: outcome === 'moved' ? folder : user, ai_meta: { source: 'byok', outcome },
      });
      expect(await jobs(user)).toEqual([]);
    });
  }

  it('is sorted again when the person taps it after the Undo', async () => {
    const { user, folder, id } = await tappedAtLimit('undone');
    await api.rpc('queue_sort', { p_user: user, p_links: [id] });
    const ai = fake({ chat: () => answer({ folder_id: 1 }) });
    expect((await runFor(user, ai)).done).toEqual([id]);
    expect(ai.chats).toHaveLength(1);
    expect(await link(id)).toMatchObject({ folder_id: user, ai_meta: { source: 'server', ...suggests(folder) } });
  });
});

describe('embedding', () => {
  it('sends nothing and charges nothing when the stored embedding is current', async () => {
    const user = await person();
    const id = await save(user, { title: 'Pasta', folder_id: await db.addFolder(user) });
    await runFor(user, fake());
    const spent = await budget();
    await api.rpc('bp_queue_jobs', { p_links: [id], p_kinds: ['embed'], p_priorities: [1], p_forced: false });
    const ai = fake();
    await runFor(user, ai);
    expect(ai.embeds).toEqual([]);
    expect(await budget()).toEqual(spent);
    expect((await usage(user)).embeds).toBe(1);
    expect(await jobs(user)).toEqual([]);
  });

  it('one call covers several people, each charged for their own', async () => {
    const [a, b] = [await person(), await person()];
    for (const user of [a, a, b]) await save(user, { title: 'T', folder_id: await db.addFolder(user) });
    const ai = fake();
    await runAll(ai);
    expect(ai.embeds.map((t) => t.length)).toEqual([3]);
    expect([(await usage(a)).embeds, (await usage(b)).embeds]).toEqual([2, 1]);
    // Settled to what the call really cost.
    expect((await budget()).live).toBeCloseTo(0.03, 9);
  });

  it('a link with two jobs is embedded once', async () => {
    const user = await person();
    const id = await save(user);
    await api.rpc('bp_queue_jobs', { p_links: [id], p_kinds: ['embed'], p_priorities: [1], p_forced: false });
    const ai = fake({ chat: () => answer({ title: '', tags: [] }) });
    await runFor(user, ai);
    expect(ai.embeds.map((t) => t.length)).toEqual([1]);
    expect(await jobs(user)).toEqual([]);
  });

  it('only the new text is stored when it changes during the call', async () => {
    const user = await person();
    const id = await save(user, { title: 'Old', folder_id: await db.addFolder(user) });
    const ai = fake({ embed: async () => { if (ai.embeds.length === 1) await edit(user, id, `title = 'New'`); } });
    await runFor(user, ai);
    expect(await embedding(id)).toBeUndefined();
    await runFor(user, ai);
    expect(ai.embeds).toHaveLength(2);
    expect((await embedding(id))!.hash).toBe(textHash(linkEmbedText({ title: 'New', tags: [], url: (await link(id)).url })));
    expect(await jobs(user)).toEqual([]);
  });

  it('nothing is stored for a link deleted during the call', async () => {
    const user = await person();
    const id = await save(user, { title: 'T', folder_id: await db.addFolder(user) });
    await runFor(user, fake({ embed: () => edit(user, id, 'deleted_at = now()') }));
    expect(await embedding(id)).toBeUndefined();
    expect(await jobs(user)).toEqual([]);
  });

  it('a new save is still sorted when a big library used up the embeds, and embedded after the reset', async () => {
    const user = await person();
    await used(user, 'embeds', 500);
    const folder = await db.addFolder(user);
    const old = await save(user, { title: 'Old', folder_id: folder });
    const id = await save(user, { title: 'New one', tags: ['x'] });
    const ai = fake({ chat: () => answer({ folder_id: 1 }) });
    const result = await runFor(user, ai);
    expect(result).toEqual({ done: [id], waiting: 0, limit: null });
    expect(ai.embeds).toEqual([]);
    expect((await link(id)).ai_meta).toMatchObject(suggests(folder));
    const left = await jobs(user);
    expect(left.map((j) => [j.kind, j.link_id])).toEqual([['embed', old], ['embed', id]]);
    for (const j of left) expect(j).toMatchObject({ attempts: 0, leased_until: null, run_after: new Date(midnight()) });
  });

  it('a partly granted batch embeds what it may and the rest waits', async () => {
    const user = await person();
    await used(user, 'embeds', 499);
    const folder_id = await db.addFolder(user);
    const first = await save(user, { title: 'One', folder_id });
    const second = await save(user, { title: 'Two', folder_id });
    const ai = fake();
    await runFor(user, ai);
    expect(ai.embeds.map((t) => t.length)).toEqual([1]);
    expect(await embedding(first)).toBeDefined();
    expect(await jobs(user)).toMatchObject([{ link_id: second, attempts: 0, leased_until: null, run_after: new Date(midnight()) }]);
  });
});

// ---------------------------------------------------------------- people change things meanwhile
describe('changes during a run', () => {
  it('an edit during the model call wins, and the job runs again', async () => {
    const user = await person();
    const folder = await db.addFolder(user);
    const id = await save(user);
    const ai = fake({
      chat: async () => {
        if (ai.chats.length === 1) await edit(user, id, `title = 'Mine', title_source = 'user'`);
        return answer({ folder_id: 1, title: 'Robot' });
      },
    });
    await runFor(user, ai);
    await runFor(user, ai);
    expect(ai.chats).toHaveLength(2);
    expect(ai.chats[1]!.prompt).toContain('title the user gave: Mine');
    expect(await link(id)).toMatchObject({ title: 'Mine', title_source: 'user', ai_meta: suggests(folder) });
    expect(await jobs(user)).toEqual([]);
  });

  it('opening the link during the call costs no second call', async () => {
    const user = await person();
    const folder = await db.addFolder(user);
    const id = await save(user);
    const ai = fake({ chat: async () => { await edit(user, id, 'opened_at = now()'); return answer({ folder_id: 1 }); } });
    const result = await runFor(user, ai);
    expect(ai.chats).toHaveLength(1);
    expect(result.done).toEqual([id]);
    const l = await link(id);
    expect(l.ai_meta).toMatchObject(suggests(folder));
    expect(l.opened_at).not.toBeNull();
  });

  it('opening a link while it is being embedded wastes nothing', async () => {
    const user = await person();
    const id = await save(user, { title: 'T', folder_id: await db.addFolder(user) });
    const ai = fake({ embed: () => edit(user, id, 'opened_at = now()') });
    await runFor(user, ai);
    expect(ai.embeds).toHaveLength(1);
    expect(await embedding(id)).toBeDefined();
    expect(await jobs(user)).toEqual([]);
  });

  for (const [what, set] of [['moved', `folder_id = '$F'`], ['sorted by the app', `ai_meta = '{"source":"byok","outcome":"kept"}'`]] as const) {
    it(`a link ${what} during the call still gets its embedding when embeds are used up`, async () => {
      const user = await person();
      await used(user, 'embeds', 500);
      const folder = await db.addFolder(user);
      const id = await save(user, { title: 'T' });
      await runFor(user, fake({ chat: async () => { await edit(user, id, set.replace('$F', folder)); return answer({ folder_id: 1 }); } }));
      expect((await jobs(user)).map((j) => [j.kind, j.link_id])).toEqual([['embed', id]]);
    });
  }

  it('a link moved out of the Inbox during the call is left alone', async () => {
    const user = await person();
    await db.addFolder(user, { name: 'Robot' });
    const mine = await db.addFolder(user, { name: 'Mine' });
    const id = await save(user);
    const ai = fake({ chat: async () => { await edit(user, id, `folder_id = '${mine}'`); return answer({ folder_id: 1 }); } });
    const result = await runFor(user, ai);
    expect(result).toEqual({ done: [], waiting: 0, limit: null });
    expect(await link(id)).toMatchObject({ folder_id: mine, title: null, ai_meta: null });
    expect(await jobs(user)).toEqual([]);
  });

  it('a result the app wrote during the call is kept', async () => {
    const user = await person();
    await db.addFolder(user);
    const id = await save(user, { title: 'T' });
    const ai = fake({
      chat: async () => { await edit(user, id, `ai_meta = '{"source":"byok","outcome":"suggested"}'`); return answer({ folder_id: 1 }); },
    });
    await runFor(user, ai);
    expect(ai.chats).toHaveLength(1);
    expect(await link(id)).toMatchObject({ folder_id: user, ai_meta: { source: 'byok' } });
    expect(await jobs(user)).toEqual([]);
  });

  it('a folder deleted during the call means another try later, not a loop', async () => {
    const user = await person();
    const folder = await db.addFolder(user);
    await filed(user, folder, 3);
    const id = await save(user);
    const ai = fake({
      chat: async () => {
        await db.pg.query('update public.folders set deleted_at = now(), updated_at = now() where id = $1', [folder]);
        return answer({ folder_id: 1 });
      },
    });
    const result = await runFor(user, ai);
    expect(ai.chats).toHaveLength(1);
    expect(result.waiting).toBe(1);
    expect((await link(id)).folder_id).toBe(user);
    expect(await jobs(user)).toMatchObject([{ kind: 'sort', attempts: 1, leased_until: null }]);
  });

  it('nothing is sent for someone who turned AI off after the claim', async () => {
    const [off, on] = [await person(), await person()];
    await save(off, { title: 'Secret' });
    const kept = await save(on, { title: 'Fine' });
    const ai = fake();
    const result = await runAll(ai, {
      ...api,
      links: async (ids) => { const found = await api.links(ids); await switchOff(off); return found; },
    });
    expect(JSON.stringify([ai.embeds, ai.chats])).not.toContain('Secret');
    expect(ai.embeds[0]).toHaveLength(1);
    expect(result.done).toEqual([kept]);
    expect(await jobs(off)).toEqual([]);
  });

  it('nothing more is sent for someone who turned AI off between embedding and sorting', async () => {
    const user = await person();
    const id = await save(user);
    const ai = fake({ embed: () => switchOff(user) });
    await runFor(user, ai);
    expect(ai.chats).toEqual([]);
    expect(await embedding(id)).toBeUndefined();
    expect((await budget()).live).toBeCloseTo(0.01, 9);
  });

  it('two workers never process the same job', async () => {
    const user = await person();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await save(user));
    const ai = fake();
    const [a, b] = await Promise.all([runFor(user, ai), runFor(user, ai)]);
    expect(ai.chats).toHaveLength(5);
    expect([...a.done, ...b.done].sort()).toEqual([...ids].sort());
  });
});

// ---------------------------------------------------------------- failures
describe('failures', () => {
  it('each failure delays by 30 s, 2 min, 10 min, 1 h, 6 h, then fails', async () => {
    const user = await person();
    await save(user);
    const ai = fake({ chat: fails('unavailable') });
    const now = Date.now();
    for (const [i, seconds] of [30, 120, 600, 3600, 21_600].entries()) {
      await runFor(user, ai, { rand: () => 0.5, now: () => now });
      const [job] = await jobs(user);
      expect(job).toMatchObject({ attempts: i + 1, failed_at: null, last_error: 'chat_unavailable', leased_until: null });
      expect((job!.run_after as Date).getTime()).toBe(now + seconds * 1100);
      await due();
      await db.pg.exec('truncate public.ai_breaker');
    }
    const last = await runFor(user, ai, { rand: () => 0.5, now: () => now });
    expect(await jobs(user)).toMatchObject([{ attempts: 6, failed_at: expect.any(Date) }]);
    expect(last.waiting).toBe(0);
    // Six calls, but the person paid for one.
    expect(ai.chats).toHaveLength(6);
    expect((await usage(user)).model_calls).toBe(1);
  });

  it('waits as long as the database does after a worker died', async () => {
    const user = await person();
    await save(user);
    for (const [attempts, wait] of RETRY_MS.entries()) {
      await db.pg.query(`update public.ai_jobs set attempts = $1, worker = gen_random_uuid(), leased_until = now() - interval '1 second'`, [attempts]);
      const start = Date.now();
      await api.rpc('claim_ai_jobs', { p_worker: crypto.randomUUID(), p_limit: 1, p_user: user, p_min_age: '0' });
      const [job] = await jobs(user);
      expect(job).toMatchObject({ attempts: attempts + 1, worker: null, failed_at: null });
      const waited = (job!.run_after as Date).getTime() - start;
      expect(waited).toBeGreaterThanOrEqual(wait - 50);
      expect(waited).toBeLessThanOrEqual(wait * 1.2 + 5000);
    }
  });

  it('a failed embed does not make the later model call free for the person', async () => {
    const user = await person();
    await save(user, { title: 'T' });
    await runFor(user, fake({ embed: fails('busy') }));
    expect(await jobs(user)).toMatchObject([{ attempts: 1, last_error: 'embed_busy' }]);
    await due();
    await runFor(user, fake({ chat: () => answer({ tags: [] }) }));
    expect(await usage(user)).toMatchObject({ embeds: 1, model_calls: 1 });
  });

  it('gives back what was not billed, and keeps the charge for a timeout', async () => {
    const user = await person();
    const id = await save(user, { title: 'T' });
    await runFor(user, fake({ chat: fails('busy') }));
    expect((await budget()).live).toBeCloseTo(0.01, 9);
    expect(await failures()).toBe(1);
    await due();
    await runFor(user, fake({ chat: fails('timeout') }));
    expect((await budget()).live).toBeGreaterThan(1);
    expect(await failures()).toBe(2);
    expect((await link(id)).ai_meta).toBeNull();
  });

  it('quota waits for 00:00 UTC without using a try, and other jobs in the batch are released', async () => {
    const [a, b] = [await person(), await person()];
    await save(a);
    await save(b);
    const ai = fake({ chat: fails('quota') });
    const result = await runAll(ai);
    expect(ai.chats).toHaveLength(1);
    expect(result).toEqual({ done: [], waiting: 2, limit: { scope: 'service', resetAt: new Date(midnight()).toISOString() } });
    expect(await jobs(a)).toMatchObject([{ attempts: 0, leased_until: null, run_after: new Date(midnight()) }]);
    const [released] = await jobs(b);
    expect(released).toMatchObject({ attempts: 0, leased_until: null, worker: null });
    expect((released!.run_after as Date).getTime()).toBeLessThanOrEqual(Date.now());
    expect(await failures()).toBe(0);
  });

  it('a bad reply is retried once, then the link is marked kept', async () => {
    const user = await person();
    const id = await save(user);
    const ai = fake({ chat: () => 'I would rather not.' });
    await runFor(user, ai);
    expect(await jobs(user)).toMatchObject([{ attempts: 1, last_error: 'chat_bad_output' }]);
    await due();
    const result = await runFor(user, ai);
    expect(ai.chats).toHaveLength(2);
    expect(result.done).toEqual([id]);
    expect(await link(id)).toMatchObject({ folder_id: user, title: null, ai_meta: { source: 'server', outcome: 'kept', output: null } });
    expect(await jobs(user)).toEqual([]);
    expect(await failures()).toBe(0);
  });

  it('a reply Cloudflare could not form counts as a bad reply and stays charged', async () => {
    const user = await person();
    await save(user, { title: 'T' });
    await runFor(user, fake({ chat: fails('bad_output') }));
    expect(await jobs(user)).toMatchObject([{ attempts: 1, last_error: 'chat_bad_output' }]);
    expect((await budget()).live).toBeGreaterThan(1);
    expect(await failures()).toBe(0);
  });

  it('five failures stop all calls until the breaker allows one', async () => {
    for (let i = 0; i < 7; i++) await save(await person());
    const down = fake({ chat: fails('unavailable') });
    await runAll(down);
    expect(down.chats).toHaveLength(5);
    expect((await rows('select * from public.ai_jobs order by id')).map((j) => [j.attempts, j.leased_until]))
      .toEqual([...Array(5).fill([1, null]), [0, null], [0, null]]);

    await due();
    const paused = fake();
    await runAll(paused);
    expect([paused.chats, paused.embeds]).toEqual([[], []]);

    await due();
    await db.pg.exec(`update public.ai_breaker set open_until = now() - interval '1 second'`);
    const back = fake();
    await runAll(back);
    expect(back.chats).toHaveLength(7);
    expect(await failures()).toBe(0);
  });

  it('an unexpected error in a call still reports to the breaker', async () => {
    const user = await person();
    await save(user);
    await runFor(user, fake({ chat: () => { throw new TypeError('oops'); } }));
    expect(await failures()).toBe(1);
    expect(await jobs(user)).toMatchObject([{ attempts: 1, leased_until: null }]);
  });

  it('a database deadlock is tried again', async () => {
    const user = await person();
    const id = await save(user);
    let thrown = 0;
    const shaky: ServerDb = {
      ...api,
      rpc: (name, args) => (name === 'claim_ai_jobs' && thrown++ < 2
        ? Promise.reject(Object.assign(new Error('deadlock'), { code: '40P01' })) : api.rpc(name, args)),
    };
    expect((await runFor(user, fake(), { db: shaky })).done).toEqual([id]);
  });

  it('a job that breaks a database call waits and the others go on', async () => {
    const user = await person();
    const bad = await save(user);
    const good = await save(user);
    const broken: ServerDb = {
      ...api,
      rpc: (name, args) => (name === 'apply_sort' && args.p_link === bad ? Promise.reject(new Error('no')) : api.rpc(name, args)),
    };
    expect(await runFor(user, fake(), { db: broken })).toMatchObject({ done: [good], waiting: 1 });
    expect(await sorts(user)).toMatchObject([{ link_id: bad, attempts: 1, last_error: 'sort_failed', leased_until: null }]);
  });

  for (const code of ['bad_input', 'bad_output', 'unavailable', 'timeout'] as const) {
    it(`one link that can't be embedded (${code}) doesn't hold back the others`, async () => {
      const people = [await person(), await person(), await person()];
      const ids: string[] = [];
      for (const [i, user] of people.entries()) {
        ids.push(await save(user, { title: i === 1 ? 'Poison' : 'Fine', folder_id: await db.addFolder(user) }));
      }
      const ai = fake({ embed: (texts) => { if (texts.some((t) => t.includes('Poison'))) throw new UpstreamError(code); } });
      await runAll(ai);
      expect(ai.embeds.map((t) => t.length)).toEqual([3]);
      await due();
      await runAll(ai);
      expect(ai.embeds.map((t) => t.length)).toEqual([3, 1, 1, 1]);
      expect(await embedding(ids[0]!)).toBeDefined();
      expect(await embedding(ids[2]!)).toBeDefined();
      expect(await jobs(people[1]!)).toMatchObject([{ attempts: 2, last_error: 'embed_' + code, leased_until: null }]);
      expect(await rows('select 1 from public.ai_breaker where open_until is not null or failures > 0')).toEqual([]);
      // Three people once each: the retry is free for them.
      expect((await usage(people[0]!)).embeds).toBe(1);
    });
  }

  it('saves survive a retired model and are sorted once it is repaired', async () => {
    const user = await person();
    const folder = await db.addFolder(user);
    const id = await save(user);
    const retired = fake({ chat: fails('not_configured') });
    for (let i = 0; i < 8; i++) {
      await runFor(user, retired);
      expect(await jobs(user)).toMatchObject([{ attempts: 0, failed_at: null, leased_until: null, last_error: 'chat_not_configured' }]);
      await due();
    }
    // Five in a row open the breaker, which holds back the rest.
    expect(retired.chats).toHaveLength(5);
    expect(await api.rpc('ai_status', {})).toMatchObject({ waiting: 1, last_error: 'chat_not_configured', breaker: { failures: 5 } });
    expect((await link(id)).ai_meta).toBeNull();

    await db.pg.exec(`update public.ai_breaker set open_until = now() - interval '1 second'`);
    expect((await runFor(user, fake({ chat: () => answer({ folder_id: 1 }) }))).done).toEqual([id]);
    expect((await link(id)).ai_meta).toMatchObject(suggests(folder));
    expect((await usage(user)).model_calls).toBe(1);
  });

  it('sorts new saves before it goes through suspect links one by one', async () => {
    const user = await person();
    const folder_id = await db.addFolder(user);
    for (let i = 0; i < 3; i++) await save(user, { title: 'Suspect', folder_id });
    await db.pg.query(`update public.ai_jobs set attempts = 1, last_error = 'embed_unavailable' where user_id = $1`, [user]);
    await save(user, { title: 'New' });
    const order: string[] = [];
    await runFor(user, fake({
      embed: (texts) => { order.push(texts.some((t) => t.includes('Suspect')) ? 'suspect ' + texts.length : 'embed'); },
      chat: () => { order.push('sort'); return answer({ tags: [] }); },
    }));
    expect(order).toEqual(['embed', 'sort', 'suspect 1', 'suspect 1', 'suspect 1']);
  });

  for (const code of ['bad_input', 'bad_output', 'unavailable', 'timeout'] as const) {
    it(`a link whose embedding is always refused (${code}) is still sorted by the model`, async () => {
      const user = await person();
      const folder = await db.addFolder(user);
      const id = await save(user, { title: 'Poison', tags: ['x'] });
      const ai = fake({ embed: fails(code), chat: () => answer({ folder_id: 1 }) });
      for (let i = 0; i < 2; i++) {
        await runFor(user, ai);
        await due();
      }
      expect(ai.chats).toHaveLength(1);
      expect(await link(id)).toMatchObject({ folder_id: user, ai_meta: suggests(folder) });
      // Only the embedding is still tried, and not for ever.
      expect((await jobs(user)).map((j) => j.kind)).toEqual(['embed']);
      for (let i = 0; i < 7; i++) {
        await runFor(user, ai);
        await due();
        await db.pg.exec('truncate public.ai_breaker');
      }
      expect(await jobs(user)).toMatchObject([{ kind: 'embed', attempts: 6, failed_at: expect.any(Date) }]);
    });
  }

  it('a refused text is no outage and costs nothing', async () => {
    const user = await person();
    const id = await save(user);
    const ai = fake({ chat: fails('bad_input') });
    await runFor(user, ai);
    expect(await failures()).toBe(0);
    expect((await budget()).live).toBeCloseTo(0.01, 9);
    await due();
    await runFor(user, ai);
    expect(ai.chats).toHaveLength(2);
    expect((await link(id)).ai_meta).toMatchObject({ outcome: 'kept', output: null });
  });

  it('keeps a good reply when writing down its cost fails', async () => {
    const user = await person();
    const id = await save(user, { title: 'T' });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const shaky: ServerDb = {
      ...api,
      rpc: (name, args) => (name === 'ai_settle' || name === 'ai_breaker_note'
        ? Promise.reject(Object.assign(new Error('secret row'), { code: '57014' })) : api.rpc(name, args)),
    };
    const result = await runFor(user, fake(), { db: shaky });
    expect(result.done).toEqual([id]);
    expect(JSON.stringify(logged.mock.calls)).toContain('57014');
    expect(JSON.stringify(logged.mock.calls)).not.toContain('secret');
    logged.mockRestore();
  });

  it('uses the same answer again when only writing it failed', async () => {
    const user = await person();
    const folder = await db.addFolder(user);
    const id = await save(user);
    let broken = true;
    const shaky: ServerDb = {
      ...api,
      rpc: async <T>(name: string, args: Record<string, unknown>) => {
        if (name === 'apply_sort' && broken) { broken = false; throw new Error('no'); }
        const result = await api.rpc<T>(name, args);
        // The wait is over by the next batch.
        if (name === 'delay_ai_jobs') await due();
        return result;
      },
    };
    const ai = fake({ chat: () => answer({ folder_id: 1 }) });
    expect((await runFor(user, ai, { db: shaky })).done).toEqual([id]);
    expect(ai.chats).toHaveLength(1);
    expect((await link(id)).ai_meta).toMatchObject(suggests(folder));
  });

  it('asks the model at most twice for one link, then keeps it in the Inbox', async () => {
    const user = await person();
    await db.addFolder(user);
    const id = await save(user);
    const refusing: ServerDb = {
      ...api,
      rpc: (name, args) => (name === 'apply_sort' && (args.p_ai_meta as { output: unknown }).output ? Promise.reject(new Error('no')) : api.rpc(name, args)),
    };
    const ai = fake({ chat: () => answer({ folder_id: 1 }) });
    for (let i = 0; i < 3; i++) {
      await runFor(user, ai, { db: refusing });
      await due();
    }
    expect(ai.chats).toHaveLength(2);
    expect((await usage(user)).model_calls).toBe(1);
    expect(await link(id)).toMatchObject({ folder_id: user, ai_meta: { outcome: 'kept', output: null } });
  });

  it('an edit gives the link a fresh start with the model', async () => {
    const user = await person();
    const id = await save(user);
    await runFor(user, fake({ chat: () => 'no' }));
    expect(await jobs(user)).toMatchObject([{ model_calls: 1 }]);
    await edit(user, id, `note = 'More to go on'`);
    expect(await jobs(user)).toMatchObject([{ model_calls: 0, attempts: 0 }]);
  });

  it('a used up allowance waits for the end of the day the call was charged to', async () => {
    const user = await person();
    await save(user);
    let past = false;
    // Charged just before midnight, refused just after.
    const late: ServerDb = {
      ...api,
      rpc: async <T>(name: string, args: Record<string, unknown>) => {
        const r = await api.rpc<T>(name, args);
        if (name === 'ai_charge' && args.p_kind === 'model') { past = true; return { ...r, day: '2026-03-10' }; }
        return r;
      },
    };
    await runFor(user, fake({ chat: fails('quota') }), { db: late });
    expect(past).toBe(true);
    expect(await jobs(user)).toMatchObject([{ attempts: 0, run_after: new Date('2026-03-11T00:00:00Z') }]);
  });

  it('leaves no lease behind when the run itself fails', async () => {
    const user = await person();
    await save(user);
    await expect(runFor(user, fake(), { db: { ...api, links: () => Promise.reject(new Error('down')) } })).rejects.toThrow('down');
    expect(await jobs(user)).toMatchObject([{ attempts: 1, leased_until: null, worker: null }]);
  });

  it('stops before its time is up and releases what it did not reach', async () => {
    const user = await person();
    for (let i = 0; i < 3; i++) await save(user);
    let now = Date.now();
    const ai = fake({ chat: () => { now += 9000; return answer(); } });
    const result = await runFor(user, ai, { now: () => now, maxMs: 45_000 });
    // The third would have 27 s, and may need 30: a call cut short would look like an outage.
    expect(ai.chats.map((c) => c.timeoutMs)).toEqual([SHARED_AI.timeoutsMs.chat, SHARED_AI.timeoutsMs.chat]);
    expect(result).toMatchObject({ waiting: 1 });
    expect(await sorts(user)).toMatchObject([{ attempts: 0, leased_until: null, worker: null }]);
  });
});

// ---------------------------------------------------------------- limits
describe('limits', () => {
  it(`the person's limit delays only their jobs and is reported with the reset time`, async () => {
    const [heavy, other] = [await person(), await person()];
    const waiting = [await save(heavy), await save(heavy)];
    const fine = await save(other);
    await used(heavy, 'model_calls', 30);
    const ai = fake();
    const result = await runAll(ai);
    expect(ai.chats).toHaveLength(1);
    expect(result).toEqual({ done: [fine], waiting: 2, limit: { scope: 'you', resetAt: new Date(midnight()).toISOString() } });
    expect(await jobs(heavy)).toMatchObject(waiting.map((link_id) => ({
      link_id, attempts: 0, leased_until: null, run_after: new Date(midnight()),
    })));
  });

  it('the vote still sorts for someone over their limit', async () => {
    const user = await person();
    await filed(user, await db.addFolder(user), 3);
    await used(user, 'model_calls', 30);
    await save(user);
    const id = await save(user, { title: 'Pasta' });
    expect(await runFor(user, fake())).toMatchObject({ done: [id], waiting: 1, limit: { scope: 'you' } });
  });

  it('going too fast waits a few seconds and is not called a daily limit', async () => {
    const user = await person();
    for (let i = 0; i < 6; i++) await save(user);
    const ai = fake();
    const result = await runFor(user, ai);
    expect(ai.chats).toHaveLength(5);
    expect(result).toMatchObject({ waiting: 1, limit: null });
    const [job] = await sorts(user);
    expect((job!.run_after as Date).getTime() - Date.now()).toBeLessThan(7000);
  });

  it('50 waiting links make at most 30 model calls', async () => {
    const user = await person();
    for (let i = 0; i < 50; i++) await save(user);
    const ai = fake();
    for (let i = 0; i < 9; i++) {
      await runFor(user, ai);
      // A minute later.
      await db.pg.exec(`update public.ai_usage set tokens_at = tokens_at - interval '1 minute'; update public.ai_jobs set run_after = now()`);
    }
    expect(ai.chats).toHaveLength(30);
    expect(await sorts(user)).toHaveLength(20);
  }, SLOW);

  it('new saves use the live budget and older jobs the batch budget', async () => {
    const user = await person();
    await save(user, { title: 'Now', tags: ['x'] });
    await runFor(user, fake({ neurons: 5 }));
    expect(await budget()).toEqual({ live: expect.closeTo(5.01, 6), batch: 0 });
    await db.pg.exec('truncate public.ai_budget');
    await save(user, { title: 'Before', tags: ['x'] });
    await db.pg.exec(`update public.ai_jobs set created_at = now() - interval '11 minutes'`);
    await runFor(user, fake({ neurons: 5 }));
    expect(await budget()).toEqual({ live: 0, batch: expect.closeTo(5.01, 6) });
  });

  it('the schedule leaves jobs under 30 seconds old to the app', async () => {
    const user = await person();
    await save(user);
    const ai = fake();
    expect(await runJobs({ db: api, ai }, { maxMs: 60_000 })).toEqual({ done: [], waiting: 0, limit: null });
    expect(ai.embeds).toEqual([]);
  });
});
