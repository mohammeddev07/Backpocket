import type { SupabaseClient } from '@supabase/supabase-js';
import { normalizeUrl } from './normalizeUrl';
import type { Folder, Kind, Link, Plan, RowByKind } from './types';

// Row mapping between the local store (camelCase, ms timestamps) and the
// Supabase tables (snake_case, timestamptz), plus the push/pull calls.

const COLUMNS: Record<Kind, string> = {
  folders: 'id,parent_id,name,color,is_system,position,created_at,updated_at,deleted_at,synced_at',
  // Never select the embedding: it's large and only the server uses it.
  links: 'id,folder_id,url,platform,title,title_source,note,shared_text,thumbnail_url,tags,status,favorite,opened_at,ai_meta,created_at,updated_at,deleted_at,synced_at',
  plans: 'id,folder_id,title,summary,items,model,created_at,updated_at,deleted_at,synced_at',
};

const iso = (v: number | null | undefined): string | null => (v == null ? null : new Date(v).toISOString());
/** timestamptz -> ms. Trims microseconds, which some engines won't parse. */
export function msFromIso(s: string | null | undefined): number | null {
  if (!s) return null;
  const t = Date.parse(s.replace(/(\.\d{3})\d+/, '$1'));
  return Number.isNaN(t) ? null : t;
}

type ServerRow = Record<string, unknown>;

/** Shortens text to a column limit. Postgres counts code points, so an emoji is one character. */
function cut<T extends string | null>(text: T, max: number): T {
  return text && text.length > max ? ([...(text as string)].slice(0, max).join('') as T) : text;
}

/** At most 50 tags and 2,000 characters in all; whole tags are dropped from the end. */
function fitTags(tags: string[]): string[] {
  let room = 2000;
  const end = tags.findIndex((t) => (room -= [...t].length) < 0);
  return tags.slice(0, end < 0 ? 50 : Math.min(end, 50));
}

/** The server takes 8 KB of AI details as jsonb, which can be larger than the JSON; a bigger one is left out. */
function fitAiMeta(meta: Link['aiMeta']): Link['aiMeta'] {
  return meta && new TextEncoder().encode(JSON.stringify(meta)).length > 6144 ? null : meta;
}

/** Deleted rows go up without their text, so a delete always frees space. Undo pushes this device's full copy. */
function withoutText<K extends Kind>(kind: K, row: RowByKind[K]): RowByKind[K] {
  const blank = {
    folders: { name: 'x', color: '' },
    links: { title: null, titleSource: null, note: null, sharedText: null, thumbnailUrl: null, tags: [], aiMeta: null },
    plans: { title: '', summary: '', items: [] },
  }[kind];
  return { ...row, ...blank };
}

export function toServer<K extends Kind>(kind: K, source: RowByKind[K], userId: string): ServerRow {
  const row = source.deletedAt == null ? source : withoutText(kind, source);
  const base = {
    id: row.id, user_id: userId,
    created_at: iso(row.createdAt), updated_at: iso(row.updatedAt), deleted_at: iso(row.deletedAt),
  };
  if (kind === 'folders') {
    const f = row as Folder;
    return { ...base, parent_id: f.parentId, name: cut(f.name, 200) || 'Untitled', color: cut(f.color, 40), is_system: f.isSystem, position: f.position };
  }
  if (kind === 'links') {
    const l = row as Link;
    return {
      ...base, folder_id: l.folderId, url: l.url, normalized_url: normalizeUrl(l.url), platform: cut(l.platform, 100),
      title: cut(l.title, 1000), title_source: l.titleSource, note: cut(l.note, 5000), shared_text: cut(l.sharedText, 5000),
      // A shortened URL would only be a broken one.
      thumbnail_url: l.thumbnailUrl && l.thumbnailUrl.length > 4000 ? null : l.thumbnailUrl,
      tags: fitTags(l.tags), status: l.status, favorite: !!l.favorite, opened_at: iso(l.openedAt), ai_meta: fitAiMeta(l.aiMeta),
    };
  }
  const p = row as Plan;
  return {
    ...base, folder_id: p.folderId, title: cut(p.title, 300), summary: cut(p.summary, 4000), model: cut(p.model, 100),
    items: p.items.map((it) => ({ id: it.id, text: it.text, done: it.done, link_ids: it.linkIds })),
  };
}

export function fromServer<K extends Kind>(kind: K, r: ServerRow): RowByKind[K] {
  const base = {
    id: String(r.id),
    createdAt: msFromIso(r.created_at as string) ?? Date.now(),
    updatedAt: msFromIso(r.updated_at as string) ?? 0,
    deletedAt: msFromIso(r.deleted_at as string),
  };
  if (kind === 'folders') {
    return { ...base, parentId: (r.parent_id as string) ?? null, name: String(r.name), color: String(r.color),
      isSystem: !!r.is_system, position: Number(r.position) || 0 } satisfies Folder as RowByKind[K];
  }
  if (kind === 'links') {
    return {
      ...base, folderId: String(r.folder_id), url: String(r.url), platform: (r.platform as Link['platform']) || 'Link',
      title: (r.title as string) ?? null, titleSource: (r.title_source as Link['titleSource']) ?? null,
      note: (r.note as string) ?? null, sharedText: (r.shared_text as string) ?? null,
      thumbnailUrl: (r.thumbnail_url as string) ?? null, tags: Array.isArray(r.tags) ? (r.tags as string[]) : [],
      status: r.status === 'done' ? 'done' : 'unread', favorite: !!r.favorite, openedAt: msFromIso(r.opened_at as string),
      aiMeta: (r.ai_meta as Link['aiMeta']) ?? null,
    } satisfies Link as RowByKind[K];
  }
  const items = Array.isArray(r.items) ? (r.items as Array<Record<string, unknown>>) : [];
  return {
    ...base, folderId: String(r.folder_id), title: String(r.title ?? ''), summary: String(r.summary ?? ''),
    model: String(r.model ?? ''),
    items: items.map((it) => ({
      id: String(it.id), text: String(it.text ?? ''), done: !!it.done,
      linkIds: Array.isArray(it.link_ids) ? (it.link_ids as string[]) : [],
    })),
  } satisfies Plan as RowByKind[K];
}

