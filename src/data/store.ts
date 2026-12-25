import type { LocalDb, OutboxEntry } from './localStore';
import {
  DEFAULT_SETTINGS, type AnyRow, type Folder, type Kind, type Link, type Plan, type RowByKind, type Settings, type Snapshot,
} from './types';

export interface Change { kind: Kind | 'settings' | 'all'; ids: string[]; remote: boolean }
type Listener = (c: Change) => void;
interface HeldWrite { kind: Kind; rows: AnyRow[] }

// In-memory copy of the local database. The UI reads from here synchronously
// and every write goes to IndexedDB in the background (the same shape v1 had
// with localStorage, so screens don't wait on storage).
export class Store {
  folders = new Map<string, Folder>();
  links = new Map<string, Link>();
  plans = new Map<string, Plan>();
  settings: Settings = { ...DEFAULT_SETTINGS };
  /** Queue local writes for sync (only while signed in to a linked account). */
  trackOutbox = false;
  onPersistError: (e: unknown) => void = () => {};
  private listeners = new Set<Listener>();
  private _db: LocalDb | null = null;
  /** Local writes made during `reload`, not in the database yet. */
  private held: HeldWrite[] | null = null;

  get db(): LocalDb {
    if (!this._db) throw new Error('store not initialised');
    return this._db;
  }

  async init(db: LocalDb): Promise<void> {
    this._db = db;
    this.setSnapshot(await db.loadSnapshot());
    const saved = await db.getMeta<Partial<Settings>>('settings');
    this.settings = { ...DEFAULT_SETTINGS, ...(saved || {}) };
  }

  /**
   * Shows what another tab put in the database. Writes made here while it
   * loads are saved on top of it, except changes to rows that are gone from
   * it: those are the last person's, and must not reach the next account.
   */
  async reload(): Promise<void> {
    const old = new Set([...this.folders.keys(), ...this.links.keys(), ...this.plans.keys()]);
    const settings = this.settings;
    const held: HeldWrite[] = [];
    this.held = held;
    let replaced = false;
    let fresh: Snapshot;
    let saved: Partial<Settings> | undefined;
    try {
      [fresh, saved] = await Promise.all([this.db.loadSnapshot(), this.db.getMeta<Partial<Settings>>('settings')]);
    } catch (e) {
      if (held.length) this.onPersistError(e);
      throw e;
    } finally {
      replaced = this.held !== held;
      if (!replaced) this.held = null;
    }
    if (this.settings === settings) this.settings = { ...DEFAULT_SETTINGS, ...(saved || {}) };
    if (replaced) return; // by an import, which is newer than what was read
    this.setSnapshot(fresh);
    const inbox = this.liveFolders().find((f) => f.isSystem)?.id;
    // A new save may have been put in a folder that is gone now.
    const rehome = (r: AnyRow): AnyRow => {
      if ('parentId' in r) return this.folder(r.parentId) ? r : { ...r, parentId: null };
      return this.folder(r.folderId) || !inbox ? r : { ...r, folderId: inbox };
    };
    for (const { kind, rows } of held) {
      const map = this.map(kind);
      this.write(kind, rows.filter((r) => map.has(r.id) || !old.has(r.id)).map(rehome) as never);
    }
    this.emit({ kind: 'all', ids: [], remote: true });
  }

  private setSnapshot(s: Snapshot): void {
    this.folders = new Map(s.folders.map((f) => [f.id, f]));
    this.links = new Map(s.links.map((l) => [l.id, l]));
    this.plans = new Map(s.plans.map((p) => [p.id, p]));
  }

  snapshot(includeDeleted = false): Snapshot {
    const keep = <T extends { deletedAt: number | null }>(r: T) => includeDeleted || r.deletedAt == null;
    return {
      folders: [...this.folders.values()].filter(keep),
      links: [...this.links.values()].filter(keep),
      plans: [...this.plans.values()].filter(keep),
    };
  }

  map<K extends Kind>(kind: K): Map<string, RowByKind[K]> {
    return this[kind] as unknown as Map<string, RowByKind[K]>;
  }

