import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountMovedError, memoryDb, openLocalDb, SavedMeanwhileError, type LocalDb } from './localStore';
import { freshInboxSnapshot } from './migrate';
import { Store } from './store';
import type { Link } from './types';

const link = (id: string, folderId: string): Link => ({
  id, folderId, url: 'https://x.example/' + id, platform: 'Link', title: id, titleSource: 'user', note: null, sharedText: null,
  thumbnailUrl: null, tags: [], status: 'unread', openedAt: null, aiMeta: null, createdAt: 1, updatedAt: 1, deletedAt: null,
});
const full = () => new DOMException('full', 'QuotaExceededError');

describe('a database write that changes whose saves these are', () => {
  let store: Store;
  let db: LocalDb;
  let n = 0;
  const moved = vi.fn();
  const ids = () => store.liveLinks().map((l) => l.id).sort();
  const stored = async () => (await db.loadSnapshot()).links.map((l) => [l.id, l.folderId]).sort();
  const queued = async () => (await db.outboxAll()).map((e) => e.id);
  /** Makes the next call fail, but only once `now` runs. */
  const failLater = (method: 'replaceSnapshot' | 'setMeta') => {
    let now!: () => void;
    const gate = new Promise<void>((r) => { now = r; });
    vi.spyOn(db, method).mockImplementationOnce(async () => { await gate; throw full(); });
    return now;
  };

  beforeEach(async () => {
    moved.mockClear();
    store = new Store();
    db = await openLocalDb('store-' + ++n);
    await store.init(db);
    store.onAccountMoved = moved;
    await store.replaceAll({ ...freshInboxSnapshot(1, 'home'), links: [link('mine', 'home')] }, null);
  });

  it('a first upload that cannot be stored leaves the guest saves, and later saves are stored', async () => {
    const fail = failLater('replaceSnapshot');
    const run = store.replaceAll({ ...freshInboxSnapshot(1, 'ann'), links: [link('mine', 'ann'), link('from-account', 'ann')] }, 'ann');
    store.write('links', [link('meanwhile', 'ann')]);
    store.patch('links', 'mine', { title: 'Edited meanwhile' });
    fail();
    await expect(run).rejects.toThrow('full');
    store.write('links', [link('after', 'home')]);
    expect(store.owner).toBeNull();
    expect(ids()).toEqual(['after', 'meanwhile', 'mine']);
    expect(await stored()).toEqual([['after', 'home'], ['meanwhile', 'home'], ['mine', 'home']]);
    expect((await db.loadSnapshot()).links.find((l) => l.id === 'mine')?.title).toBe('Edited meanwhile');
    expect(await queued()).toEqual([]);
    expect(moved).not.toHaveBeenCalled();
  });

  it('a save made while the new saves are being stored goes with them', async () => {
    const run = store.replaceAll(freshInboxSnapshot(1, 'ann'), 'ann');
    store.write('links', [link('meanwhile', 'ann')]);
    await run;
    expect(await stored()).toEqual([['meanwhile', 'ann']]);
    expect(await queued()).toEqual(['meanwhile']);
    expect(moved).not.toHaveBeenCalled();
  });

  it('a wipe that fails shows the saves that are still stored', async () => {
    const changes = vi.fn();
    failLater('replaceSnapshot')();
    store.subscribe(changes);
    await expect(store.replaceAll(freshInboxSnapshot(1, 'new'), null)).rejects.toThrow('full');
    expect(ids()).toEqual(['mine']);
    expect(store.folder('home')).toBeDefined();
    expect(store.folder('new')).toBeUndefined();
    expect(changes).toHaveBeenCalledWith({ kind: 'all', ids: [], remote: true });
  });

  it('unlinking that fails keeps the owner, and a save made meanwhile stays queued for them', async () => {
    await store.setOwner('ann');
    const fail = failLater('setMeta');
    const run = store.setOwner(null);
    store.write('links', [link('meanwhile', 'home')]);
    fail();
    await expect(run).rejects.toThrow('full');
    expect(store.owner).toBe('ann');
    expect(ids()).toEqual(['meanwhile', 'mine']);
    await vi.waitFor(async () => expect(await queued()).toEqual(['meanwhile']));
    expect(moved).not.toHaveBeenCalled();
  });
});

describe.each(['IndexedDB', 'memory'])('replacing the saves that were read (%s)', (where) => {
  let n = 0;
  const home = { ...freshInboxSnapshot(1, 'home'), links: [link('mine', 'home')] };
  const next = freshInboxSnapshot(1, 'ann');
  async function setUp() {
    const db = where === 'memory' ? memoryDb() : await openLocalDb('replaces-' + ++n);
    await db.replaceSnapshot(home, { linkedUserId: null });
    return db;
  }

  it('replaces exactly those, also when more is only in memory', async () => {
    const db = await setUp();
    await db.replaceSnapshot(next, {}, { owner: null, seen: { ...home, links: [...home.links, link('unstored', 'home')] } });
    expect((await db.loadSnapshot()).links).toEqual([]);
  });

  it('changes nothing after a new save, an edit, a delete or a change of owner', async () => {
    const changes: Array<[(db: LocalDb) => Promise<void>, new () => Error]> = [
      [(db) => db.putRows(null, 'links', [link('new', 'home')]), SavedMeanwhileError],
      [(db) => db.putRows(null, 'links', [{ ...link('mine', 'home'), title: 'Edited', updatedAt: 2 }]), SavedMeanwhileError],
      [(db) => db.putRows(null, 'links', [{ ...link('mine', 'home'), deletedAt: 2, updatedAt: 2 }]), SavedMeanwhileError],
      [(db) => db.setMeta('linkedUserId', 'bob'), AccountMovedError],
    ];
    for (const [change, error] of changes) {
      const db = await setUp();
      await change(db);
      const before = await db.loadSnapshot();
      await expect(db.replaceSnapshot(next, { linkedUserId: 'ann' }, { owner: null, seen: home })).rejects.toThrow(error);
      expect(await db.loadSnapshot()).toEqual(before);
      expect(await db.getMeta('linkedUserId')).not.toBe('ann');
    }
  });
});
