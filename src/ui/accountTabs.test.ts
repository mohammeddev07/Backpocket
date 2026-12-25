import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AuthUser } from '../cloud/auth';
import type { LocalDb } from '../data/localStore';
import type { Folder, Link, Snapshot } from '../data/types';

// Two tabs on one device. Each test loads the app's modules afresh against a
// shared IndexedDB, with the real store, sync, view and sign-in flow; the other
// tab is a second connection to the same database. Only the network is made up.
const person = (id: string): AuthUser => ({ id, email: id + '@example.com', name: id, avatarUrl: null });
const ann = person('ann');
const bob = person('bob');
const auth = vi.hoisted(() => ({ user: null as unknown, tell: (_u: unknown): unknown => undefined, signOuts: 0 }));
const net = vi.hoisted(() => ({ fail: false, beforeFail: null as null | (() => Promise<void>), uploads: [] as Array<{ kind: string; as: string; row: Record<string, unknown> }> }));

vi.mock('../config', async (original) => ({ ...(await original<object>()), CLOUD_CONFIGURED: true }));
vi.mock('../cloud/auth', () => ({
  currentUser: () => auth.user, initAuth: async () => auth.user, oauthCallbackInfo: () => ({ isCallback: false }),
  onAuthChange: (fn: (u: unknown) => unknown) => { auth.tell = fn; },
  signOut: async () => { auth.signOuts++; auth.user = null; auth.tell(null); },
}));
vi.mock('../cloud/supabase', () => {
  const channel = { on: () => channel, subscribe: () => channel };
  const from = (kind: string) => {
    let asked: string[] = [];
    const q = {
      select: () => q, eq: () => q, order: () => q, limit: () => q, gte: () => q, in: (_col: string, ids: string[]) => { asked = ids; return q; },
      maybeSingle: async () => ({ data: kind === 'user_ai' ? { ai_enabled: true, weekly_sort: true } : null, error: null }),
      upsert: async (rows: Array<Record<string, unknown>>) => {
        for (const row of rows) net.uploads.push({ kind, as: (auth.user as AuthUser | null)?.id ?? '', row });
        return { error: null };
      },
      then: async (done: (v: unknown) => void) => {
        if (net.fail) await net.beforeFail?.();
        done(net.fail ? { data: null, error: new Error('Failed to fetch') } : { data: asked.map((id) => ({ id })), error: null });
      },
    };
    return q;
  };
  const client = {
    from, rpc: async () => ({ data: { folders: [], links: [], plans: [] }, error: null }),
    realtime: { setAuth: async () => {} }, channel: () => channel, removeChannel: async () => 'ok',
  };
  return { hasStoredSession: () => !!auth.user, getSupabase: async () => client };
});
vi.mock('./view', async (original) => {
  const real = await original<typeof import('./view')>();
  return { ...real, go: vi.fn(real.go) };
});
const toasts = vi.hoisted(() => [] as string[]);
vi.mock('./toast', () => ({ showToast: (text: string) => { toasts.push(text); } }));

const wait = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const folder = (id: string, p: Partial<Folder> = {}): Folder => ({
  id, parentId: null, name: id, color: '#888888', isSystem: false, position: 1, createdAt: 1, updatedAt: 1, deletedAt: null, ...p,
});
const link = (id: string, folderId: string, p: Partial<Link> = {}): Link => ({
  id, folderId, url: 'https://x.example/' + id, platform: 'Link', title: id, titleSource: 'user', note: null, sharedText: null,
  thumbnailUrl: null, tags: [], status: 'unread', openedAt: null, aiMeta: null, createdAt: 1, updatedAt: 1, deletedAt: null, ...p,
});
const savesFor = (id: string): Snapshot => ({
  folders: [folder(id, { isSystem: true }), folder(id + '-trips')], links: [link(id + '-link', id + '-trips')], plans: [],
});

/** Sync waits 1.5 s after an edit. */
const AFTER_DEBOUNCE = 4000;

let dbCount = 0;
let dbName = '';
let other: LocalDb;

/** What another tab does when someone signs in there and their saves replace the ones here. */
async function otherTabHolds(id: string | null, saves: Snapshot): Promise<void> {
  await other.outboxClear();
  await other.replaceSnapshot(saves, { linkedUserId: id });
}

