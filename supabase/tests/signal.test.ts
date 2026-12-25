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

const T0 = '2026-01-01T00:00:00.000Z';
const T0_PLUS_5S = '2026-01-01T00:00:05.000Z';

interface Signal { topic: string; extension: string; event: string; payload: unknown; private: boolean }

async function signals(userId: string): Promise<Signal[]> {
  const { rows } = await db.pg.query<Signal>(
    'select topic, extension, event, payload, private from realtime.messages where topic = $1',
    [`sync:${userId}`],
  );
  return rows;
}

async function changedAt(userId: string): Promise<string | undefined> {
  const { rows } = await db.pg.query<{ changed_at: string }>(
    `select to_char(changed_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') as changed_at
     from public.sync_state where user_id = $1`,
    [userId],
  );
  return rows[0]?.changed_at;
}

/** Runs a write and returns what it did to one account's signals and sync_state. */
async function watch(userId: string, write: () => Promise<unknown>) {
  const sent = (await signals(userId)).length;
  const before = await changedAt(userId);
  // PGlite's clock only ticks every millisecond, so let it move on first.
  await new Promise((resolve) => setTimeout(resolve, 5));
  await write();
  const after = await changedAt(userId);
  return { sent: (await signals(userId)).length - sent, before: before ?? '', after: after ?? '' };
}

