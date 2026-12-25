import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { AnyRow, Folder, Kind, Link, Ms, Plan, RowByKind, Snapshot } from './types';

// The v2 local store: IndexedDB, one object store per table plus `meta`
// (settings, migration flags, sync cursors), `outbox` (rows changed locally
// that still need pushing to Supabase), and `vectors` (quantized local
// embeddings for guest and offline BYOK semantic search).

export interface OutboxEntry {
  /** `${kind}:${id}` - repeated edits to one row collapse into one entry. */
  key: string;
  kind: Kind;
  id: string;
  /** The row's updatedAt when queued. Never the wall clock: that can go back and drop a newer edit. */
  at: Ms;
}

/** 768-dim int8 quantized embedding (~768 bytes per link). */
export interface StoredVector {
  id: string;
  hash: string;
  q: Int8Array;
  scale: number;
  updatedAt: Ms;
}

interface BackpocketDB extends DBSchema {
  folders: { key: string; value: Folder };
  links: { key: string; value: Link };
  plans: { key: string; value: Plan };
  meta: { key: string; value: unknown };
  outbox: { key: string; value: OutboxEntry };
  vectors: { key: string; value: StoredVector };
}

/** An outbox entry with its row as stored, which another tab may have written. */
export interface QueuedRow { entry: OutboxEntry; row: AnyRow | undefined }

export interface LocalDb {
  /** false when IndexedDB couldn't be opened and data only lives in memory. */
  readonly persistent: boolean;
  loadSnapshot(): Promise<Snapshot>;
  putRows<K extends Kind>(kind: K, rows: RowByKind[K][], outbox?: OutboxEntry[]): Promise<void>;
  /** Atomically replaces every row (and sets the given meta keys). */
  replaceSnapshot(snapshot: Snapshot, meta?: Record<string, unknown>): Promise<void>;
  getMeta<T>(key: string): Promise<T | undefined>;
  setMeta(key: string, value: unknown): Promise<void>;
  outboxAll(): Promise<OutboxEntry[]>;
  /** The outbox with its rows, and one meta value, all as of the same moment. */
  outboxRows(metaKey: string): Promise<{ queued: QueuedRow[]; meta: unknown }>;
  outboxRemove(entries: OutboxEntry[]): Promise<void>;
  outboxClear(): Promise<void>;
  vectorsAll(): Promise<StoredVector[]>;
  vectorsPut(items: StoredVector[]): Promise<void>;
  vectorsDelete(ids: string[]): Promise<void>;
  vectorsClear(): Promise<void>;
}

export const DB_NAME = 'backpocket';
const KINDS: Kind[] = ['folders', 'links', 'plans'];

