// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from './db';

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const DENIED = { code: '42501' };
const DAY = 86_400_000;

/** A vector pointing along the first axis, tilted by `lean`: the smaller, the closer to QUERY. */
const vec = (lean: number) => `[1,${lean},${new Array(766).fill(0).join(',')}]`;
const QUERY = vec(0);

const agree = (userId: string) =>
  db.asUser(userId, () => db.pg.query('insert into public.user_ai default values'));

/** What the server does: stores a link's embedding. */
const embed = (userId: string, linkId: string, lean: number) =>
  db.asService(() =>
    db.pg.query(
      `insert into public.link_embeddings (user_id, link_id, embedding, hash, model) values ($1, $2, $3, 'h', 'm')`,
      [userId, linkId, vec(lean)],
    ),
  );

async function saved(userId: string, lean: number, p?: Record<string, unknown>): Promise<string> {
  const id = await db.addLink(userId, p);
  await embed(userId, id, lean);
  return id;
}

async function search(userId: string, filters: Record<string, string> | null = {}, count: number | null = 30) {
  const { rows } = await db.asService(() =>
    db.pg.query<{ id: string; similarity: number }>(
      'select id, similarity from public.search_links($1, $2, $3, $4)', [userId, QUERY, filters, count]),
  );
  return rows;
}

const choices = async (userId: string) =>
  (await db.pg.query<Record<string, unknown>>('select * from public.user_ai where user_id = $1', [userId])).rows;

describe('AI choices', () => {
  it('a person can agree and change their switches but not next_sort_at or agreed_at', async () => {
    const user = await db.addUser();
    const joined = new Date(Date.now() - 100 * DAY);
    await db.pg.query('update auth.users set created_at = $2 where id = $1', [user, joined]);
    await agree(user);

    const [row] = await choices(user);
    expect(row).toMatchObject({ ai_enabled: true, weekly_sort: true, account_created_at: joined });
    const wait = (row!.next_sort_at as Date).getTime() - (row!.agreed_at as Date).getTime();
    expect(wait).toBeGreaterThanOrEqual(-1000);
    expect(wait).toBeLessThan(7 * DAY + 1000);

    await db.asUser(user, async () => {
      await db.pg.query('update public.user_ai set ai_enabled = false, weekly_sort = false');
      const own = await db.pg.query('select ai_enabled, weekly_sort from public.user_ai');
      expect(own.rows).toEqual([{ ai_enabled: false, weekly_sort: false }]);
      for (const sql of [
        'update public.user_ai set next_sort_at = now()',
        'update public.user_ai set agreed_at = now()',
        'update public.user_ai set account_created_at = now()',
        'update public.user_ai set user_id = gen_random_uuid()',
        'delete from public.user_ai',
      ]) {
        await expect(db.pg.query(sql), sql).rejects.toMatchObject(DENIED);
      }
    });

    const other = await db.addUser();
    await db.asUser(other, async () => {
      for (const column of ['agreed_at', 'next_sort_at', 'account_created_at']) {
        await expect(db.pg.query(`insert into public.user_ai (${column}) values (now())`), column)
          .rejects.toMatchObject(DENIED);
      }
      await db.pg.query('insert into public.user_ai (user_id, ai_enabled, weekly_sort) values ($1, true, false)', [other]);
    });
  });

  it('nobody can read or change another person\'s choices or embeddings', async () => {
    const a = await db.addUser();
    const b = await db.addUser();
    await agree(a);
    const link = await saved(a, 0.1);

    await db.asUser(b, async () => {
      expect((await db.pg.query('select * from public.user_ai')).rows).toEqual([]);
      expect((await db.pg.query('select * from public.link_embeddings')).rows).toEqual([]);
      expect((await db.pg.query('update public.user_ai set ai_enabled = false')).affectedRows).toBe(0);
      await expect(db.pg.query('insert into public.user_ai (user_id) values ($1)', [a]))
        .rejects.toThrow(/row-level security/);
    });
    expect((await choices(a))[0]).toMatchObject({ ai_enabled: true });
    const own = await db.asUser(a, () => db.pg.query('select link_id from public.link_embeddings'));
    expect(own.rows).toEqual([{ link_id: link }]);
  });

  it("clients can't write embeddings", async () => {
    const user = await db.addUser();
    const link = await saved(user, 0.1);
    const bare = await db.addLink(user);
    await db.asUser(user, async () => {
      for (const sql of [
        `insert into public.link_embeddings (user_id, link_id) values ('${user}', '${bare}')`,
        `update public.link_embeddings set hash = 'x' where link_id = '${link}'`,
        'delete from public.link_embeddings',
      ]) {
        await expect(db.pg.query(sql), sql).rejects.toMatchObject(DENIED);
      }
    });
  });

  it('gives each role only what it needs', async () => {
    const { rows } = await db.pg.query(
      `select r, t, p from unnest(array['anon', 'authenticated']) r,
         unnest(array['user_ai', 'link_embeddings']) t,
         unnest(array['select', 'insert', 'update', 'delete', 'truncate', 'references', 'trigger']) p
       where has_table_privilege(r, 'public.' || t, p) order by 1, 2, 3`);
    expect(rows).toEqual([
      { r: 'authenticated', t: 'link_embeddings', p: 'select' },
      { r: 'authenticated', t: 'user_ai', p: 'select' },
    ]);
    const callable = await db.pg.query(
      `select r, p.proname from unnest(array['anon', 'authenticated']) r, pg_proc p
       where p.pronamespace = 'public'::regnamespace and p.proname in ('search_links', 'bp_user_ai_account')
         and has_function_privilege(r, p.oid, 'execute')`);
    expect(callable.rows).toEqual([]);
  });

  it('deleting the account removes choices and embeddings', async () => {
    const user = await db.addUser();
    await agree(user);
    await saved(user, 0.1);
    await db.pg.query('delete from auth.users where id = $1', [user]);
    const { rows } = await db.pg.query(
      `select (select count(*) from public.user_ai where user_id = $1)::int as choices,
         (select count(*) from public.link_embeddings where user_id = $1)::int as embeddings`, [user]);
    expect(rows).toEqual([{ choices: 0, embeddings: 0 }]);
  });
});