describe('sync signals', () => {
  it('a 200-row push sends one signal', async () => {
    const user = await db.addUser();
    await db.asUser(user, () =>
      db.pg.query(
        `insert into public.links (id, folder_id, url, normalized_url)
         select gen_random_uuid(), $1, 'https://example.com/' || n, 'https://example.com/' || n
         from generate_series(1, 200) n`,
        [user],
      ),
    );
    expect(await signals(user)).toEqual([
      { topic: `sync:${user}`, extension: 'broadcast', event: 'changed', payload: {}, private: true },
    ]);
    expect(await changedAt(user)).toBeDefined();
  });

  it('a push that inserts and updates still signals the account', async () => {
    const user = await db.addUser();
    const existing = await db.addLink(user, { updated_at: T0 });
    const { sent, before, after } = await watch(user, () =>
      db.asUser(user, () =>
        db.pg.query(
          `insert into public.links (id, folder_id, url, normalized_url, title, updated_at)
           select id, $1, 'https://example.com/a', 'https://example.com/a', 'pushed', $3::timestamptz
           from unnest($2::uuid[]) id
           on conflict (id) do update set title = excluded.title, updated_at = excluded.updated_at`,
          [user, [existing, crypto.randomUUID()], T0_PLUS_5S],
        ),
      ),
    );
    expect(sent).toBeGreaterThanOrEqual(1);
    expect(sent).toBeLessThanOrEqual(2);
    expect(after > before).toBe(true);
  });

  it('a 200-row update sends one signal', async () => {
    const user = await db.addUser();
    await db.pg.query(
      `insert into public.links (id, user_id, folder_id, url, normalized_url, updated_at)
       select gen_random_uuid(), $1, $1, 'https://example.com/' || n, 'https://example.com/' || n, $2
       from generate_series(1, 200) n`,
      [user, T0],
    );
    const { sent, before, after } = await watch(user, () =>
      db.asUser(user, () => db.pg.query('update public.links set updated_at = $1', [T0_PLUS_5S])),
    );
    expect(sent).toBe(1);
    expect(after > before).toBe(true);
  });

  // A push of rows the server already has: the insert half of the upsert is empty.
  async function upsertExisting(storedAt: string, pushedAt: string) {
    const user = await db.addUser();
    const links = [await db.addLink(user, { updated_at: storedAt }), await db.addLink(user, { updated_at: storedAt })];
    const result = await watch(user, () =>
      db.asUser(user, () =>
        db.pg.query(
          `insert into public.links (id, folder_id, url, normalized_url, title, updated_at)
           select id, $1, 'https://example.com/a', 'https://example.com/a', 'pushed', $3::timestamptz
           from unnest($2::uuid[]) id
           on conflict (id) do update set title = excluded.title, updated_at = excluded.updated_at`,
          [user, links, pushedAt],
        ),
      ),
    );
    const { rows } = await db.pg.query<{ title: string }>('select title from public.links where user_id = $1', [user]);
    return { ...result, titles: rows.map((r) => r.title) };
  }

  it('an upsert of two existing rows sends one signal', async () => {
    const { sent, before, after, titles } = await upsertExisting(T0, T0_PLUS_5S);
    expect(titles).toEqual(['pushed', 'pushed']);
    expect(sent).toBe(1);
    expect(after > before).toBe(true);
  });

  it('an upsert whose rows are all stale sends nothing', async () => {
    const { sent, before, after, titles } = await upsertExisting(T0_PLUS_5S, T0);
    expect(titles).not.toContain('pushed');
    expect(sent).toBe(0);
    expect(after).toBe(before);
  });

  it('folders and plans signal on insert and update too', async () => {
    const user = await db.addUser();
    const folder = await watch(user, () => db.addFolder(user, { updated_at: T0 }));
    expect(folder.sent).toBe(1);
    const plan = await watch(user, () =>
      db.pg.query(
        `insert into public.plans (id, user_id, folder_id, title, updated_at)
         values (gen_random_uuid(), $1, $1, 'Plan', $2)`,
        [user, T0],
      ),
    );
    expect(plan.sent).toBe(1);
    for (const table of ['folders', 'plans']) {
      const edit = await watch(user, () =>
        db.asUser(user, () => db.pg.query(`update public.${table} set updated_at = $1`, [T0_PLUS_5S])),
      );
      expect(edit.sent, table).toBe(1);
      expect(edit.after > edit.before, table).toBe(true);
    }
  });

  it('a write that does not change synced_at sends nothing', async () => {
    const user = await db.addUser();
    const link = await db.addLink(user);
    const { sent, before, after } = await watch(user, () =>
      db.pg.query(`update public.links set embedding_hash = 'x' where id = $1`, [link]),
    );
    const { rows } = await db.pg.query('select embedding_hash from public.links where id = $1', [link]);
    expect(rows).toEqual([{ embedding_hash: 'x' }]);
    expect(sent).toBe(0);
    expect(after).toBe(before);
  });

  it('a dropped stale update sends nothing', async () => {
    const user = await db.addUser();
    const link = await db.addLink(user, { updated_at: T0_PLUS_5S });
    const { sent, before, after } = await watch(user, () =>
      db.asUser(user, () =>
        db.pg.query(`update public.links set title = 'old', updated_at = $2 where id = $1`, [link, T0]),
      ),
    );
    expect(sent).toBe(0);
    expect(after).toBe(before);
  });

  it('rows of two users in one statement signal both', async () => {
    const a = await db.addUser();
    const b = await db.addUser();
    await db.pg.query(
      `insert into public.links (id, user_id, folder_id, url, normalized_url)
       select gen_random_uuid(), u, u, 'https://example.com/' || n, 'https://example.com/' || n
       from unnest($1::uuid[]) u, generate_series(1, 3) n`,
      [[a, b]],
    );
    expect(await signals(a)).toHaveLength(1);
    expect(await signals(b)).toHaveLength(1);
    expect(await changedAt(a)).toBeDefined();
    expect(await changedAt(b)).toBeDefined();
  });

  it('a save succeeds when realtime.send raises', async () => {
    const user = await db.addUser();
    const { rows } = await db.pg.query<{ def: string }>(
      `select pg_get_functiondef('realtime.send(jsonb, text, text, boolean)'::regprocedure) as def`,
    );
    await db.pg.exec(`
      create or replace function realtime.send(payload jsonb, event text, topic text, private boolean default true)
        returns void language plpgsql as $$ begin raise exception 'realtime is down'; end $$;
    `);
    try {
      await db.asUser(user, () =>
        db.pg.query(
          `insert into public.links (id, folder_id, url, normalized_url)
           values (gen_random_uuid(), $1, 'https://example.com/a', 'https://example.com/a')`,
          [user],
        ),
      );
    } finally {
      await db.pg.exec(rows[0]!.def);
    }
    const saved = await db.pg.query('select id from public.links where user_id = $1', [user]);
    expect(saved.rows).toHaveLength(1);
    expect(await signals(user)).toHaveLength(0);
    // Polling devices still find out.
    expect(await changedAt(user)).toBeDefined();
  });

  it('a user can only listen to their own topic', async () => {
    const a = await db.addUser();
    const b = await db.addUser();
    await db.addLink(a);
    await db.addLink(b);
    const listen = (topic: string) =>
      db.asUser(a, async () => {
        await db.pg.query(`select set_config('realtime.topic', $1, false)`, [topic]);
        try {
          return (await db.pg.query('select id from realtime.messages where topic = $1', [topic])).rows;
        } finally {
          await db.pg.query(`select set_config('realtime.topic', '', false)`);
        }
      });
    expect(await listen(`sync:${a}`)).toHaveLength(1);
    expect(await listen(`sync:${b}`)).toHaveLength(0);
  });

  it('a user cannot send signals or call the helpers themselves', async () => {
    const a = await db.addUser();
    const b = await db.addUser();
    await expect(
      db.asUser(a, () => db.pg.query('select public.bp_signal_users(array[$1]::uuid[])', [b])),
    ).rejects.toThrow(/permission denied for function bp_signal_users/);
    const { rows } = await db.pg.query(
      `select r, f from unnest(array['anon', 'authenticated']) r,
         unnest(array['bp_signal_users(uuid[])', 'bp_touch_inserted()', 'bp_touch_updated()']) f
       where has_function_privilege(r, 'public.' || f, 'execute')`,
    );
    expect(rows).toEqual([]);
  });

  it('sync_state is still published for older app versions', async () => {
    const { rows } = await db.pg.query(
      `select tablename from pg_publication_tables
       where pubname = 'supabase_realtime' and schemaname = 'public'`,
    );
    expect(rows).toEqual([{ tablename: 'sync_state' }]);
  });
});
