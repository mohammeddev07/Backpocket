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

const SLOW = 20_000;
const FULL = { code: 'BP001', message: 'Your account is full. Delete some saves to make room.' };
const TOO_MANY = { code: 'BP002', message: 'Too many changes today. Syncing will continue tomorrow.' };
const T0 = '2026-01-01T00:00:00.000Z';
const T0_PLUS_5S = '2026-01-01T00:00:05.000Z';

type Table = 'folders' | 'links' | 'plans';

const INSERTS: Record<Table, string> = {
  folders: `insert into public.folders (id, name, updated_at, deleted_at)
    select gen_random_uuid(), 'Folder', $2, $3 from generate_series(1, $1::int)`,
  links: `insert into public.links (id, folder_id, url, normalized_url, updated_at, deleted_at)
    select gen_random_uuid(), auth.uid(), 'https://example.com/a', 'https://example.com/a', $2, $3
    from generate_series(1, $1::int)`,
  plans: `insert into public.plans (id, folder_id, title, updated_at, deleted_at)
    select gen_random_uuid(), auth.uid(), 'Plan', $2, $3 from generate_series(1, $1::int)`,
};

/** Adds rows in one statement, as whoever is signed in. */
const add = (table: Table, count: number, deleted = false) =>
  db.pg.query(INSERTS[table], [count, T0, deleted ? T0 : null]);

/** The write a device makes: every column, whether or not the row exists yet. */
const push = (ids: string[], p: { title?: string; updatedAt?: string; deletedAt?: string | null } = {}) =>
  db.pg.query(
    `insert into public.links (id, user_id, folder_id, url, normalized_url, title, updated_at, deleted_at)
     select id, auth.uid(), auth.uid(), 'https://example.com/a', 'https://example.com/a', $2, $3::timestamptz, $4::timestamptz
     from unnest($1::uuid[]) id
     on conflict (id) do update set title = excluded.title, updated_at = excluded.updated_at, deleted_at = excluded.deleted_at`,
    [ids, p.title ?? null, p.updatedAt ?? T0_PLUS_5S, p.deletedAt ?? null],
  );

const newIds = (count: number) => Array.from({ length: count }, () => crypto.randomUUID());

async function someLinks(count: number): Promise<string[]> {
  const { rows } = await db.pg.query<{ id: string }>(
    'select id from public.links where user_id = auth.uid() and deleted_at is null limit $1', [count]);
  return rows.map((r) => r.id);
}

async function counts(table: Table, userId: string) {
  const { rows } = await db.pg.query<{ live: number; total: number }>(
    `select count(*) filter (where deleted_at is null)::int as live, count(*)::int as total
     from public.${table} where user_id = $1`, [userId]);
  return rows[0]!;
}

async function changeCount(userId: string): Promise<number | undefined> {
  const { rows } = await db.pg.query<{ change_count: number }>(
    'select change_count from public.sync_state where user_id = $1', [userId]);
  return rows[0]?.change_count;
}

/** Puts an account's counter at a value, `daysAgo` UTC days back. */
const setCounter = (userId: string, count: number, daysAgo = 0) =>
  db.pg.query(
    `insert into public.sync_state as s (user_id, change_day, change_count)
     values ($1, (clock_timestamp() at time zone 'UTC')::date - $3::int, $2)
     on conflict (user_id) do update set change_day = excluded.change_day, change_count = excluded.change_count`,
    [userId, count, daysAgo],
  );

/** Runs as a signed-in user and undoes everything after, so tests can share a full account. */
const trial = <T>(userId: string, fn: () => Promise<T>): Promise<T> =>
  db.asUser(userId, async () => {
    await db.pg.exec('begin');
    try {
      return await fn();
    } finally {
      await db.pg.exec('rollback');
    }
  });

/** Expects a refusal inside a trial and leaves the transaction usable. */
async function refused(write: () => Promise<unknown>, error: { code: string; message: string }) {
  await db.pg.exec('savepoint before_write');
  await expect(write()).rejects.toMatchObject(error);
  await db.pg.exec('rollback to savepoint before_write');
}

async function asService<T>(fn: () => Promise<T>): Promise<T> {
  await db.pg.exec('set role service_role');
  try {
    return await fn();
  } finally {
    await db.pg.exec('reset role');
  }
}

