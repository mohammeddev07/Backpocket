// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from './db';

// One database per file (applying the migrations is the slow part); each test
// makes its own users, so tests don't see each other's rows.
let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const T0 = '2026-01-01T00:00:00.000Z';
const T0_PLUS_5S = '2026-01-01T00:00:05.000Z';

async function linkRow(id: string) {
  const { rows } = await db.pg.query<{ title: string; folder_id: string; synced_at: string }>(
    'select title, folder_id, synced_at::text as synced_at from public.links where id = $1',
    [id],
  );
  return rows[0]!;
}

// The same shape of write a device makes when it pushes an edit.
function push(userId: string, linkId: string, title: string, updatedAt: string) {
  return db.asUser(userId, () =>
    db.pg.query(
      `insert into public.links (id, folder_id, url, normalized_url, title, updated_at)
       values ($1, $2, 'https://example.com/a', 'https://example.com/a', $3, $4)
       on conflict (id) do update set title = excluded.title, updated_at = excluded.updated_at`,
      [linkId, userId, title, updatedAt],
    ),
  );
}

// A server-side change: 1 ms after the stored row, so any real edit beats it.
async function automaticMove(linkId: string, folderId: string) {
  await db.pg.query(
    `update public.links set folder_id = $2, updated_at = updated_at + interval '1 millisecond' where id = $1`,
    [linkId, folderId],
  );
}

describe('sync rules in the real migrations', () => {
  it('applies every migration to an empty database', async () => {
    // favorite comes from a later migration, sync_state from the last ones.
    await expect(db.pg.query('select favorite from public.links, public.sync_state')).resolves.toBeDefined();
  });

  it('drops an update older than the stored row', async () => {
    const user = await db.addUser();
    const link = await db.addLink(user, { title: 'new', updated_at: T0_PLUS_5S });
    await push(user, link, 'old', T0);
    expect((await linkRow(link)).title).toBe('new');
  });

  it('accepts an automatic change stamped 1 ms after the stored row', async () => {
    const user = await db.addUser();
    const target = await db.addFolder(user);
    const link = await db.addLink(user, { updated_at: T0 });
    const before = await linkRow(link);
    // PGlite's clock only ticks every millisecond, so let it move on first.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await automaticMove(link, target);
    expect((await linkRow(link)).folder_id).toBe(target);
    const { rows } = await db.pg.query<{ newer: boolean }>(
      'select synced_at > $2::timestamptz as newer from public.links where id = $1',
      [link, before.synced_at],
    );
    expect(rows[0]!.newer).toBe(true);
  });

  it('a real edit made before an automatic change still wins', async () => {
    const user = await db.addUser();
    const target = await db.addFolder(user);
    const link = await db.addLink(user, { title: 'saved', updated_at: T0 });
    await automaticMove(link, target);
    await push(user, link, 'typed offline', T0_PLUS_5S);
    expect((await linkRow(link)).title).toBe('typed offline');
  });

  it("one user cannot read another user's links", async () => {
    const a = await db.addUser();
    const b = await db.addUser();
    await db.addLink(a);
    const readA = () => db.pg.query('select id from public.links where user_id = $1', [a]);
    expect((await db.asUser(a, readA)).rows).toHaveLength(1);
    expect((await db.asUser(b, readA)).rows).toHaveLength(0);
    const pull = (userId: string) =>
      db.asUser(userId, () =>
        db.pg.query<{ data: { links: unknown[] } }>('select public.pull_changes() as data'),
      );
    expect((await pull(a)).rows[0]!.data.links).toHaveLength(1);
    expect((await pull(b)).rows[0]!.data.links).toHaveLength(0);
  });
});