  liveFolders(): Folder[] { return [...this.folders.values()].filter((f) => f.deletedAt == null); }
  liveLinks(): Link[] { return [...this.links.values()].filter((l) => l.deletedAt == null); }
  livePlans(): Plan[] { return [...this.plans.values()].filter((p) => p.deletedAt == null); }
  folder(id: string | null | undefined): Folder | undefined {
    const f = id ? this.folders.get(id) : undefined;
    return f && f.deletedAt == null ? f : undefined;
  }
  link(id: string): Link | undefined {
    const l = this.links.get(id);
    return l && l.deletedAt == null ? l : undefined;
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit(c: Change): void { this.listeners.forEach((fn) => fn(c)); }

  /** Local write: stamps updatedAt, persists, queues for sync, notifies. */
  write<K extends Kind>(kind: K, rows: RowByKind[K][]): RowByKind[K][] {
    if (!rows.length) return [];
    const now = Date.now();
    const map = this.map(kind);
    const stamped = rows.map((r) => {
      const prev = map.get(r.id);
      // Strictly increasing, so last-write-wins can't tie with our own older edit.
      return { ...r, updatedAt: Math.max(now, (prev?.updatedAt ?? 0) + 1) } as RowByKind[K];
    });
    for (const r of stamped) map.set(r.id, r);
    if (this.held) {
      this.held.push({ kind, rows: stamped });
      this.emit({ kind, ids: stamped.map((r) => r.id), remote: false });
      return stamped;
    }
    const outbox: OutboxEntry[] | undefined = this.trackOutbox
      ? stamped.map((r) => ({ key: kind + ':' + r.id, kind, id: r.id, at: r.updatedAt }))
      : undefined;
    this.db.putRows(kind, stamped, outbox).catch((e) => this.onPersistError(e));
    this.emit({ kind, ids: stamped.map((r) => r.id), remote: false });
    return stamped;
  }

  patch<K extends Kind>(kind: K, id: string, patch: Partial<RowByKind[K]>): RowByKind[K] | undefined {
    const cur = this.map(kind).get(id);
    if (!cur) return undefined;
    return this.write(kind, [{ ...cur, ...patch }])[0];
  }

  softDelete(kind: Kind, ids: string[]): void {
    const now = Date.now();
    const map = this.map(kind);
    const rows = ids.map((id) => map.get(id)).filter((r): r is NonNullable<typeof r> => !!r && r.deletedAt == null);
    this.write(kind, rows.map((r) => ({ ...r, deletedAt: now })) as never);
  }

  restore(kind: Kind, ids: string[]): void {
    const map = this.map(kind);
    const rows = ids.map((id) => map.get(id)).filter((r): r is NonNullable<typeof r> => !!r);
    this.write(kind, rows.map((r) => ({ ...r, deletedAt: null })) as never);
  }

  /** Rows from the server: stored as-is (already stamped), never re-queued. */
  applyRemote<K extends Kind>(kind: K, rows: RowByKind[K][]): void {
    if (!rows.length) return;
    const map = this.map(kind);
    for (const r of rows) map.set(r.id, r);
    this.db.putRows(kind, rows).catch((e) => this.onPersistError(e));
    this.emit({ kind, ids: rows.map((r) => r.id), remote: true });
  }

  /** Shows a row another tab stored, if it is newer than the one here. It is in the database already. */
  adopt(kind: Kind, row: AnyRow): void {
    const map = this.map(kind) as Map<string, AnyRow>;
    if ((map.get(row.id)?.updatedAt ?? -1) >= row.updatedAt) return;
    map.set(row.id, row);
    this.emit({ kind, ids: [row.id], remote: true });
  }

  /** Replace everything (import "Replace", sign-out wipe, account switch), setting `meta` keys in the same step. */
  async replaceAll(s: Snapshot, meta?: Record<string, unknown>): Promise<void> {
    this.held = null;
    this.setSnapshot(s);
    await this.db.replaceSnapshot(s, meta);
    this.emit({ kind: 'all', ids: [], remote: false });
  }

  setSettings(patch: Partial<Settings>): void {
    this.settings = { ...this.settings, ...patch };
    this.db.setMeta('settings', this.settings).catch((e) => this.onPersistError(e));
    this.emit({ kind: 'settings', ids: [], remote: false });
  }
}

export const store = new Store();

export function storageErrorMessage(e: unknown): string {
  const err = e as { name?: string; code?: number } | null;
  if (err && (err.name === 'QuotaExceededError' || err.code === 22 || err.code === 1014)) {
    return 'storage is full - try exporting a backup (Backup & import) and removing some old links.';
  }
  return 'browser storage is unavailable right now.';
}