describe('row limits', () => {
  let full: string;
  beforeAll(async () => {
    full = await db.addUser();
    await db.asUser(full, () => add('links', 10_000));
    await db.pg.exec('analyze public.links');
  }, SLOW);

  it('refuses the 10,001st link with BP001 and keeps the first 10,000', async () => {
    await trial(full, async () => {
      await refused(() => add('links', 1), FULL);
      await refused(() => push(newIds(1)), FULL);
    });
    expect(await counts('links', full)).toEqual({ live: 10_000, total: 10_000 });
  });

  it('a refused batch saves none of its rows', async () => {
    await trial(full, async () => {
      const [existing] = await someLinks(1);
      await refused(() => push([existing!, ...newIds(1)], { title: 'edited' }), FULL);
      const { rows } = await db.pg.query('select title from public.links where id = $1', [existing]);
      expect(rows).toEqual([{ title: null }]);
      expect(await changeCount(full)).toBe(10_000);
    });
  });

  it('deleting a link makes room for a new one', async () => {
    await trial(full, async () => {
      await push(await someLinks(1), { deletedAt: T0_PLUS_5S });
      await add('links', 1);
      await refused(() => add('links', 1), FULL);
      expect(await counts('links', full)).toEqual({ live: 10_000, total: 10_001 });
    });
  });

  it('refuses the 20,001st row counting deleted ones', async () => {
    await trial(full, async () => {
      await add('links', 10_000, true);
      await refused(() => add('links', 1, true), FULL);
      await push(await someLinks(1), { deletedAt: T0_PLUS_5S });
      await refused(() => add('links', 1), FULL);
      expect((await counts('links', full)).total).toBe(20_000);
    });
  }, SLOW);

  it('still allows edits and deletes when the account is full', async () => {
    await trial(full, async () => {
      const ids = await someLinks(200);
      await push(ids, { title: 'edited' });
      await push(ids, { title: 'edited', deletedAt: T0_PLUS_5S });
      expect((await counts('links', full)).live).toBe(9_800);
    });
  });

  it('undoing a delete works at the limit, but adds no room for new links', async () => {
    await trial(full, async () => {
      const ids = await someLinks(5);
      await push(ids, { deletedAt: T0_PLUS_5S });
      await add('links', 5);
      await push(ids);
      expect(await counts('links', full)).toEqual({ live: 10_005, total: 10_005 });
      await refused(() => add('links', 1), FULL);
      // A save made and deleted offline still syncs: it takes up no live room.
      await add('links', 1, true);
    });
  });

  it('limits folders to 500 and plans to 200, and twice that with deleted ones', async () => {
    const user = await db.addUser();
    for (const [table, limit] of [['folders', 500], ['plans', 200]] as const) {
      await trial(user, async () => {
        await add(table, limit);
        await refused(() => add(table, 1), FULL);
        await add(table, limit, true);
        await refused(() => add(table, 1, true), FULL);
        expect(await counts(table, user), table).toEqual({ live: limit, total: limit * 2 });
      });
    }
  });

  it('one user\'s limit never affects another user', async () => {
    const other = await db.addUser();
    await trial(other, async () => {
      await add('links', 1);
      expect(await changeCount(other)).toBe(1);
    });
    await setCounter(other, 50_000);
    await trial(full, () => push([crypto.randomUUID()], { deletedAt: T0 }));
  });

  it('the service role is not limited', async () => {
    const link = await db.addLink(full);
    try {
      const before = await changeCount(full);
      await setCounter(full, 50_000);
      await asService(async () => {
        const id = await db.addLink(full);
        await db.pg.query('update public.links set updated_at = now() where id = $1', [id]);
        await db.pg.query('delete from public.links where id = $1', [id]);
      });
      expect(await changeCount(full)).toBe(50_000);
      await setCounter(full, before!);
    } finally {
      await db.pg.query('delete from public.links where id = $1', [link]);
    }
  });
});

