// The database as the Edge Functions see it: calls by name as the service role, and
// rows as JSON the way PostgREST returns them.
import type { ServerDb } from '../functions/_server/db.ts';
import type { TestDb } from './db';

export function serverDb(db: TestDb): ServerDb {
  // The role belongs to the one connection, so calls take turns.
  let turn: Promise<unknown> = Promise.resolve();
  const query = (sql: string, args: unknown[]): Promise<unknown[]> => {
    const result = turn.then(() =>
      db.asService(async () => (await db.pg.query<{ r: unknown }>(sql, args)).rows.map((row) => row.r)));
    turn = result.catch(() => {});
    return result;
  };

  return {
    async rpc<T>(name: string, args: Record<string, unknown>) {
      const { rows } = await db.pg.query<{ set: boolean; type: string }>(
        `select proretset as set, prorettype::regtype::text as type from pg_proc
         where proname = $1 and pronamespace = 'public'::regnamespace`, [name]);
      const { set, type } = rows[0]!;
      const params = Object.keys(args).map((k, i) => `${k} => $${i + 1}`).join(', ');
      const found = await query(
        `select ${type === 'void' ? 'null::jsonb' : 'to_jsonb(r)'} as r from public.${name}(${params}) r`, Object.values(args));
      return (set ? found : found[0]) as T;
    },
    links: async (ids) => await query(
      `select to_jsonb(t) as r from (
         select l.id, l.user_id, l.folder_id, l.url, l.platform, l.title, l.title_source, l.note, l.shared_text,
                l.tags, l.ai_meta, l.updated_at,
                (select jsonb_build_object('hash', e.hash, 'model', e.model)
                 from public.link_embeddings e where e.link_id = l.id) as embedded
         from public.links l where l.id = any ($1) and l.deleted_at is null
       ) t`, [ids]) as Awaited<ReturnType<ServerDb['links']>>,
    async week(user, since, limit) {
      const links = await query(
        `select to_jsonb(t) as r from (
           select l.id, l.folder_id, l.url, l.platform, l.title, l.status, l.opened_at from public.links l
           where l.user_id = $1 and l.deleted_at is null and l.created_at > $2 order by l.created_at desc
         ) t`, [user, since]);
      return { count: links.length, links: links.slice(0, limit) as Awaited<ReturnType<ServerDb['week']>>['links'] };
    },
  };
}
