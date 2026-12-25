// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from './db';

let db: TestDb;
beforeAll(async () => { db = await createTestDb(); }, 60_000);
afterAll(async () => { await db?.close(); });

const W1 = '00000000-0000-4000-8000-000000000001';
const W2 = '00000000-0000-4000-8000-000000000002';
const VECTOR = JSON.stringify([1, ...new Array(767).fill(0)]);

/** A link whose job W1 holds, and its updated_at in full precision. */
async function claimed() {
  const user = await db.addUser();
  await db.asUser(user, () => db.pg.query('insert into public.user_ai default values'));
  const link = await db.asUser(user, () => db.addLink(user, { title: 'Pasta' }));
  const { rows } = await db.asService(() => db.pg.query<{ id: number }>('select id from public.claim_ai_jobs($1, 5, $2)', [W1, user]));
  expect(rows).toHaveLength(1);
  return { user, link, seen: await seen(link) };
}
const seen = async (link: string) =>
  (await db.pg.query<{ t: string }>('select updated_at::text as t from public.links where id = $1', [link])).rows[0]!.t;
const store = async (p: { user: string; link: string; seen: string }, worker = W1, hash = 'h1') =>
  (await db.asService(() => db.pg.query<{ r: boolean }>(
    'select public.store_embedding($1, $2, $3, $4, $5, $6, $7) as r', [worker, p.user, p.link, p.seen, VECTOR, hash, 'm']))).rows[0]!.r;
const hash = async (link: string) =>
  (await db.pg.query<{ hash: string }>('select hash from public.link_embeddings where link_id = $1', [link])).rows[0]?.hash;

describe('store_embedding', () => {
  it('stores and replaces while the job is held', async () => {
    const p = await claimed();
    expect(await store(p)).toBe(true);
    expect(await store(p, W1, 'h2')).toBe(true);
    expect(await hash(p.link)).toBe('h2');
  });

  it('refuses another worker', async () => {
    const p = await claimed();
    expect(await store(p, W2)).toBe(false);
    expect(await hash(p.link)).toBeUndefined();
  });

  it('refuses text that changed, also when the job is still held', async () => {
    const p = await claimed();
    await db.pg.exec('alter table public.links disable trigger links_zz_queue_update');
    await db.pg.query(`update public.links set title = 'Rice', updated_at = now() where id = $1`, [p.link]);
    await db.pg.exec('alter table public.links enable trigger links_zz_queue_update');
    expect(await store(p)).toBe(false);
    expect(await store({ ...p, seen: await seen(p.link) })).toBe(true);
  });

  it('refuses a deleted link', async () => {
    const p = await claimed();
    await db.asUser(p.user, () => db.pg.query('update public.links set deleted_at = now(), updated_at = now() where id = $1', [p.link]));
    expect(await store({ ...p, seen: await seen(p.link) })).toBe(false);
  });

  it('refuses once AI is off', async () => {
    const p = await claimed();
    await db.asUser(p.user, () => db.pg.query('update public.user_ai set ai_enabled = false'));
    expect(await store(p)).toBe(false);
  });

  it('is for the server only', async () => {
    const p = await claimed();
    await expect(db.asUser(p.user, () => db.pg.query(
      'select public.store_embedding($1, $2, $3, $4, $5, $6, $7)', [W1, p.user, p.link, p.seen, VECTOR, 'h', 'm']))).rejects.toMatchObject({ code: '42501' });
  });
});
