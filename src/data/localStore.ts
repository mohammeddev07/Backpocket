import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { mergeEdit } from './mergeEdit';
import { DEFAULT_SETTINGS, type AnyRow, type Folder, type Kind, type Link, type Ms, type Plan, type RowByKind, type Settings, type Snapshot } from './types';

// The v2 local store: IndexedDB, one object store per table plus `meta`
// (settings, migration flags, sync cursors), `outbox` (rows changed locally
// that still need pushing to Supabase). `vectors` held on-device embeddings and
// is no longer used: removing it needs a version change, which a second open
// tab would block.

export interface OutboxEntry {
  /** `${kind}:${id}` - repeated edits to one row collapse into one entry. */
  key: string;
  kind: Kind;
  id: string;
  /** The row's updatedAt when queued. Never the wall clock: that can go back and drop a newer edit. */
  at: Ms;
}

interface BackpocketDB extends DBSchema {
  folders: { key: string; value: Folder };
  links: { key: string; value: Link };
  plans: { key: string; value: Plan };
  meta: { key: string; value: unknown };
  outbox: { key: string; value: OutboxEntry };
  vectors: { key: string; value: unknown };
}

/** An outbox entry with its row as stored, which another tab may have written. */
export interface QueuedRow { entry: OutboxEntry; row: AnyRow | undefined }

/** Meta key: the account whose saves the database holds. Unset for a guest's. */
export const META_LINKED = 'linkedUserId';

/** Another tab changed whose saves the database holds, so nothing was written. */
export class AccountMovedError extends Error {}

/** Something was saved after the rows to be replaced were read, so nothing was replaced. */
export class SavedMeanwhileError extends Error {}

/** What another tab has just stored. `owner` is whose saves it put there. */
export type OtherTabStored =
  | { owner: string | null; kind: Kind; rows: AnyRow[] }
  | { owner: string | null; kind: 'all' }
  | { metaKey: string };

/** What the caller of replaceSnapshot believes it replaces. */
export interface Replaces { owner: string | null; seen: Snapshot }

function checkReplaces({ owner, seen }: Replaces, storedOwner: unknown, stored: Record<Kind, AnyRow[]>): void {
  if ((storedOwner ?? null) !== owner) throw new AccountMovedError();
  for (const kind of KINDS) {
    const known = new Map((seen[kind] as AnyRow[]).map((r) => [r.id, r.updatedAt]));
    if (stored[kind].some((r) => !known.has(r.id) || r.updatedAt > known.get(r.id)!)) throw new SavedMeanwhileError();
  }
}

/** `owner` in the write calls is whose saves the caller loaded: they throw AccountMovedError unless the database still holds those. */
export interface LocalDb {
  /** false when IndexedDB couldn't be opened and data only lives in memory. */
  readonly persistent: boolean;
  loadSnapshot(): Promise<Snapshot>;
  /** The rows, whose they are, and the settings, all as of the same moment. */
  load(): Promise<{ snapshot: Snapshot; owner: string | null; settings: Partial<Settings> | undefined }>;
  /**
   * Stores changed rows. `bases` are the rows as they were before the change, by id: where another tab has
   * stored a newer one since, only the change is applied to it. Returns the rows merged that way.
   */
  putRows<K extends Kind>(owner: string | null, kind: K, rows: RowByKind[K][], outbox?: OutboxEntry[], bases?: Map<string, RowByKind[K]>): Promise<RowByKind[K][]>;
  /** Stores rows from the server, except where the stored row is newer. Returns those stored rows. */
  putRemote<K extends Kind>(owner: string | null, kind: K, rows: RowByKind[K][]): Promise<RowByKind[K][]>;
  /** Queues stored rows that aren't queued already. Returns how many were added. */
  requeue(owner: string | null, kind: Kind, ids: string[]): Promise<number>;
  /** Up to `limit` stored rows in id order, after the given id. */
  page(kind: Kind, after: string, limit: number): Promise<AnyRow[]>;
  /**
   * Atomically replaces every row (and sets the given meta keys). With `replaces`, only if the
   * database still holds just that: otherwise throws AccountMovedError or SavedMeanwhileError.
   */
  replaceSnapshot(snapshot: Snapshot, meta?: Record<string, unknown>, replaces?: Replaces): Promise<void>;
  getMeta<T>(key: string): Promise<T | undefined>;
  setMeta(key: string, value: unknown): Promise<void>;
  /** Changes only the given settings, so what another tab set stays. */
  patchSettings(patch: Partial<Settings>): Promise<void>;
  /** Calls back after another tab stored something here. */
  onOtherTab(fn: (stored: OtherTabStored) => void): void;
  outboxAll(): Promise<OutboxEntry[]>;
  /** The outbox with its rows, and one meta value, all as of the same moment. */
  outboxRows(metaKey: string): Promise<{ queued: QueuedRow[]; meta: unknown }>;
  outboxRemove(entries: OutboxEntry[]): Promise<void>;
  outboxClear(): Promise<void>;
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

