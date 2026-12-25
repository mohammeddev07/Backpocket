import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { AuthUser } from '../cloud/auth';

// Real sign-in flow and access rules; only the network is made up. Everyone
// here has agreed to AI and has a Gemini key, so the only thing between them
// and sending is whose saves this device holds.
const person = (id: string): AuthUser => ({ id, email: id + '@example.com', name: id, avatarUrl: null });
const ann = person('ann');
const bob = person('bob');
const auth = vi.hoisted(() => ({ user: null as unknown, tell: (_u: unknown): unknown => undefined }));
const net = vi.hoisted(() => ({ gate: null as Promise<void> | null, down: false }));

vi.mock('../config', async (original) => ({ ...(await original<object>()), CLOUD_CONFIGURED: true }));
vi.mock('../cloud/auth', () => ({
  currentUser: () => auth.user, initAuth: async () => auth.user, oauthCallbackInfo: () => ({ isCallback: false }),
  onAuthChange: (fn: (u: unknown) => unknown) => { auth.tell = fn; },
  signOut: async () => { auth.user = null; auth.tell(null); },
}));
vi.mock('../cloud/supabase', () => ({
  hasStoredSession: () => false,
  getSupabase: async () => ({ from: () => ({ select: () => ({ eq: () => ({
    maybeSingle: async () => (net.down ? { data: null, error: {} } : { data: { ai_enabled: true, weekly_sort: true }, error: null }),
  }) }) }) }),
}));
const go = vi.hoisted(() => vi.fn());
vi.mock('./view', () => ({ go, renderMain: () => {}, renderNav: () => {}, view: {} }));
vi.mock('./toast', () => ({ showToast: () => {} }));
vi.mock('../data/sync', async (original) => {
  const real = await original<typeof import('../data/sync')>();
  const { store } = await import('../data/store');
  return {
    ...real, startSync: () => {}, installSyncTriggers: () => {},
    fetchAccount: async () => { await net.gate; if (net.down) throw new Error('offline'); return { snapshot: { folders: [], links: [], plans: [] }, cursors: {} }; },
    adoptAccount: async (uid: string, a: { snapshot: never }, merge?: { merged: never }) => {
      await store.replaceAll(merge ? merge.merged : a.snapshot);
      await store.db.setMeta('linkedUserId', uid);
    },
  };
});

const { store } = await import('../data/store');
const { openLocalDb } = await import('../data/localStore');
const { freshInboxSnapshot } = await import('../data/migrate');
const { createLink } = await import('../actions');
const access = await import('../ai/access');
const { setByokKey } = await import('../ai/byok');
const { initAccount, onAccountChange, onAccountConnected, uploadSaves } = await import('./account');
const { byId } = await import('./dom');

const connected = vi.fn();
const ready = () => access.aiReady() || access.ownKeyReady();
const uploadOpen = () => byId('uploadModal').classList.contains('show');
const wait = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const signIn = (u: AuthUser | null) => { auth.user = u; void auth.tell(u); };
const save = () => createLink({ url: 'https://x.example/secret', folderId: 'inbox', title: 'Secret' });

beforeAll(async () => {
  document.body.innerHTML = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html').body.innerHTML;
  window.matchMedia ??= (() => ({ matches: true, addEventListener() {} })) as never;
  await store.init(await openLocalDb('account-link-test'));
  onAccountChange((u) => void access.refreshAiAccess(u));
  onAccountConnected(connected);
  await initAccount();
});

beforeEach(async () => {
  Object.assign(net, { gate: null, down: false });
  signIn(null);
  await wait(5);
  byId('uploadModal').classList.remove('show');
  localStorage.clear();
  setByokKey('AIzaSyA123456789012345678901234');
  await store.replaceAll(freshInboxSnapshot(1, 'inbox'));
  await store.db.setMeta('linkedUserId', null);
  await wait(260);
  connected.mockClear();
});

it('a device that already holds the account is ready, offline too', async () => {
  signIn(ann);
  await vi.waitFor(() => expect(ready()).toBe(true));
  signIn(null);
  await wait(5);
  net.down = true;
  signIn(ann);
  await vi.waitFor(() => expect(access.aiReady()).toBe(true));
});

it('after an account switch, nothing is ready while the last person\'s saves are here', async () => {
  signIn(ann);
  await vi.waitFor(() => expect(ready()).toBe(true));
  save();
  signIn(null);
  await wait(5);
  let open!: () => void;
  net.gate = new Promise((r) => { open = r; });
  signIn(bob);
  await wait(20);
  expect(store.liveLinks()).toHaveLength(1);
  expect(ready()).toBe(false);
  open();
  await vi.waitFor(() => expect(ready()).toBe(true));
  expect(store.liveLinks()).toHaveLength(0);
});

it('guest saves wait for the upload question, and an upload makes AI ready and asks', async () => {
  save();
  signIn(ann);
  await vi.waitFor(() => expect(uploadOpen()).toBe(true));
  await wait(20);
  expect(ready()).toBe(false);
  expect(access.aiProblem()).toBeNull();
  byId('uploadConfirmBtn').click();
  await vi.waitFor(() => expect(ready()).toBe(true), 2000);
  await vi.waitFor(() => expect(connected).toHaveBeenCalledTimes(1), 2000);
  expect(uploadOpen()).toBe(false);
});

it('after "Not now", AI stays off until the saves are uploaded', async () => {
  save();
  signIn(ann);
  await vi.waitFor(() => expect(uploadOpen()).toBe(true));
  byId('uploadLaterBtn').click();
  await vi.waitFor(() => expect(access.aiProblem()).toBe('needs-upload'));
  await access.refreshAiAccess(ann);
  expect(ready()).toBe(false);
  expect(connected).not.toHaveBeenCalled();
  uploadSaves();
  await vi.waitFor(() => expect(uploadOpen()).toBe(true));
  expect(ready()).toBe(false);
  byId('uploadConfirmBtn').click();
  await vi.waitFor(() => expect(ready()).toBe(true), 2000);
});

it('a connection that fails says so instead of guessing', async () => {
  net.down = true;
  signIn(bob);
  await vi.waitFor(() => expect(access.aiProblem()).toBe('not-connected'));
  expect(ready()).toBe(false);
});

it('a tab still showing old saves reloads them when another tab switched the account', async () => {
  save();
  await wait(5);
  const db = store.db;
  const theirs = vi.spyOn(db, 'loadSnapshot').mockResolvedValue(freshInboxSnapshot(1, 'bob-inbox'));
  await db.setMeta('linkedUserId', 'bob');
  go.mockClear();
  signIn(bob);
  await vi.waitFor(() => expect(ready()).toBe(true));
  expect(store.liveLinks()).toHaveLength(0);
  expect(go).not.toHaveBeenCalled();
  theirs.mockRestore();
});