/** Most rows in one upload. */
export const CHUNK = 200;

export async function upsertRows<K extends Kind>(sb: SupabaseClient, kind: K, rows: RowByKind[K][], userId: string): Promise<void> {
  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK).map((r) => toServer(kind, r, userId));
    const { error } = await sb.from(kind).upsert(chunk, { onConflict: 'id' });
    if (error) throw error;
  }
}

/** Which of these ids the server already has, to tell edits from new rows. */
export async function knownIds(sb: SupabaseClient, kind: Kind, ids: string[]): Promise<Set<string>> {
  const PAGE = 100; // the ids travel in the URL, which has a length limit
  const known = new Set<string>();
  for (let i = 0; i < ids.length; i += PAGE) {
    const { data, error } = await sb.from(kind).select('id').in('id', ids.slice(i, i + PAGE));
    if (error) throw error;
    for (const r of data || []) known.add(String(r.id));
  }
  return known;
}

/** Which account limit refused a write: too many rows stored, or too many changes today. */
export function isLimitError(e: unknown): 'rows' | 'changes' | null {
  const code = (e as { code?: string } | null)?.code;
  return code === 'BP001' ? 'rows' : code === 'BP002' ? 'changes' : null;
}

/** True when a row broke a column rule (e.g. a URL that is too long), so sending it again won't help. */
export function isInvalidRow(e: unknown): boolean {
  return (e as { code?: string } | null)?.code === '23514';
}

/**
 * Fetches rows changed since `since` (server synced_at), page by page.
 * Returns the newest synced_at seen, to store as the next cursor.
 */
export async function pullSince<K extends Kind>(
  sb: SupabaseClient, kind: K, since: string | null, onPage: (rows: RowByKind[K][]) => void,
): Promise<string | null> {
  const PAGE = 500;
  let cursor = since;
  let newest = since;
  for (let guard = 0; guard < 400; guard++) {
    let q = sb.from(kind).select(COLUMNS[kind]).order('synced_at', { ascending: true }).order('id', { ascending: true }).limit(PAGE);
    if (cursor) q = q.gte('synced_at', cursor);
    const { data, error } = await q;
    if (error) throw error;
    const rows = (data || []) as unknown as ServerRow[];
    if (rows.length) {
      onPage(rows.map((r) => fromServer(kind, r)));
      newest = rows[rows.length - 1].synced_at as string;
    }
    if (rows.length < PAGE) break;
    // Next page starts at the last timestamp seen (gte + idempotent apply).
    if (newest === cursor) break;
    cursor = newest;
  }
  return newest;
}

const KINDS: Kind[] = ['folders', 'links', 'plans'];

/** The account's last-change marker: one primary-key read, so an idle poll is cheap. Null if no row yet. */
export async function readChangedAt(sb: SupabaseClient): Promise<string | null> {
  const { data, error } = await sb.from('sync_state').select('changed_at').maybeSingle();
  if (error) throw error;
  return (data?.changed_at as string | undefined) ?? null;
}

/**
 * Like pullSince for all kinds at once: one RPC returns the first page of each,
 * and only a kind that came back full is paged further. Returns the next cursors.
 */
export async function pullAllSince(
  sb: SupabaseClient, since: Record<Kind, string | null>,
  onRows: <K extends Kind>(kind: K, rows: RowByKind[K][]) => void,
): Promise<Record<Kind, string | null>> {
  const PAGE = 500;
  const { data, error } = await sb.rpc('pull_changes', { p_folders: since.folders, p_links: since.links, p_plans: since.plans, p_limit: PAGE });
  if (error) throw error;
  const out = { ...since };
  for (const kind of KINDS) {
    const rows = ((data as Record<Kind, ServerRow[]> | null)?.[kind] ?? []);
    if (!rows.length) continue;
    onRows(kind, rows.map((r) => fromServer(kind, r)));
    out[kind] = rows[rows.length - 1].synced_at as string;
    if (rows.length >= PAGE) out[kind] = await pullSince(sb, kind, out[kind], (more) => onRows(kind, more));
  }
  return out;
}

/** True when the error means the migration adding sync_state / pull_changes has not been applied. */
export function isMissingBackend(e: unknown): boolean {
  const code = (e as { code?: string } | null)?.code;
  return code === 'PGRST202' || code === 'PGRST205' || code === '42883' || code === '42P01';
}
