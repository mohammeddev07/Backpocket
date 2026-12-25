import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ ready: true, own: false, user: { id: 'ann' } }));
const calls = vi.hoisted(() => ({ server: vi.fn(), own: vi.fn(), limit: vi.fn(), rejected: vi.fn(() => false) }));
vi.mock('../cloud/auth', () => ({ currentUser: () => state.user }));
vi.mock('../ai/access', () => ({ aiReady: () => state.ready, ownKeyReady: () => state.own, aiSettled: async () => {} }));
vi.mock('../ai/client', () => ({
  AiError: class extends Error { constructor(public code: string, m: string, _r?: number, public limit?: object) { super(m); } },
  serverCall: calls.server, ownKeyCall: calls.own,
}));
vi.mock('../ai/serverSort', () => ({ showLimit: calls.limit, showKeyRejected: calls.rejected }));
vi.mock('./list', () => ({ addRenderHook: () => {}, fallbackTile: () => document.createElement('i'), openLink: () => {} }));

document.body.innerHTML = '<div id="recapCard"></div><div id="listToolbar"></div>';
const { AiError } = await import('../ai/client');
const { store } = await import('../data/store');
const { openLocalDb } = await import('../data/localStore');
const { freshInboxSnapshot } = await import('../data/migrate');
const { createLink } = await import('../actions');
const { initRecap } = await import('./recap');

const LIMIT = { scope: 'you' as const, resetAt: '2026-12-26T00:00:00Z' };
const written = { headline: 'Noodles all week', summary: 's', pick_ids: [] };
let dbn = 0;
async function recap(): Promise<{ headline: string; ai: boolean; at: number }> {
  initRecap();
  await vi.advanceTimersByTimeAsync(4000);
  vi.useRealTimers();
  await new Promise((r) => setTimeout(r, 40));
  return (await store.db.getMeta('recap'))!;
}
beforeEach(async () => {
  vi.clearAllMocks();
  Object.assign(state, { ready: true, own: false, user: { id: 'ann' } });
  await store.init(await openLocalDb('recap-' + ++dbn));
  await store.replaceAll(freshInboxSnapshot(1, 'inbox'));
  for (let i = 0; i < 3; i++) createLink({ url: 'https://x.example/' + i, folderId: 'inbox' });
  await store.db.setMeta('recap', { at: 1, dismissed: true, pickIds: [] });
  vi.useFakeTimers({ toFake: ['setTimeout'] });
});
afterEach(() => { vi.useRealTimers(); });

it('is written by the server, which gets no text', async () => {
  calls.server.mockResolvedValue({ recap: written });
  expect(await recap()).toMatchObject({ headline: 'Noodles all week', ai: true });
  expect(calls.server).toHaveBeenCalledWith('recap', {});
});

it('sends nothing without permission', async () => {
  state.ready = false;
  expect(await recap()).toMatchObject({ headline: 'Your week in saves', ai: false });
  expect(calls.server).not.toHaveBeenCalled();
});

it('uses the own key after a limit, and only then', async () => {
  state.own = true;
  calls.server.mockRejectedValueOnce(new AiError('failed', 'down'));
  expect(await recap()).toMatchObject({ ai: false });
  expect(calls.own).not.toHaveBeenCalled();
  expect(calls.limit).not.toHaveBeenCalled();
});

it('after a limit: the own key, or the message and the plain version', async () => {
  state.own = true;
  calls.server.mockRejectedValue(new AiError('limit', 'l', undefined, LIMIT));
  calls.own.mockResolvedValueOnce({ recap: written });
  expect(await recap()).toMatchObject({ ai: true });
  expect(calls.limit).not.toHaveBeenCalled();

  await store.db.setMeta('recap', { at: 1, dismissed: true, pickIds: [] });
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  calls.own.mockRejectedValueOnce(new Error('no'));
  expect(await recap()).toMatchObject({ headline: 'Your week in saves', ai: false });
  expect(calls.limit).toHaveBeenCalledWith({ ...LIMIT, saving: false });
});

it('says that the own key was rejected instead of the limit', async () => {
  state.own = true;
  calls.server.mockRejectedValue(new AiError('limit', 'l', undefined, LIMIT));
  const bad = new AiError('bad_key', 'no');
  calls.own.mockRejectedValueOnce(bad);
  calls.rejected.mockReturnValueOnce(true);
  expect(await recap()).toMatchObject({ ai: false });
  expect(calls.rejected).toHaveBeenCalledWith(bad);
  expect(calls.limit).not.toHaveBeenCalled();
});

it('keeps nothing written for an account that was left meanwhile', async () => {
  calls.server.mockImplementation(async () => { state.user = { id: 'bob' }; return { recap: written }; });
  expect(await recap()).toMatchObject({ at: 1 });
});