describe('search over link_embeddings', () => {
  it("search returns only that person's live links, nearest first, with platform and date filters", async () => {
    const a = await db.addUser();
    const b = await db.addUser();
    const far = await saved(a, 0.9, { platform: 'YouTube', created_at: '2026-01-01T00:00:00Z' });
    const near = await saved(a, 0.1, { platform: 'Instagram', created_at: '2026-03-01T00:00:00Z' });
    const middle = await saved(a, 0.5, { platform: 'YouTube', created_at: '2026-02-01T00:00:00Z' });
    await saved(a, 0, { deleted_at: '2026-01-02T00:00:00Z' });
    await db.addLink(a);
    await saved(b, 0);
    // A row filed under the wrong person must not expose the link.
    await embed(a, await db.addLink(b), 0);

    const hits = await search(a);
    expect(hits.map((h) => h.id)).toEqual([near, middle, far]);
    expect(hits[0]!.similarity).toBeCloseTo(1 / Math.sqrt(1.01), 3);
    const ids = async (filters: Record<string, string> | null, count?: number | null) =>
      (await search(a, filters, count)).map((h) => h.id);
    expect(await ids({ platform: 'YouTube' })).toEqual([middle, far]);
    expect(await ids({ after: '2026-02-01T00:00:00Z' })).toEqual([near, middle]);
    expect(await ids({ before: '2026-02-01T00:00:00Z' })).toEqual([far]);
    expect(await ids(null, null)).toEqual([near, middle, far]);
    expect(await ids({}, 1)).toEqual([near]);
    await expect(db.asUser(a, () => db.pg.query('select * from public.search_links($1, $2, $3, 5)', [a, QUERY, {}])))
      .rejects.toMatchObject(DENIED);
  });

  it('related_links and revisit_picks read the new table', async () => {
    const user = await db.addUser();
    const old = { created_at: '2026-01-01T00:00:00Z' };
    const source = await saved(user, 0, old);
    const far = await saved(user, 0.9, old);
    const near = await saved(user, 0.1, old);
    await saved(user, 0, { ...old, deleted_at: '2026-01-02T00:00:00Z' });
    await db.addLink(user, old);

    await db.asUser(user, async () => {
      const ids = async (sql: string, params: unknown[] = []) =>
        (await db.pg.query<{ id: string }>(sql, params)).rows.map((r) => r.id);
      expect(await ids('select id from public.related_links($1)', [source])).toEqual([near, far]);
      // The centre of the three leans about 0.33, so the nearest save to it comes first.
      expect(await ids('select id from public.revisit_picks()')).toEqual([near, source, far]);
    });
  });

  it('old calls to match_links and set_link_embeddings are accepted and do nothing', async () => {
    const user = await db.addUser();
    const link = await saved(user, 0.1);
    await db.asUser(user, async () => {
      const stored = await db.pg.query('select public.set_link_embeddings($1::text::jsonb) as n',
        [JSON.stringify([{ id: link, embedding: QUERY, hash: 'new' }])]);
      expect(stored.rows).toEqual([{ n: 0 }]);
      const hits = await db.pg.query('select * from public.match_links($1::text::extensions.vector, $2)', [QUERY, user]);
      expect(hits.rows).toEqual([]);
    });
    const { rows } = await db.pg.query('select hash from public.link_embeddings where link_id = $1', [link]);
    expect(rows).toEqual([{ hash: 'h' }]);
    const columns = await db.pg.query(
      `select column_name from information_schema.columns
       where table_schema = 'public' and table_name = 'links' and column_name like 'embedding%'`);
    expect(columns.rows).toEqual([]);
  });
});
