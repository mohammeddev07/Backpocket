// @vitest-environment node
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isInvalidRow, toServer } from '../../src/data/supabaseStore';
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

async function bytes(userId: string) {
  const { rows } = await db.pg.query<{ stored: number; changed: number }>(
    'select stored_bytes::int as stored, change_bytes::int as changed from public.sync_state where user_id = $1', [userId]);
  return rows[0];
}

const setStored = (userId: string, size: number) =>
  db.pg.query('update public.sync_state set stored_bytes = $2 where user_id = $1', [userId, size]);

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
      expect(await changeCount(other)).toBe(10);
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
      const ids = newIds(20);
      await push(ids);
      expect(await changeCount(user)).toBe(20);
      await push([...ids, ...newIds(11)]);
      expect(await changeCount(user)).toBe(51);
      const seen = () => db.pg.query('select changed_at::text from public.sync_state').then((r) => r.rows);
      const before = await seen();
      await db.pg.query(
        `select public.set_link_embeddings((select jsonb_agg(jsonb_build_object('id', id, 'hash', 'x')) from unnest($1::uuid[]) id))`, [ids]);
      expect(await changeCount(user)).toBe(71);
      expect(await seen()).toEqual(before);
      // Changing ids does not hide a row from the counters.
      const size = await bytes(user);
      await db.pg.query('update public.links set id = gen_random_uuid()');
      expect(await changeCount(user)).toBe(102);
      expect((await bytes(user))!.stored).toBe(size!.stored);
      await add('folders', 12);
      await add('plans', 13);
      expect(await changeCount(user)).toBe(127);
    });
  });

  it('a small write costs 10, so single-row writes cannot flood the signals', async () => {
    const user = await db.addUser();
    await trial(user, async () => {
      const ids = newIds(1);
      await push(ids);
      expect(await changeCount(user)).toBe(10);
      await push(ids);
      expect(await changeCount(user)).toBe(20);
      await db.pg.query(`update public.links set title = 'same updated_at'`);
      expect(await changeCount(user)).toBe(30);
    });
  });

  it('refuses more than 50,000 changed rows in a day with BP002, and allows them the next day', async () => {
    const user = await db.addUser();
    const link = await db.addLink(user, { updated_at: T0 });
    await setCounter(user, 49_990);
    await db.asUser(user, () => push([link]));
    expect(await changeCount(user)).toBe(50_000);
    await trial(user, async () => {
      await refused(() => add('links', 1), TOO_MANY);
      await refused(() => push([link]), TOO_MANY);
      await refused(() => db.pg.query(`update public.links set title = 'same updated_at'`), TOO_MANY);
    });
    await setCounter(user, 50_000, 1);
    await db.asUser(user, () => add('links', 12));
    expect(await changeCount(user)).toBe(12);
  });

  it('refuses more than 100 MB of written rows in a day with BP002, and allows them the next day', async () => {
    const user = await db.addUser();
    const link = await db.addLink(user, { updated_at: T0 });
    await db.asUser(user, () => push([link]));
    const row = (await bytes(user))!.changed;
    expect(row).toBeGreaterThan(0);
    await db.pg.query('update public.sync_state set change_bytes = 104857600 - $2::int where user_id = $1', [user, row]);
    await db.asUser(user, () => push([link]));
    await trial(user, () => refused(() => push([link]), TOO_MANY));
    expect((await bytes(user))!.changed).toBe(104_857_600);
    await db.pg.query('update public.sync_state set change_day = change_day - 1 where user_id = $1', [user]);
    await db.asUser(user, () => push([link]));
    expect((await bytes(user))!.changed).toBe(row);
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

describe('stored bytes', () => {
  const LIMIT = 31_457_280;
  const note = (length: number) => db.pg.query('update public.links set note = $1, updated_at = clock_timestamp()', ['x'.repeat(length)]);

  it('follows inserts, growing, shrinking and deletes back to 0', async () => {
    const user = await db.addUser();
    await trial(user, async () => {
      const stored = async () => (await bytes(user))!.stored;
      await add('links', 3);
      const start = await stored();
      expect(start).toBeGreaterThan(0);
      // Long enough to be compressed on disk, which must not change the size counted.
      await note(5_000);
      expect(await stored()).toBe(start + 15_000);
      await push(await someLinks(3), { deletedAt: T0_PLUS_5S });
      expect(await stored()).toBe(start + 15_000);
      await note(1_000);
      expect(await stored()).toBe(start + 3_000);
      await add('folders', 2);
      await add('plans', 2);
      await db.pg.query(`update public.plans set items = $1, updated_at = clock_timestamp()`, [JSON.stringify([{ text: 'x'.repeat(9_000) }])]);
      await db.pg.query(`update public.links set tags = '{a,b}', ai_meta = '{"a": 1}'`);
      expect(await stored()).toBeGreaterThan(start + 21_000);
      for (const table of ['folders', 'plans', 'links']) await db.pg.query(`delete from public.${table}`);
      expect(await stored()).toBe(0);
    });
  });

  it('refuses writes that grow the account past 30 MB, and no others', async () => {
    const user = await db.addUser();
    await db.asUser(user, () => add('links', 2));
    for (const size of [LIMIT, LIMIT + 5_000_000]) {
      await setStored(user, size);
      await trial(user, async () => {
        await refused(() => add('links', 1), FULL);
        await refused(() => note(10), FULL);
        const ids = await someLinks(2);
        await push(ids, { deletedAt: T0_PLUS_5S });
        await push(ids);
        await db.pg.query(`update public.links set status = 'done', updated_at = clock_timestamp()`);
        await db.pg.query(`update public.links set status = 'unread', updated_at = clock_timestamp()`);
        await db.pg.query(`update public.links set url = 'a', updated_at = clock_timestamp()`);
        expect((await bytes(user))!.stored).toBeLessThan(size);
        await db.pg.query('delete from public.links where id = $1', [ids[0]]);
      });
    }
    await setStored(user, LIMIT - 20);
    await trial(user, async () => {
      await note(10);
      expect((await bytes(user))!.stored).toBe(LIMIT);
    });
  });

  it('service role writes keep the size right without being limited', async () => {
    const user = await db.addUser();
    await setCounter(user, 0);
    await asService(async () => {
      const id = await db.addLink(user);
      const start = (await bytes(user))!;
      expect(start.changed).toBe(0);
      // updated_at stays put, so nothing is signalled, but the size still moves.
      await db.pg.query('update public.links set note = $2 where id = $1', [id, 'x'.repeat(100)]);
      expect(await bytes(user)).toEqual({ stored: start.stored + 100, changed: 0 });
      await setStored(user, LIMIT);
      await db.pg.query('update public.links set note = $2 where id = $1', [id, 'x'.repeat(200)]);
      expect((await bytes(user))!.stored).toBe(LIMIT + 100);
      await setStored(user, start.stored + 200);
      await db.pg.query('delete from public.links where id = $1', [id]);
      expect((await bytes(user))!.stored).toBe(0);
    });
  });

  it('deleting an account removes everything and leaves no sync_state row', async () => {
    const user = await db.addUser();
    await db.asUser(user, async () => {
      for (const table of ['folders', 'links', 'plans'] as const) await add(table, 2);
    });
    await db.pg.query('delete from auth.users where id = $1', [user]);
    expect(await bytes(user)).toBeUndefined();
    for (const table of ['folders', 'links', 'plans'] as const) expect((await counts(table, user)).total).toBe(0);
  });

  it('the migration fills in the size of existing accounts', async () => {
    const [a, b] = [await db.addUser(), await db.addUser()];
    for (const user of [a, b]) {
      await db.asUser(user, async () => {
        for (const table of ['folders', 'links', 'plans'] as const) await add(table, 2);
        await note(3_000);
      });
    }
    const before = [await bytes(a), await bytes(b)];
    await setStored(a, 5_000_000);
    await db.pg.query('delete from public.sync_state where user_id = $1', [b]);
    const sql = await readFile(new URL('../migrations/20261224000003_storage_limits.sql', import.meta.url), 'utf8');
    await db.pg.exec(sql.slice(sql.lastIndexOf('do $$')));
    expect((await bytes(a))!.stored).toBe(before[0]!.stored);
    expect((await bytes(b))!.stored).toBe(before[1]!.stored);
  });
});

describe('what the app sends', () => {
  it('a row at fault is told apart from a missing session', async () => {
    const [a, b] = [await db.addUser(), await db.addUser()];
    const theirs = await db.addLink(b);
    /** Like PostgREST: rows arrive as JSON text and are upserted by id. */
    const push = async (p: Record<string, unknown>, role = 'authenticated') => {
      const row = toServer('links', {
        id: crypto.randomUUID(), folderId: a, url: 'https://example.com', platform: 'Link', title: null, titleSource: null, note: null,
        sharedText: null, thumbnailUrl: null, tags: [], status: 'unread', openedAt: null, aiMeta: null,
        createdAt: 1000, updatedAt: 1000, deletedAt: null, ...p,
      }, a);
      const cols = Object.keys(row).join(', ');
      return db.asUser(a, async () => {
        await db.pg.exec(`set role ${role}`);
        return db.pg.query(`insert into public.links (${cols}) select ${cols} from json_populate_recordset(null::public.links, $1::text::json)
          on conflict (id) do update set note = excluded.note`, [JSON.stringify([row])]).then(() => null, (e: unknown) => e);
      });
    };
    expect(await push({ createdAt: 1.7e18 })).toBeNull();
    for (const [p, code] of [
      [{ note: 'n'.repeat(5001) }, '23514'],
      [{ note: '\ud83d' }, '22P02'],
      [{ note: 'a\0b' }, '22P05'],
      [{ updatedAt: NaN }, '22007'],
      [{ id: theirs }, '42501'],
    ] as const) {
      const e = await push(p);
      expect(e, JSON.stringify(p).slice(0, 40)).toMatchObject({ code });
      expect(isInvalidRow(e)).toBe(true);
    }
    const signedOut = await push({}, 'anon');
    expect(signedOut).toMatchObject({ code: '42501' });
    expect(isInvalidRow(signedOut)).toBe(false);
  });
});

describe('ways around the limits', () => {
  it('a user cannot take the id of another account\'s Inbox', async () => {
    const a = await db.addUser();
    const b = await db.addUser();
    const taken = { code: '42501', message: 'You do not have access to this folder.' };
    await trial(a, async () => {
      const folder = (id: string) => db.pg.query(`insert into public.folders (id, name) values ($1, 'Inbox')`, [id]);
      await refused(() => folder(b), taken);
      await folder(a);
      await folder(crypto.randomUUID());
      await refused(() => db.pg.query('update public.folders set id = $2 where id = $1', [a, b]), taken);
    });
  });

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
      `select r, f from unnest(array['anon', 'authenticated']) r,
         (select oid::regprocedure::text as f from pg_proc
          where pronamespace = 'public'::regnamespace and proname in ('bp_record_changes', 'bp_row_bytes', 'bp_touch_deleted')) fs
       where has_function_privilege(r, f, 'execute')`);
    expect(rows).toEqual([]);
  });

  it('a failed signal leaves a warning and the save still succeeds', async () => {
    const user = await db.addUser();
    const { rows } = await db.pg.query<{ def: string }>(
      `select pg_get_functiondef('realtime.send(jsonb, text, text, boolean)'::regprocedure) as def`);
    await db.pg.exec(`
      create or replace function realtime.send(payload jsonb, event text, topic text, private boolean default true)
        returns void language plpgsql as $$ begin raise exception 'realtime is down'; end $$;
    `);
    const notices: Array<string | undefined> = [];
    try {
      await db.pg.query(`insert into public.folders (id, user_id, name) values (gen_random_uuid(), $1, 'Folder')`, [user],
        { onNotice: (n) => notices.push(n.message) });
    } finally {
      await db.pg.exec(rows[0]!.def);
    }
    expect(notices).toEqual(['sync signal failed: realtime is down']);
    expect((await counts('folders', user)).total).toBe(1);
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

  it('new column checks do not look at rows already there', async () => {
    const { rows } = await db.pg.query(
      `select conname, convalidated from pg_constraint
       where contype = 'c' and conrelid in ('public.links'::regclass, 'public.plans'::regclass)
         and conname ~ '_(size|values)$' order by conname`);
    expect(rows).toEqual([
      'links_ai_meta_size', 'links_ai_meta_values', 'links_embedding_hash_size', 'links_platform_size', 'links_tags_size',
      'plans_items_size', 'plans_items_values', 'plans_model_size',
    ].map((conname) => ({ conname, convalidated: false })));
  });
});

// Postgres stores 1e131071 in a few bytes but prints it as 131,072 digits, so a
// small write could make every read of the row huge.
describe('numbers that print far longer than they are stored', () => {
  const BAD = ['1e131071', '-1e131071', '1e-16383', '0e-16383', '1e15', '-1e15'];
  const SHAPES = [(n: string) => `[${n}]`, (n: string) => `[{"a": [1, {"b": [[${n}]]}]}]`];
  const saveLink = (meta: string) =>
    db.pg.query(
      `insert into public.links (id, folder_id, url, normalized_url, ai_meta) values (gen_random_uuid(), auth.uid(), 'u', 'u', $1::text::jsonb)`,
      [meta]);
  const savePlan = (items: string) =>
    db.pg.query(
      `insert into public.plans (id, folder_id, title, items) values (gen_random_uuid(), auth.uid(), 'Plan', $1::text::jsonb)`, [items]);

  it('are refused in ai_meta and plan items, at any depth', async () => {
    const user = await db.addUser();
    await db.asUser(user, async () => {
      for (const n of BAD) {
        for (const shape of SHAPES) {
          const json = shape(n);
          await expect(saveLink(json), json).rejects.toMatchObject({ code: '23514', constraint: 'links_ai_meta_values' });
          await expect(savePlan(json), json).rejects.toMatchObject({ code: '23514', constraint: 'plans_items_values' });
        }
      }
      await expect(saveLink('1e131071')).rejects.toMatchObject({ code: '23514' });
      await saveLink('{}');
      await expect(db.pg.query(`update public.links set ai_meta = '{"at": 1e131071}'`)).rejects.toMatchObject({ code: '23514' });
    });
  });

  it('ordinary ai_meta and plans are accepted, and their size goes back to 0', async () => {
    const user = await db.addUser();
    await db.asUser(user, async () => {
      const meta = {
        source: 'server', model: 'm', at: Date.now(), outcome: 'suggested',
        output: { reason: 'fits', confidence: 0.8500000000000001, tags: ['a'] },
        suggestion: { folderId: null, newFolderPath: 'A', reason: 'fits', confidence: 1e-7 },
      };
      await saveLink(JSON.stringify(meta));
      await saveLink('null');
      await savePlan('[]');
      await savePlan(JSON.stringify([{ id: 'a', text: 'Cook 1e131071 eggs '.repeat(500), done: false, link_ids: ['b'] }]));
      expect((await bytes(user))!.stored).toBeGreaterThan(9_000);
      await db.pg.query('delete from public.links');
      await db.pg.query('delete from public.plans');
    });
    expect((await bytes(user))!.stored).toBe(0);
  });

  it('are measured at their stored size', async () => {
    const { rows: sql } = await db.pg.query<{ plan: string; link: string }>(
      `select public.bp_row_bytes('plans') as plan, public.bp_row_bytes('links') as link`);
    const { rows } = await db.pg.query<{ plan: number; link: number }>(
      `select ${sql[0]!.plan} as plan, ${sql[0]!.link} as link
       from (select '[1e131071]'::jsonb as items, '[1e131071]'::jsonb as ai_meta, '' as title, '' as summary, '' as model,
         '' as url, '' as normalized_url, '' as platform, '' as note, '' as shared_text, '' as thumbnail_url, '{}'::text[] as tags) r`);
    expect(rows[0]!.plan).toBeLessThan(260);
    expect(rows[0]!.link).toBeLessThan(260);
  });

  it('are refused by the functions a client can send JSON to', async () => {
    const user = await db.addUser();
    await db.asUser(user, async () => {
      const id = await db.addLink(user);
      const vector = `[${Array(768).fill(1).join(',')}]`;
      const embed = (items: string) => db.pg.query('select public.set_link_embeddings($1::text::jsonb)', [items]);
      const match = (filters: string | null) =>
        db.pg.query('select id from public.match_links($1::text::extensions.vector, $2, $3::text::jsonb)', [vector, user, filters]);
      await expect(embed(`[{"id": "${id}", "hash": [1e131071]}]`)).rejects.toMatchObject({ code: '23514' });
      await expect(match('{"platform": [1e131071]}')).rejects.toMatchObject({ code: '23514' });
      await embed(JSON.stringify([{ id, embedding: vector, hash: 'x' }]));
      expect((await match('{"platform": "Link"}')).rows).toEqual([{ id }]);
      expect((await match('{}')).rows).toEqual([{ id }]);
      expect((await match(null)).rows).toEqual([{ id }]);
      expect((await match('{"platform": "Other"}')).rows).toEqual([]);
    });
  });
});