describe('daily change limit', () => {
  it('counts every inserted and updated row, even when synced_at stays put', async () => {
    const user = await db.addUser();
    await trial(user, async () => {
      const ids = newIds(3);
      await push(ids);
      expect(await changeCount(user)).toBe(3);
      await push([...ids, crypto.randomUUID()]);
      expect(await changeCount(user)).toBe(7);
      const seen = () => db.pg.query('select changed_at::text from public.sync_state').then((r) => r.rows);
      const before = await seen();
      await db.pg.query(`select public.set_link_embeddings(jsonb_build_array(jsonb_build_object('id', $1::text, 'hash', 'x')))`, [ids[0]]);
      expect(await changeCount(user)).toBe(8);
      expect(await seen()).toEqual(before);
      // Changing ids does not hide a row from the counter.
      await db.pg.query('update public.links set id = gen_random_uuid()');
      expect(await changeCount(user)).toBe(12);
      await add('folders', 1);
      await add('plans', 1);
      expect(await changeCount(user)).toBe(14);
    });
  });

  it('refuses more than 50,000 changed rows in a day with BP002, and allows them the next day', async () => {
    const user = await db.addUser();
    const link = await db.addLink(user, { updated_at: T0 });
    await setCounter(user, 49_999);
    await db.asUser(user, () => push([link]));
    expect(await changeCount(user)).toBe(50_000);
    await trial(user, async () => {
      await refused(() => add('links', 1), TOO_MANY);
      await refused(() => push([link]), TOO_MANY);
      await refused(() => db.pg.query(`update public.links set title = 'same updated_at'`), TOO_MANY);
    });
    await setCounter(user, 50_000, 1);
    await db.asUser(user, () => add('links', 2));
    expect(await changeCount(user)).toBe(2);
  });

  it('a write that changes no rows is neither counted nor refused', async () => {
    const user = await db.addUser();
    const link = await db.addLink(user, { updated_at: T0_PLUS_5S });
    await setCounter(user, 50_000);
    await db.asUser(user, async () => {
      await push([link], { updatedAt: T0 });
      await push([]);
      await db.pg.query('update public.links set title = null where false');
    });
    expect(await changeCount(user)).toBe(50_000);
  });

  it('deleting rows for good does not reset the counter', async () => {
    const user = await db.addUser();
    await trial(user, async () => {
      for (let i = 0; i < 3; i++) {
        await add('links', 10);
        await db.pg.query('delete from public.links');
      }
      expect(await changeCount(user)).toBe(30);
    });
  });
});

describe('ways around the limits', () => {
  it('a user cannot change their own counter', async () => {
    const user = await db.addUser();
    await db.addLink(user);
    for (const sql of [
      'update public.sync_state set change_count = 0',
      'delete from public.sync_state',
      `insert into public.sync_state (user_id) values (gen_random_uuid())`,
    ]) {
      await expect(db.asUser(user, () => db.pg.query(sql)), sql).rejects.toThrow(/permission denied for table sync_state/);
    }
    const { rows } = await db.pg.query(
      `select r from unnest(array['anon', 'authenticated']) r
       where has_function_privilege(r, 'public.bp_record_changes(uuid[], integer[], uuid[])', 'execute')`);
    expect(rows).toEqual([]);
  });

  it('a user cannot put rows in another account or move their own there', async () => {
    const a = await db.addUser();
    const b = await db.addUser();
    const link = await db.addLink(a);
    await expect(db.asUser(a, () => db.addLink(b))).rejects.toThrow(/row-level security/);
    await db.asUser(a, () => db.pg.query('update public.links set user_id = $1', [b]));
    const { rows } = await db.pg.query('select user_id from public.links where id = $1', [link]);
    expect(rows).toEqual([{ user_id: a }]);
    expect(await changeCount(b)).toBeUndefined();
  });

  it('refuses oversized tags, ai_meta and plan items', async () => {
    const user = await db.addUser();
    const tags = (count: number, length: number) => Array.from({ length: count }, () => 'x'.repeat(length));
    const plan = (p: { items?: string; model?: string }) =>
      db.pg.query(
        `insert into public.plans (id, user_id, folder_id, title, items, model) values (gen_random_uuid(), $1, $1, 'Plan', $2, $3)`,
        [user, p.items ?? '[]', p.model ?? '']);
    const items = (length: number) => JSON.stringify([{ text: 'x'.repeat(length) }]);

    await db.asUser(user, async () => {
      await db.addLink(user, { tags: tags(50, 40) });
      await db.addLink(user, { ai_meta: { note: 'x'.repeat(8_000) } });
      await plan({ items: items(260_000) });

      const links: Array<[string, Record<string, unknown>]> = [
        ['links_tags_size', { tags: tags(51, 1) }],
        ['links_tags_size', { tags: tags(50, 41) }],
        ['links_ai_meta_size', { ai_meta: { note: 'x'.repeat(8_192) } }],
        ['links_platform_size', { platform: 'x'.repeat(101) }],
        ['links_embedding_hash_size', { embedding_hash: 'x'.repeat(101) }],
      ];
      for (const [constraint, p] of links) {
        await expect(db.addLink(user, p), constraint).rejects.toMatchObject({ code: '23514', constraint });
      }
      await expect(plan({ items: items(262_144) })).rejects.toMatchObject({ code: '23514', constraint: 'plans_items_size' });
      await expect(plan({ model: 'x'.repeat(101) })).rejects.toMatchObject({ code: '23514', constraint: 'plans_model_size' });
    });
  });
});