/** Opens the app as main.ts does, on the Daily Queue. `ready` resolves once the account is connected. */
async function load() {
  vi.resetModules();
  const { store } = await import('../data/store');
  const { openLocalDb } = await import('../data/localStore');
  const v = await import('./view');
  const access = await import('../ai/access');
  const sync = await import('../data/sync');
  const account = await import('./account');
  await store.init(await openLocalDb(dbName));
  store.subscribe(v.scheduleRender);
  account.onAccountChange((u) => void access.refreshAiAccess(u));
  v.go('queue');
  vi.mocked(v.go).mockClear();
  const loads = vi.spyOn(store.db, 'load');
  stop = () => sync.stopSync('signed-out');
  return { store, view: v.view, go: vi.mocked(v.go), access, sync, loads, ready: account.initAccount() };
}
let stop = () => {};
const tell = (u: AuthUser | null) => { auth.user = u; void auth.tell(u); };
const shown = (id: string) => document.getElementById(id)!.classList.contains('show');
const click = (id: string) => document.getElementById(id)!.click();
const uploaded = (id: string) => net.uploads.filter((u) => u.row.id === id);

beforeEach(async () => {
  document.body.innerHTML = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html').body.innerHTML;
  window.matchMedia ??= (() => ({ matches: true, addEventListener() {} })) as never;
  localStorage.clear();
  auth.user = null;
  auth.signOuts = 0;
  net.uploads = [];
  net.fail = false;
  net.beforeFail = null;
  toasts.length = 0;
  dbName = 'tabs-' + ++dbCount;
  const { openLocalDb } = await import('../data/localStore');
  other = await openLocalDb(dbName);
});
afterEach(() => stop());

it('an ordinary signed-in load neither reloads the saves nor leaves the Daily Queue', async () => {
  await otherTabHolds('ann', savesFor('ann'));
  auth.user = ann;
  const app = await load();
  app.view.query = 'typed early';
  app.view.selectMode = true;
  await app.ready;
  await vi.waitFor(() => expect(app.access.aiMode()).toBe('on'));
  expect(app.loads).not.toHaveBeenCalled();
  expect(app.go).not.toHaveBeenCalled();
  expect(app.view).toMatchObject({ mode: 'queue', query: 'typed early', selectMode: true });
});

it('an edit made right after a load still syncs', async () => {
  await otherTabHolds('ann', savesFor('ann'));
  auth.user = ann;
  const app = await load();
  expect(app.store.owner).toBe('ann');
  app.store.patch('links', 'ann-link', { title: 'Edited early' });
  await app.ready;
  await vi.waitFor(() => expect(uploaded('ann-link').at(-1)?.row.title).toBe('Edited early'), AFTER_DEBOUNCE);
  expect(app.store.link('ann-link')!.title).toBe('Edited early');
  await vi.waitFor(async () => expect(await app.store.db.outboxAll()).toEqual([]));
});

it('when another tab switched the account, this tab shows the new saves, stays where it was and sends none of the old ones', async () => {
  await otherTabHolds('ann', savesFor('ann'));
  auth.user = ann;
  const app = await load();
  await app.ready;
  app.view.query = 'typed';
  await otherTabHolds('bob', savesFor('bob'));
  await other.putRows('bob', 'links', [link('bob-new', 'bob')], [{ key: 'links:bob-new', kind: 'links', id: 'bob-new', at: 1 }]);
  tell(bob);
  await vi.waitFor(() => expect(app.access.aiMode()).toBe('on'));
  expect(app.store.liveLinks().map((l) => l.id).sort()).toEqual(['bob-link', 'bob-new']);
  expect(app.go).not.toHaveBeenCalled();
  expect(app.view).toMatchObject({ mode: 'queue', query: 'typed' });
  await vi.waitFor(() => expect(uploaded('bob-new')).toHaveLength(1));
  expect(net.uploads.filter((u) => String(u.row.id).startsWith('ann'))).toEqual([]);
});

it('leaves a folder the new account does not have', async () => {
  await otherTabHolds('ann', savesFor('ann'));
  auth.user = ann;
  const app = await load();
  await app.ready;
  app.view.mode = 'folder';
  app.view.folderId = 'ann-trips';
  await otherTabHolds('bob', savesFor('bob'));
  tell(bob);
  await vi.waitFor(() => expect(app.access.aiMode()).toBe('on'));
  expect(app.view.mode).toBe('all');
});

it('a save made while the new saves load is refused and says so', async () => {
  await otherTabHolds('ann', savesFor('ann'));
  auth.user = ann;
  const app = await load();
  await app.ready;
  await otherTabHolds('bob', savesFor('bob'));
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  app.loads.mockImplementation(async () => { const s = await other.load(); await gate; return s; });
  tell(bob);
  await vi.waitFor(() => expect(app.loads).toHaveBeenCalled());
  app.store.write('links', [link('just-saved', 'ann-trips')]);
  app.store.patch('links', 'ann-link', { title: 'Private to Ann' });
  open();
  await vi.waitFor(() => expect(app.access.aiMode()).toBe('on'));
  await wait(20);
  expect(toasts.filter((t) => t.startsWith('Not saved'))).toHaveLength(1);
  expect(app.store.liveLinks().map((l) => l.id)).toEqual(['bob-link']);
  expect((await other.loadSnapshot()).links.map((l) => l.id)).toEqual(['bob-link']);
  expect(await other.outboxAll()).toEqual([]);
});

