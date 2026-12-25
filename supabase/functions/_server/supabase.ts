// The database through Supabase's API, for the Edge Functions (Deno).

import type { SupabaseContext } from 'npm:@supabase/server@1';
import type { LinkRow, ServerDb, WeekRow } from './db.ts';

/** Only the code: Postgres puts row contents in its messages. */
class DbError extends Error {
  constructor(what: string, public code: string) {
    super('Database call failed: ' + what);
    this.name = 'DbError';
  }
}

export function supabaseDb(admin: SupabaseContext['supabaseAdmin']): ServerDb {
  return {
    async rpc<T>(name: string, args: Record<string, unknown>) {
      const { data, error } = await admin.rpc(name, args);
      if (error) throw new DbError(name, error.code);
      return data as T;
    },
    async links(ids) {
      const { data, error } = await admin.from('links')
        .select('id,user_id,folder_id,url,platform,title,title_source,note,shared_text,tags,ai_meta,updated_at,link_embeddings(hash,model)')
        .in('id', ids).is('deleted_at', null);
      if (error) throw new DbError('links', error.code);
      type Row = Omit<LinkRow, 'embedded'> & { link_embeddings: LinkRow['embedded'] | Array<NonNullable<LinkRow['embedded']>> };
      return ((data || []) as unknown as Row[]).map(({ link_embeddings: e, ...link }) => ({
        ...link, embedded: (Array.isArray(e) ? e[0] : e) ?? null,
      }));
    },
    async week(user, since, limit) {
      const { data, count, error } = await admin.from('links')
        .select('id,folder_id,url,platform,title,status,opened_at', { count: 'exact' })
        .eq('user_id', user).is('deleted_at', null).gt('created_at', since)
        .order('created_at', { ascending: false }).limit(limit);
      if (error) throw new DbError('week', error.code);
      const links = (data || []) as WeekRow[];
      return { count: count ?? links.length, links };
    },
  };
}
