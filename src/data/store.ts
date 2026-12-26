import { AccountMovedError, META_LINKED, type LocalDb, type OtherTabStored, type OutboxEntry } from './localStore';
import {
  DEFAULT_SETTINGS, type AnyRow, type Folder, type Kind, type Link, type Plan, type RowByKind, type Settings, type Snapshot,
} from './types';

export interface Change { kind: Kind | 'settings' | 'all'; ids: string[]; remote: boolean }
type Listener = (c: Change) => void;

// In-memory copy of the local database. The UI reads from here synchronously
// and every write goes to IndexedDB in the background (the same shape v1 had
// with localStorage, so screens don't wait on storage).
export class Store {
  folders = new Map<string, Folder>();
  links = new Map<string, Link>();
  plans = new Map<string, Plan>();
  settings: Settings = { ...DEFAULT_SETTINGS };
  /** Whose saves are in memory here; null for a guest's. Every write checks that the database still holds the same. */
  owner: string | null = null;
  onPersistError: (e: unknown) => void = () => {};
  /**
   * The database holds someone else's saves now, so nothing was written and
   * memory is out of date. `lost` says what of the person's didn't make it.
   */
  onAccountMoved: (lost: 'save' | 'change' | null) => void = () => {};
  private listeners = new Set<Listener>();
  private metaListeners = new Map<string, Array<() => void>>();
  private _db: LocalDb | null = null;
  /** Local writes made while the database changes owner. They'd be refused, or stored under the wrong one. */
  private held: Array<{ kind: Kind; rows: AnyRow[] }> | null = null;
  /** Counts writes, here and in other tabs, so a load can tell that it missed one. */
  private writes = 0;
  /** Rows that couldn't be stored (no room, say), so they are only in memory. `reload` keeps them. */
  private unstored = new Map<string, { kind: Kind; row: AnyRow }>();

  get db(): LocalDb {
    if (!this._db) throw new Error('store not initialised');
    return this._db;
  }

  async init(db: LocalDb): Promise<void> {
    this._db = db;
    db.onOtherTab((stored) => this.otherTabStored(stored));
    this.take(await this.load());
  }

  private async load(): ReturnType<LocalDb['load']> {
    let seen: number;
    let loaded: Awaited<ReturnType<LocalDb['load']>>;
    // Again if something was written meanwhile, which the read may have missed.
    do { seen = this.writes; loaded = await this.db.load(); } while (seen !== this.writes);
    return loaded;
  }

  private otherTabStored(stored: OtherTabStored): void {
    this.writes++;
    if ('metaKey' in stored) {
      if (stored.metaKey === 'settings') void this.rereadSettings().catch(() => {});
      this.metaListeners.get(stored.metaKey)?.forEach((fn) => fn());
    } else if (stored.owner !== this.owner) {
      return; // Another account's: account.ts handles the switch.
    } else if (stored.kind === 'all') {
      void this.load().then((loaded) => {
        if (loaded.owner !== this.owner) return;
        this.take(loaded);
        this.emit({ kind: 'all', ids: [], remote: true });
      }).catch(() => {});
    } else {
      this.adoptAll(stored.kind, stored.rows);
    }
  }

  /** Reads what is stored, not what the other tab sent, so that both tabs end with the same. */
  private async rereadSettings(): Promise<void> {
    const { settings } = await this.load();
    this.settings = { ...DEFAULT_SETTINGS, ...settings };
    this.emit({ kind: 'settings', ids: [], remote: true });
  }

  /** Calls back when another tab stored this meta key. */
  onMeta(key: string, fn: () => void): void {
    this.metaListeners.set(key, [...(this.metaListeners.get(key) ?? []), fn]);
  }

  /** Shows what another tab put in the database. */
  async reload(): Promise<void> {
    this.take(await this.load());
    this.emit({ kind: 'all', ids: [], remote: true });
  }

  private take({ snapshot, owner, settings }: Awaited<ReturnType<LocalDb['load']>>): void {
    if (owner !== this.owner) this.unstored.clear();
    this.owner = owner;
    this.setSnapshot(snapshot);
    for (const { kind, row } of this.unstored.values()) {
      const map = this.map(kind) as Map<string, AnyRow>;
      if ((map.get(row.id)?.updatedAt ?? -1) < row.updatedAt) map.set(row.id, row);
    }
    this.settings = { ...DEFAULT_SETTINGS, ...(settings || {}) };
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
    const { owner } = this;
    const bases = new Map(rows.flatMap((r) => map.get(r.id) ?? []).map((r) => [r.id, r]));
    const stamped = rows.map((r) => {
      const prev = map.get(r.id);
      // Strictly increasing, so last-write-wins can't tie with our own older edit.
      return { ...r, updatedAt: Math.max(now, (prev?.updatedAt ?? 0) + 1) } as RowByKind[K];
    });
    const lost = stamped.some((r) => !map.has(r.id)) ? 'save' : 'change';
    for (const r of stamped) map.set(r.id, r);
    this.writes++;
    if (this.held) {
      this.held.push({ kind, rows: stamped });
      this.emit({ kind, ids: stamped.map((r) => r.id), remote: false });
      return stamped;
    }
    // An account's edits are queued even while signed out, for the next sign-in.
    const outbox: OutboxEntry[] | undefined = this.owner != null
      ? stamped.map((r) => ({ key: kind + ':' + r.id, kind, id: r.id, at: r.updatedAt }))
      : undefined;
    this.db.putRows(owner, kind, stamped, outbox, bases).then((merged) => {
      if (this.owner === owner) merged.forEach((r) => this.adopt(kind, r));
    }).catch((e) => {
      if (!(e instanceof AccountMovedError)) for (const row of stamped) this.unstored.set(kind + ':' + row.id, { kind, row });
      this.writeFailed(e, lost);
    });
    this.emit({ kind, ids: stamped.map((r) => r.id), remote: false });
    return stamped;
  }