/** Bob signs in here but the download fails, so this tab still has Ann's saves. Then another tab switches to Bob. */
async function failedSwitch() {
  await otherTabHolds('ann', savesFor('ann'));
  auth.user = ann;
  const app = await load();
  await app.ready;
  tell(null);
  net.fail = true;
  tell(bob);
  await vi.waitFor(() => expect(app.sync.syncState().status).toBe('error'));
  net.fail = false;
  expect(app.store.link('ann-link')).toBeDefined();
  await otherTabHolds('bob', savesFor('bob'));
  return app;
}

it('after a failed switch here and a finished one in another tab, a save is refused, explained, and the new saves load', async () => {
  const app = await failedSwitch();
  app.store.write('links', [link('ann-secret', 'ann-trips')]);
  await vi.waitFor(() => expect(app.access.aiMode()).toBe('on'));
  expect(toasts.filter((t) => t.startsWith('Not saved'))).toHaveLength(1);
  expect(app.store.liveLinks().map((l) => l.id)).toEqual(['bob-link']);
  await app.sync.syncNow();
  expect((await other.loadSnapshot()).links.map((l) => l.id)).toEqual(['bob-link']);
  expect(net.uploads).toEqual([]);
  // And this tab works for Bob from here on.
  app.store.write('links', [link('bobs-own', 'bob')]);
  await app.sync.syncNow();
  expect(uploaded('bobs-own')).toMatchObject([{ as: 'bob', row: { user_id: 'bob' } }]);
});

it('a background change to an old save is refused too, and does not claim a save was lost', async () => {
  const app = await failedSwitch();
  app.store.patch('links', 'ann-link', { thumbnailUrl: 'https://x.example/t.png' });
  await vi.waitFor(() => expect(app.access.aiMode()).toBe('on'));
  expect(toasts.some((t) => t.startsWith('Not saved'))).toBe(false);
  expect(toasts).toHaveLength(1);
  expect((await other.loadSnapshot()).links.map((l) => l.id)).toEqual(['bob-link']);
  expect(await other.outboxAll()).toEqual([]);
});

it('a download that fails after another tab finished the switch loads the new saves', async () => {
  await otherTabHolds('ann', savesFor('ann'));
  auth.user = ann;
  const app = await load();
  await app.ready;
  tell(null);
  net.fail = true;
  net.beforeFail = () => otherTabHolds('bob', savesFor('bob'));
  tell(bob);
  await vi.waitFor(() => expect(app.access.aiMode()).toBe('on'));
  expect(app.store.liveLinks().map((l) => l.id)).toEqual(['bob-link']);
});

it('a save made while "Switch accounts?" is open, after another tab switched, is refused', async () => {
  await otherTabHolds('ann', savesFor('ann'));
  await other.putRows('ann', 'links', [link('ann-unsent', 'ann')], [{ key: 'links:ann-unsent', kind: 'links', id: 'ann-unsent', at: 1 }]);
  auth.user = bob;
  const app = await load();
  await vi.waitFor(() => expect(shown('confirmModal')).toBe(true));
  await otherTabHolds('bob', savesFor('bob'));
  app.store.write('links', [link('ann-secret', 'ann')]);
  await vi.waitFor(() => expect(toasts.some((t) => t.startsWith('Not saved'))).toBe(true));
  expect((await other.loadSnapshot()).links.map((l) => l.id)).toEqual(['bob-link']);
  click('confirmOkBtn');
  await vi.waitFor(() => expect(app.access.aiMode()).toBe('on'));
  expect(app.store.liveLinks().map((l) => l.id)).toEqual(['bob-link']);
  expect(net.uploads).toEqual([]);
});

it('a tab that has not heard of the switch shows the new saves without switching back', async () => {
  await otherTabHolds('ann', savesFor('ann'));
  auth.user = ann;
  const app = await load();
  await app.ready;
  await vi.waitFor(() => expect(app.sync.syncState().status).toBe('synced'));
  await otherTabHolds('bob', savesFor('bob'));
  await app.sync.syncNow();
  await vi.waitFor(() => expect(app.store.liveLinks().map((l) => l.id)).toEqual(['bob-link']));
  await wait(20);
  expect(app.access.aiReady()).toBe(false);
  expect(app.sync.syncState()).toMatchObject({ status: 'signed-out', message: undefined });
  expect(await other.getMeta('linkedUserId')).toBe('bob');
  expect(toasts).toEqual([]);
  tell(bob);
  await vi.waitFor(() => expect(app.access.aiMode()).toBe('on'));
  expect(net.uploads).toEqual([]);
});