  // Named after the database. It never delivers to the tab that posts.
  const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('stored:' + name);
  const tell = (stored: OtherTabStored) => {
    try { channel?.postMessage(stored); } catch { /* it is stored; the other tab shows it after a reload */ }
  };

  /** One transaction for a write by a tab that loaded `owner`'s saves. */
  const ownedTx = async (owner: string | null, kind: Kind) => {
    const tx = db.transaction([kind, 'outbox', 'meta'] as Array<Kind | 'outbox' | 'meta'>, 'readwrite');
    if (((await tx.objectStore('meta').get(META_LINKED)) ?? null) !== owner) throw new AccountMovedError();
    return { tx, rows: tx.objectStore(kind), outbox: tx.objectStore('outbox') };
  };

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
    async load() {
      const tx = db.transaction([...KINDS, 'meta'] as Array<Kind | 'meta'>, 'readonly');
      const [folders, links, plans, owner, settings] = await Promise.all([
        tx.objectStore('folders').getAll(),
        tx.objectStore('links').getAll(),
        tx.objectStore('plans').getAll(),
        tx.objectStore('meta').get(META_LINKED),
        tx.objectStore('meta').get('settings'),
      ]);
      await tx.done;
      return { snapshot: { folders, links, plans }, owner: (owner as string | null | undefined) ?? null, settings: settings as Partial<Settings> | undefined };
    },
    async putRows(owner, kind, rows, outbox, bases) {
      const own = await ownedTx(owner, kind);
      const merged = new Map<string, typeof rows[number]>();
      await Promise.all(rows.map(async (r) => {
        const base = bases?.get(r.id);
        const cur = base && await own.rows.get(r.id) as typeof r | undefined;
        if (base && cur && cur.updatedAt > base.updatedAt) {
          // Later than both, so this tab's next write sees that its copy is old too.
          merged.set(r.id, { ...mergeEdit(base, r, cur), updatedAt: Math.max(cur.updatedAt, r.updatedAt) + 1 });
        }
        await own.rows.put((merged.get(r.id) ?? r) as never);
      }));
      if (outbox) for (const e of outbox) void own.outbox.put({ ...e, at: merged.get(e.id)?.updatedAt ?? e.at });
      await own.tx.done;
      tell({ owner, kind, rows: rows.map((r) => merged.get(r.id) ?? r) });
      return [...merged.values()];
    },
    async putRemote(owner, kind, rows) {
      const own = await ownedTx(owner, kind);
      const newer: typeof rows = [];
      await Promise.all(rows.map(async (r) => {
        const cur = await own.rows.get(r.id) as typeof r | undefined;
        if (cur && cur.updatedAt > r.updatedAt) newer.push(cur); else await own.rows.put(r as never);
      }));
      await own.tx.done;
      const kept = new Set(newer.map((r) => r.id));
      tell({ owner, kind, rows: rows.filter((r) => !kept.has(r.id)) });
      return newer;
    },
    async requeue(owner, kind, ids) {
      const own = await ownedTx(owner, kind);
      let added = 0;
      for (const id of ids) {
        const key = kind + ':' + id;
        const row = await own.rows.get(id);
        if (!row || await own.outbox.get(key)) continue;
        await own.outbox.put({ key, kind, id, at: row.updatedAt });
        added++;
      }
      await own.tx.done;
      return added;
    },
    page: (kind, after, limit) => db.getAll(kind, IDBKeyRange.lowerBound(after, true), limit),
    async replaceSnapshot(snapshot, meta, replaces) {
      const tx = db.transaction([...KINDS, 'meta'] as Array<Kind | 'meta'>, 'readwrite');
      if (replaces) {
        const [owner, folders, links, plans] = await Promise.all([
          tx.objectStore('meta').get(META_LINKED),
          tx.objectStore('folders').getAll(),
          tx.objectStore('links').getAll(),
          tx.objectStore('plans').getAll(),
        ]);
        checkReplaces(replaces, owner, { folders, links, plans });
      }
      for (const k of KINDS) {
        const store = tx.objectStore(k);
        void store.clear();
        for (const r of snapshot[k]) void store.put(r as never);
      }
      if (meta) for (const [key, value] of Object.entries(meta)) void tx.objectStore('meta').put(value, key);
      const owner = ((await tx.objectStore('meta').get(META_LINKED)) as string | null | undefined) ?? null;
      await tx.done;
      tell({ owner, kind: 'all' });
    },
    getMeta: (key) => db.get('meta', key) as never,
    async setMeta(key, value) { await db.put('meta', value, key); tell({ metaKey: key }); },
    async patchSettings(patch) {
      const tx = db.transaction('meta', 'readwrite');
      const stored = await tx.store.get('settings') as Partial<Settings> | undefined;
      await tx.store.put({ ...DEFAULT_SETTINGS, ...stored, ...patch }, 'settings');
      await tx.done;
      tell({ metaKey: 'settings' });
    },
    onOtherTab(fn) { channel?.addEventListener('message', (e: MessageEvent<OtherTabStored>) => fn(e.data)); },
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
    async vectorsClear() { await db.clear('vectors'); },
  };
}

