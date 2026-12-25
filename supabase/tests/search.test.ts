// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from './db';

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
  // A table this small is scanned exactly whatever indexes it has. Penalising
  // sorts makes the planner use an index that returns rows already ordered, as it
  // can once the table is large. With iterative scans off, such an index loses
  // rows; this build turns them on, which would hide that.
  await db.pg.exec('set enable_sort = off; set hnsw.iterative_scan = off');
});
afterAll(async () => {
  await db?.close();
});

// The search query points along the first axis; a link's `lean` tilts it away,
// so a smaller lean is a closer match.
const QUERY = `[1,${new Array(767).fill(0).join(',')}]`;

async function seed(userId: string, count: number, lean: number): Promise<string[]> {
  const { rows } = await db.pg.query<{ id: string }>(
    `with new as (
       select gen_random_uuid() as id, g from generate_series(1, $2::int) g
     ), saved as (
       insert into public.links (id, user_id, folder_id, url, normalized_url, created_at)
       select id, $1::uuid, $1::uuid, 'https://example.com/' || g, 'https://example.com/' || g,
              now() - interval '30 days'
       from new
     )
     insert into public.link_embeddings (user_id, link_id, embedding)
     select $1::uuid, id, (array[1, $3::real + g * 0.0001]::real[] || array_fill(0::real, array[766]))::extensions.halfvec(768)
     from new
     returning link_id as id`,
    [userId, count, lean],
  );
  return rows.map((r) => r.id);
}

// One person with a few saves, among someone else's many closer ones.
async function crowded() {
  const a = await db.addUser();
  const b = await db.addUser();
  const mine = await seed(a, 30, 0.5);
  const theirs = await seed(b, 500, 0);
  await db.pg.exec('analyze public.links; analyze public.link_embeddings');
  return { a, mine: mine.sort(), theirs };
}

async function ids(userId: string, sql: string, params: unknown[]): Promise<string[]> {
  const { rows } = await db.asUser(userId, () => db.pg.query<{ id: string }>(sql, params));
  return rows.map((r) => r.id).sort();
}

describe('per-user search', () => {
  it('has no index shared across users or left unused', async () => {
    const { rows } = await db.pg.query<{ indexname: string }>(
      `select indexname from pg_indexes where schemaname = 'public' and indexname = any($1)`,
      [['links_embedding_hnsw', 'folders_user_updated', 'links_user_updated', 'plans_user_updated', 'links_user_normalized_url']],
    );
    expect(rows.map((r) => r.indexname)).toEqual([]);
    const vectorIndexes = await db.pg.query(
      `select indexname from pg_indexes where schemaname = 'public' and indexdef ~ 'hnsw|ivfflat'`);
    expect(vectorIndexes.rows).toEqual([]);
    const kept = await db.pg.query<{ indexname: string }>(
      `select indexname from pg_indexes where schemaname = 'public' and indexname = any($1) order by 1`,
      [['links_user_synced', 'links_user_folder', 'plans_user_folder']],
    );
    expect(kept.rows.map((r) => r.indexname)).toEqual(['links_user_folder', 'links_user_synced', 'plans_user_folder']);
  });

  it("finds all of a user's matches when other users have closer ones", async () => {
    const { a, mine } = await crowded();
    const { rows } = await db.asService(() => db.pg.query<{ id: string }>(
      `select id from public.search_links($1, $2, '{}', 30)`, [a, QUERY]));
    expect(rows.map((r) => r.id).sort()).toEqual(mine);
  });

  it("related_links and revisit_picks return only the caller's links", async () => {
    const { a, mine, theirs } = await crowded();
    const source = mine[0]!;
    expect(await ids(a, 'select id from public.related_links($1, 50)', [source])).toEqual(
      mine.filter((id) => id !== source),
    );
    expect(await ids(a, 'select id from public.related_links($1, 50)', [theirs[0]])).toEqual([]);
    expect(await ids(a, 'select id from public.revisit_picks(7, 10, 50)', [])).toEqual(mine);
  });
});