it('saves another tab removed are not offered to the next account', async () => {
  await otherTabHolds('ann', savesFor('ann'));
  auth.user = ann;
  const app = await load();
  await app.ready;
  tell(null);
  await otherTabHolds(null, { folders: [folder('inbox', { isSystem: true })], links: [], plans: [] });
  tell(bob);
  await vi.waitFor(() => expect(app.access.aiMode()).toBe('on'));
  expect(shown('uploadModal')).toBe(false);
  expect(app.store.liveLinks()).toEqual([]);
  expect(uploaded('ann-link')).toEqual([]);
});

it('a first upload that does not fit on the device loses nothing, and the next save is stored', async () => {
  await otherTabHolds(null, savesFor('guest'));
  auth.user = ann;
  const app = await load();
  await vi.waitFor(() => expect(shown('uploadModal')).toBe(true));
  vi.spyOn(app.store.db, 'replaceSnapshot').mockRejectedValueOnce(new DOMException('full', 'QuotaExceededError'));
  click('uploadConfirmBtn');
  await vi.waitFor(() => expect(app.sync.syncState().status).toBe('pending-link'));
  app.store.write('links', [link('after', 'guest')]);
  await wait(20);
  expect(toasts).toEqual([]);
  expect((await other.loadSnapshot()).links.map((l) => l.id).sort()).toEqual(['after', 'guest-link']);
  expect(app.store.liveLinks().map((l) => l.id).sort()).toEqual(['after', 'guest-link']);
});

it('an upload answered after another tab changed the account uploads nothing and connects the new one', async () => {
  await otherTabHolds(null, savesFor('guest'));
  auth.user = ann;
  const app = await load();
  await vi.waitFor(() => expect(shown('uploadModal')).toBe(true));
  tell(null);
  await otherTabHolds('bob', savesFor('bob'));
  tell(bob);
  await wait(20);
  click('uploadConfirmBtn');
  await vi.waitFor(() => expect(app.access.aiMode()).toBe('on'));
  expect(shown('uploadModal')).toBe(false);
  expect(app.store.liveLinks().map((l) => l.id)).toEqual(['bob-link']);
  expect(await other.getMeta('linkedUserId')).toBe('bob');
  expect(net.uploads).toEqual([]);
});

it('an upload answered after signing out in another tab does nothing', async () => {
  await otherTabHolds(null, savesFor('guest'));
  auth.user = ann;
  const app = await load();
  await vi.waitFor(() => expect(shown('uploadModal')).toBe(true));
  tell(null);
  await wait(5);
  click('uploadConfirmBtn');
  await wait(50);
  expect(net.uploads).toEqual([]);
  expect(shown('uploadModal')).toBe(false);
  expect(app.sync.syncState().status).toBe('local');
  expect(await other.getMeta('linkedUserId')).toBeNull();
  expect(app.store.liveLinks().map((l) => l.id)).toEqual(['guest-link']);
});

it('an upload answered after another tab already connected the same account is not repeated', async () => {
  await otherTabHolds(null, savesFor('guest'));
  auth.user = ann;
  const app = await load();
  await vi.waitFor(() => expect(shown('uploadModal')).toBe(true));
  await otherTabHolds('ann', savesFor('ann'));
  click('uploadConfirmBtn');
  await vi.waitFor(() => expect(app.access.aiMode()).toBe('on'));
  expect(app.store.liveLinks().map((l) => l.id)).toEqual(['ann-link']);
  expect(net.uploads).toEqual([]);
});

it.each(['confirmOkBtn', 'confirmCancelBtn'])('an old "Switch accounts?" (%s) neither signs the new person out nor touches their saves', async (answer) => {
  await otherTabHolds('ann', savesFor('ann'));
  await other.putRows('ann', 'links', [link('ann-unsent', 'ann')], [{ key: 'links:ann-unsent', kind: 'links', id: 'ann-unsent', at: 1 }]);
  auth.user = person('cat');
  const app = await load();
  await vi.waitFor(() => expect(shown('confirmModal')).toBe(true));
  tell(null);
  await otherTabHolds('bob', savesFor('bob'));
  tell(bob);
  await wait(20);
  click(answer);
  await vi.waitFor(() => expect(app.access.aiMode()).toBe('on'));
  expect(auth.signOuts).toBe(0);
  expect(app.store.liveLinks().map((l) => l.id)).toEqual(['bob-link']);
  expect(await other.getMeta('linkedUserId')).toBe('bob');
  expect(net.uploads).toEqual([]);
});