/** Fallback when IndexedDB is unavailable: works for the session, persists nothing. */
export function memoryDb(): LocalDb {
  const rows: Record<Kind, Map<string, unknown>> = { folders: new Map(), links: new Map(), plans: new Map() };
  const meta = new Map<string, unknown>();
  const outbox = new Map<string, OutboxEntry>();
  return {
    persistent: false,
    async loadSnapshot() {
      return {
        folders: [...rows.folders.values()] as Folder[],
        links: [...rows.links.values()] as Link[],
        plans: [...rows.plans.values()] as Plan[],
      };
    },
    async load() {
      return { snapshot: await this.loadSnapshot(), owner: (meta.get(META_LINKED) as string | null | undefined) ?? null, settings: meta.get('settings') as Partial<Settings> | undefined };
    },
    // Only this tab sees this memory, so nobody else can have changed its owner or its rows.
    async putRows(_owner, kind, list, ob) {
      for (const r of list) rows[kind].set(r.id, structuredClone(r));
      if (ob) for (const e of ob) outbox.set(e.key, e);
      return [];
    },
    async putRemote(_owner, kind, list) {
      for (const r of list) rows[kind].set(r.id, structuredClone(r));
      return [];
    },
    async requeue(_owner, kind, ids) {
      const add = ids.filter((id) => rows[kind].has(id) && !outbox.has(kind + ':' + id));
      for (const id of add) outbox.set(kind + ':' + id, { key: kind + ':' + id, kind, id, at: (rows[kind].get(id) as AnyRow).updatedAt });
      return add.length;
    },
    async page() { return []; }, // for repairing what an older version stored, and nothing is stored here
    async replaceSnapshot(s, m, replaces) {
      if (replaces) checkReplaces(replaces, meta.get(META_LINKED), await this.loadSnapshot());
      for (const k of KINDS) { rows[k].clear(); for (const r of s[k]) rows[k].set(r.id, structuredClone(r)); }
      if (m) for (const [k, v] of Object.entries(m)) meta.set(k, v);
    },
    async getMeta(key) { return meta.get(key) as never; },
    async setMeta(key, value) { meta.set(key, value); },
    async patchSettings(patch) { meta.set('settings', { ...DEFAULT_SETTINGS, ...(meta.get('settings') as Partial<Settings> | undefined), ...patch }); },
    onOtherTab() {},
    async outboxAll() { return [...outbox.values()]; },
    async outboxRows(metaKey) {
      const queued = [...outbox.values()].map((entry) => ({ entry, row: rows[entry.kind].get(entry.id) as AnyRow | undefined }));
      return { queued, meta: meta.get(metaKey) };
    },
    async outboxRemove(entries) {
      for (const e of entries) { const cur = outbox.get(e.key); if (cur && cur.at <= e.at) outbox.delete(e.key); }
    },
    async outboxClear() { outbox.clear(); },
    async vectorsClear() {},
  };
}