export async function openLocalDb(name = DB_NAME): Promise<LocalDb> {
  let db: IDBPDatabase<BackpocketDB>;
  try {
    db = await openDB<BackpocketDB>(name, 2, {
      upgrade(d) {
        if (!d.objectStoreNames.contains('folders')) d.createObjectStore('folders', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('links')) d.createObjectStore('links', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('plans')) d.createObjectStore('plans', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta');
        if (!d.objectStoreNames.contains('outbox')) d.createObjectStore('outbox', { keyPath: 'key' });
        if (!d.objectStoreNames.contains('vectors')) d.createObjectStore('vectors', { keyPath: 'id' });
      },
    });
  } catch {
    return memoryDb();
  }

  return {
    persistent: true,
    async loadSnapshot() {
      const tx = db.transaction(KINDS, 'readonly');
      const [folders, links, plans] = await Promise.all([
        tx.objectStore('folders').getAll(),
        tx.objectStore('links').getAll(),
        tx.objectStore('plans').getAll(),
      ]);
      await tx.done;
      return { folders, links, plans };
    },
    async putRows(kind, rows, outbox) {
      const tx = db.transaction([kind, 'outbox'] as Array<Kind | 'outbox'>, 'readwrite');
      const store = tx.objectStore(kind);
      for (const r of rows) void store.put(r as never);
      if (outbox) for (const e of outbox) void tx.objectStore('outbox').put(e);
      await tx.done;
    },
    async replaceSnapshot(snapshot, meta) {
      const tx = db.transaction([...KINDS, 'meta'] as Array<Kind | 'meta'>, 'readwrite');
      for (const k of KINDS) {
        const store = tx.objectStore(k);
        void store.clear();
        for (const r of snapshot[k]) void store.put(r as never);
      }
      if (meta) for (const [key, value] of Object.entries(meta)) void tx.objectStore('meta').put(value, key);
      await tx.done;
    },
    getMeta: (key) => db.get('meta', key) as never,
    async setMeta(key, value) { await db.put('meta', value, key); },
    outboxAll: () => db.getAll('outbox'),
    async outboxRows(metaKey) {
      const tx = db.transaction([...KINDS, 'meta', 'outbox'] as Array<Kind | 'meta' | 'outbox'>, 'readonly');
      const [entries, meta] = await Promise.all([tx.objectStore('outbox').getAll(), tx.objectStore('meta').get(metaKey)]);
      const queued = await Promise.all(entries.map(async (entry) => ({ entry, row: await tx.objectStore(entry.kind).get(entry.id) })));
      await tx.done;
      return { queued, meta };
    },
    async outboxRemove(entries) {
      const tx = db.transaction('outbox', 'readwrite');
      // Only drop an entry if the row wasn't edited again (newer `at`) while pushing.
      for (const e of entries) {
        const cur = await tx.store.get(e.key);
        if (cur && cur.at <= e.at) await tx.store.delete(e.key);
      }
      await tx.done;
    },
    async outboxClear() { await db.clear('outbox'); },
    vectorsAll: () => db.getAll('vectors'),
    async vectorsPut(items) {
      if (!items.length) return;
      const tx = db.transaction('vectors', 'readwrite');
      for (const it of items) void tx.store.put(it);
      await tx.done;
    },
    async vectorsDelete(ids) {
      if (!ids.length) return;
      const tx = db.transaction('vectors', 'readwrite');
      for (const id of ids) void tx.store.delete(id);
      await tx.done;
    },
    async vectorsClear() { await db.clear('vectors'); },
  };
}

/** Fallback when IndexedDB is unavailable: works for the session, persists nothing. */
export function memoryDb(): LocalDb {
  const rows: Record<Kind, Map<string, unknown>> = { folders: new Map(), links: new Map(), plans: new Map() };
  const meta = new Map<string, unknown>();
  const outbox = new Map<string, OutboxEntry>();
  const vectors = new Map<string, StoredVector>();
  return {
    persistent: false,
    async loadSnapshot() {
      return {
        folders: [...rows.folders.values()] as Folder[],
        links: [...rows.links.values()] as Link[],
        plans: [...rows.plans.values()] as Plan[],
      };
    },
    async putRows(kind, list, ob) {
      for (const r of list) rows[kind].set(r.id, structuredClone(r));
      if (ob) for (const e of ob) outbox.set(e.key, e);
    },
    async replaceSnapshot(s, m) {
      for (const k of KINDS) { rows[k].clear(); for (const r of s[k]) rows[k].set(r.id, structuredClone(r)); }
      if (m) for (const [k, v] of Object.entries(m)) meta.set(k, v);
    },
    async getMeta(key) { return meta.get(key) as never; },
    async setMeta(key, value) { meta.set(key, value); },
    async outboxAll() { return [...outbox.values()]; },
    async outboxRows(metaKey) {
      const queued = [...outbox.values()].map((entry) => ({ entry, row: rows[entry.kind].get(entry.id) as AnyRow | undefined }));
      return { queued, meta: meta.get(metaKey) };
    },
    async outboxRemove(entries) {
      for (const e of entries) { const cur = outbox.get(e.key); if (cur && cur.at <= e.at) outbox.delete(e.key); }
    },
    async outboxClear() { outbox.clear(); },
    async vectorsAll() { return [...vectors.values()]; },
    async vectorsPut(items) { for (const it of items) vectors.set(it.id, it); },
    async vectorsDelete(ids) { for (const id of ids) vectors.delete(id); },
    async vectorsClear() { vectors.clear(); },
  };
}
