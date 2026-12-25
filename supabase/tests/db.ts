// An in-memory Postgres (PGlite) with the real migrations applied, for SQL tests.
import { readdir, readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';

const MIGRATIONS = new URL('../migrations/', import.meta.url);

// Only what Supabase itself provides and the migrations rely on.
const SUPABASE = `
  create role anon;
  create role authenticated;
  create role service_role bypassrls;

  create schema auth;
  create schema extensions;
  create schema realtime;

  create table auth.users (id uuid primary key, created_at timestamptz default now());
  create function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;

  create publication supabase_realtime;

  create table realtime.messages (
    id bigint generated always as identity,
    topic text,
    extension text,
    event text,
    payload jsonb,
    private boolean
  );
  alter table realtime.messages enable row level security;
  create function realtime.topic() returns text language sql stable as
    $$ select current_setting('realtime.topic', true) $$;
  create function realtime.send(payload jsonb, event text, topic text, private boolean default true)
    returns void language sql as
    $$ insert into realtime.messages (topic, extension, event, payload, private)
       values (topic, 'broadcast', event, payload, private) $$;

  -- auth too: SQL functions that call auth.uid() by name resolve it as the caller.
  grant usage on schema public, auth, extensions, realtime to anon, authenticated, service_role;
  grant select on realtime.messages to authenticated;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
`;

export interface TestDb {
  pg: PGlite;
  addUser(): Promise<string>;
  asUser<T>(userId: string, fn: () => Promise<T>): Promise<T>;
  asService<T>(fn: () => Promise<T>): Promise<T>;
  addFolder(userId: string, p?: Record<string, unknown>): Promise<string>;
  addLink(userId: string, p?: Record<string, unknown>): Promise<string>;
  close(): Promise<void>;
}

export async function createTestDb(): Promise<TestDb> {
  const pg = await PGlite.create({ extensions: { vector } });
  await pg.exec(SUPABASE);
  const files = (await readdir(MIGRATIONS)).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) await pg.exec(await readFile(new URL(file, MIGRATIONS), 'utf8'));

  // Column names come from test code, so they are safe to put in the SQL.
  async function insert(table: string, row: Record<string, unknown>): Promise<string> {
    const columns = Object.keys(row);
    const { rows } = await pg.query<{ id: string }>(
      `insert into public.${table} (${columns.join(', ')})
       values (${columns.map((_, i) => `$${i + 1}`).join(', ')}) returning id`,
      Object.values(row),
    );
    return rows[0]!.id;
  }

  return {
    pg,
    async addUser() {
      const id = crypto.randomUUID();
      await pg.query('insert into auth.users (id) values ($1)', [id]);
      return id;
    },
    async asUser(userId, fn) {
      await pg.query(`select set_config('request.jwt.claim.sub', $1, false)`, [userId]);
      await pg.exec('set role authenticated');
      try {
        return await fn();
      } finally {
        await pg.exec(`reset role; select set_config('request.jwt.claim.sub', '', false)`);
      }
    },
    async asService(fn) {
      await pg.exec('set role service_role');
      try {
        return await fn();
      } finally {
        await pg.exec('reset role');
      }
    },
    addFolder: (userId, p) =>
      insert('folders', { id: crypto.randomUUID(), user_id: userId, name: 'Folder', ...p }),
    addLink(userId, p) {
      const id = crypto.randomUUID();
      const url = p?.url ?? `https://example.com/${id}`;
      // The Inbox's id is the user's id, so that is where a new link goes.
      return insert('links', { id, user_id: userId, folder_id: userId, url, normalized_url: url, ...p });
    },
    close: () => pg.close(),
  };
}