  /** After a write: false if it was refused, because the database holds someone else's saves now, or if that can't be read. */
  async accepted(): Promise<boolean> {
    const { owner } = this;
    try {
      // Reads wait for the writes before them.
      const stored = (await this.db.getMeta<string | null>(META_LINKED)) ?? null;
      return stored === owner && this.owner === owner;
    } catch { return false; }
  }

  private writeFailed(e: unknown, lost: 'save' | 'change' | null): void {
    if (e instanceof AccountMovedError) this.onAccountMoved(lost); else this.onPersistError(e);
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

  /** Rows from the server: stored as-is (already stamped), never re-queued. A newer row another tab stored stays. */
  applyRemote<K extends Kind>(kind: K, rows: RowByKind[K][]): void {
    if (!rows.length) return;
    const map = this.map(kind);
    for (const r of rows) map.set(r.id, r);
    this.db.putRemote(this.owner, kind, rows)
      .then((newer) => newer.forEach((r) => this.adopt(kind, r)))
      .catch((e) => this.writeFailed(e, null));
    this.emit({ kind, ids: rows.map((r) => r.id), remote: true });
  }

  /** Shows a row another tab stored, if it is newer than the one here. It is in the database already. */
  adopt(kind: Kind, row: AnyRow): void { this.adoptAll(kind, [row]); }

  private adoptAll(kind: Kind, rows: AnyRow[]): void {
    const map = this.map(kind) as Map<string, AnyRow>;
    const newer = rows.filter((r) => (map.get(r.id)?.updatedAt ?? -1) < r.updatedAt);
    if (!newer.length) return;
    for (const r of newer) map.set(r.id, r);
    this.emit({ kind, ids: newer.map((r) => r.id), remote: true });
  }

  /**
   * Replace everything (sign-out wipe, account switch), and in the same step whose saves these are.
   * With `seen`, only if nothing was stored since that was read (see `replaceSnapshot`).
   */
  async replaceAll(s: Snapshot, owner = this.owner, seen?: Snapshot): Promise<void> {
    this.writes++;
    const { folders, links, plans } = this;
    const replaces = seen && { owner: this.owner, seen };
    this.setSnapshot(s);
    await this.changeOwner(owner, async () => {
      await this.db.replaceSnapshot(s, { [META_LINKED]: owner }, replaces);
      this.unstored.clear();
    }, () => {
      Object.assign(this, { folders, links, plans });
      this.emit({ kind: 'all', ids: [], remote: true });
    });
    this.emit({ kind: 'all', ids: [], remote: false });
  }

  /** Shows the new owner at once, and the old one again if that can't be stored. */
  private async changeOwner(owner: string | null, save: () => Promise<void>, undo: () => void = () => {}): Promise<void> {
    const before = this.owner;
    const shown = new Set([...this.folders.keys(), ...this.links.keys(), ...this.plans.keys()]);
    const held: NonNullable<Store['held']> = [];
    this.held = held;
    this.owner = owner;
    try { await save(); } catch (e) {
      this.owner = before;
      undo();
      throw e;
    } finally {
      if (this.held === held) this.held = null;
      const inbox = this.liveFolders().find((f) => f.isSystem)?.id;
      // After an undo, a save made meanwhile may be in a folder that is gone again.
      const rehome = (r: AnyRow): AnyRow => {
        if ('parentId' in r) return !r.parentId || this.folders.has(r.parentId) ? r : { ...r, parentId: null };
        return this.folders.has(r.folderId) || !inbox ? r : { ...r, folderId: inbox };
      };
      for (const { kind, rows } of held) {
        const map = this.map(kind);
        this.write(kind, rows.filter((r) => map.has(r.id) || !shown.has(r.id)).map(rehome) as never);
      }
    }
  }

  /** The same saves now belong to someone else, or to nobody. */
  async setOwner(owner: string | null): Promise<void> {
    await this.changeOwner(owner, () => this.db.setMeta(META_LINKED, owner));
  }

  setSettings(patch: Partial<Settings>): void {
    this.writes++;
    this.settings = { ...this.settings, ...patch };
    this.db.patchSettings(patch).catch((e) => this.onPersistError(e));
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
