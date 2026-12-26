import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountMovedError, memoryDb, openLocalDb, SavedMeanwhileError, type LocalDb } from './localStore';
import { freshInboxSnapshot } from './migrate';
import { Store } from './store';
import type { Link, Plan } from './types';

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

describe('two tabs that loaded the same saves', () => {
  let n = 0;
  let first: Store;
  let second: Store;
  let db: LocalDb;
  const item = (id: string, done = false) => ({ id, text: id, done, linkIds: [] });
  const plan: Plan = { id: 'plan', folderId: 'home', title: 'Plan', summary: '', items: [item('a'), item('b')], model: '', createdAt: 1, updatedAt: 1, deletedAt: null };
  const mine = async () => (await db.loadSnapshot()).links.find((l) => l.id === 'mine')!;

  beforeEach(async () => {
    const name = 'two-tabs-' + ++n;
    db = await openLocalDb(name);
    await db.replaceSnapshot({ ...freshInboxSnapshot(1, 'home'), links: [{ ...link('mine', 'home'), tags: ['old'] }], plans: [plan] }, { linkedUserId: 'ann' });
    [first, second] = [new Store(), new Store()];
    await first.init(db);
    await second.init(await openLocalDb(name));
  });

  // In these four, both tabs change it before either hears of the other's change.
  it('keeps both changes to one save, shows them, and queues what was stored', async () => {
    first.patch('links', 'mine', { note: 'from the first' });
    // Twice in a row: the second write starts before the first one is stored.
    second.patch('links', 'mine', { favorite: true });
    second.patch('links', 'mine', { status: 'done' });
    await vi.waitFor(() => expect(second.link('mine')).toMatchObject({ note: 'from the first', favorite: true, status: 'done' }));
    const row = await mine();
    expect(row).toEqual(second.link('mine'));
    expect((await db.outboxAll()).map((e) => [e.id, e.at])).toEqual([['mine', row.updatedAt]]);
  });

  it('keeps tags and plan steps changed in both', async () => {
    first.patch('links', 'mine', { tags: ['old', 'first'] });
    first.patch('plans', 'plan', { items: [item('a', true), item('b'), item('c')] });
    second.patch('links', 'mine', { tags: ['second'] }); // also removes "old"
    second.patch('plans', 'plan', { items: [item('a'), item('b', true)] });
    await second.accepted();
    expect((await mine()).tags).toEqual(['first', 'second']);
    expect((await db.loadSnapshot()).plans[0].items).toEqual([item('a', true), item('b', true), item('c')]);
  });

  it('does not bring back a save the other tab deleted', async () => {
    first.softDelete('links', ['mine']);
    second.patch('links', 'mine', { openedAt: 5 });
    await second.accepted();
    expect((await mine()).deletedAt).not.toBeNull();
    await vi.waitFor(() => expect(second.link('mine')).toBeUndefined());
  });

  it('the later change wins when both changed the same field', async () => {
    first.patch('links', 'mine', { title: 'First' });
    second.patch('links', 'mine', { title: 'Second' });
    await second.accepted();
    expect((await mine()).title).toBe('Second');
  });

  it('shows a new, a changed and a deleted save at once, and tells its listeners', async () => {
    const heard = vi.fn();
    second.subscribe(heard);
    first.write('links', [link('new', 'home')]);
    first.patch('links', 'mine', { note: 'from the first' });
    await vi.waitFor(() => expect(second.link('mine')?.note).toBe('from the first'));
    expect(second.link('new')).toBeDefined();
    expect(heard).toHaveBeenCalledWith({ kind: 'links', ids: ['mine'], remote: true });
    first.softDelete('links', ['new']);
    await vi.waitFor(() => expect(second.link('new')).toBeUndefined());
  });

  it('shows what sync brought to the other tab, and an import that replaced everything', async () => {
    first.applyRemote('links', [link('synced', 'home')]);
    await vi.waitFor(() => expect(second.link('synced')).toBeDefined());
    await first.replaceAll({ ...freshInboxSnapshot(1, 'home'), links: [link('imported', 'home')] });
    await vi.waitFor(() => expect(second.liveLinks().map((l) => l.id)).toEqual(['imported']));
  });

  it('never shows the saves of another account', async () => {
    await first.replaceAll({ ...freshInboxSnapshot(1, 'bob'), links: [link('bobs', 'bob')] }, 'bob');
    first.write('links', [link('bobs-new', 'bob')]);
    await first.accepted();
    await new Promise((r) => setTimeout(r, 30));
    expect(second.owner).toBe('ann');
    expect(second.liveLinks().map((l) => l.id)).toEqual(['mine']);
  });

  it('misses nothing that is stored while a tab is still loading', async () => {
    const slow = await openLocalDb('two-tabs-' + n);
    const load = slow.load.bind(slow);
    let read!: () => void;
    const hasRead = new Promise<void>((r) => { read = r; });
    let go!: () => void;
    const gate = new Promise<void>((r) => { go = r; });
    slow.load = async () => { const out = await load(); read(); await gate; return out; };
    const third = new Store();
    const ready = third.init(slow);
    await hasRead;
    first.patch('links', 'mine', { note: 'meanwhile' });
    await vi.waitFor(() => expect(second.link('mine')?.note).toBe('meanwhile'));
    go();
    await ready;
    expect(third.link('mine')?.note).toBe('meanwhile');
  });

  it('keeps and shows different settings changed in both at the same moment', async () => {
    first.setSettings({ theme: 'light' });
    second.setSettings({ localIconsOnly: true });
    const both = { theme: 'light', localIconsOnly: true };
    await vi.waitFor(() => expect([first.settings, second.settings]).toMatchObject([both, both]));
    expect(await db.getMeta('settings')).toMatchObject(both);
  });

  it('ends up with the same setting in both when both changed it', async () => {
    first.setSettings({ theme: 'light' });
    second.setSettings({ theme: 'dark' });
    await vi.waitFor(async () => {
      const kept = (await db.getMeta<{ theme: string }>('settings'))!.theme;
      expect([first.settings.theme, second.settings.theme]).toEqual([kept, kept]);
    });
  });

  it('says when the other tab stored something else, such as the queue order', async () => {
    const [here, there] = [vi.fn(), vi.fn()];
    first.onMeta('order', here);
    second.onMeta('order', there);
    await first.db.setMeta('unrelated', 1);
    await first.db.setMeta('order', [2, 1]);
    await vi.waitFor(() => expect(there).toHaveBeenCalledTimes(1));
    expect(here).not.toHaveBeenCalled();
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
    const changes: Array<[(db: LocalDb) => Promise<unknown>, new () => Error]> = [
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
