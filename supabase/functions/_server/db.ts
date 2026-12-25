// What the server's AI code needs from the database. Passed in, so tests can run it
// against the real migrations; supabase.ts is the version the functions use.

export interface LinkRow {
  id: string;
  user_id: string;
  /** The Inbox's id is its owner's user id. */
  folder_id: string;
  url: string;
  platform: string;
  title: string | null;
  title_source: 'user' | 'oembed' | 'ai' | null;
  note: string | null;
  shared_text: string | null;
  tags: string[];
  ai_meta: Record<string, unknown> | null;
  /** For apply_sort, as the database wrote it: a Date would lose the microseconds. */
  updated_at: string;
  embedded: { hash: string | null; model: string | null } | null;
}

export interface WeekRow {
  id: string;
  folder_id: string;
  url: string;
  platform: string;
  title: string | null;
  status: string;
  opened_at: string | null;
}

export interface Db {
  rpc<T>(name: string, args: Record<string, unknown>): Promise<T>;
  /** Links that aren't deleted, in any order. */
  links(ids: string[]): Promise<LinkRow[]>;
}

export interface ServerDb extends Db {
  /** Links saved after `since`, newest first: how many, and the first `limit`. */
  week(user: string, since: string, limit: number): Promise<{ count: number; links: WeekRow[] }>;
}

const DEADLOCK = '40P01';

/** Postgres ends one side of a deadlock and undoes its work, so trying again is safe. */
export async function rpc<T>(db: Db, name: string, args: Record<string, unknown>): Promise<T> {
  for (let left = 2; ; left--) {
    try {
      return await db.rpc<T>(name, args);
    } catch (e) {
      if (left <= 0 || (e as { code?: unknown } | null)?.code !== DEADLOCK) throw e;
    }
  }
}
