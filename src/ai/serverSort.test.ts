import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Link } from '../data/types';

const state = vi.hoisted(() => ({
  ready: true, own: false, user: { id: 'ann' } as { id: string } | null, current: true, down: false,
  saved: null as null | ((e: { link: unknown; explicitFolder: boolean }) => void),
}));
const syncNow = vi.hoisted(() => vi.fn(async () => {}));
const byokCall = vi.hoisted(() => vi.fn());
const invalid = vi.hoisted(() => vi.fn());
const duplicates = vi.hoisted(() => vi.fn(async () => {}));

vi.mock('../config', () => ({ SUPABASE_ANON_KEY: 'anon', APP_CONFIG: {} }));
vi.mock('../cloud/auth', () => ({ currentUser: () => state.user, accessToken: async () => 'token' }));
vi.mock('../cloud/supabase', () => ({ functionUrl: () => 'https://example.test/ai' }));
vi.mock('../data/sync', () => ({ syncNow, syncState: () => ({}), serverCurrent: () => state.current }));
vi.mock('../ui/folderPicker', () => ({ pickFolder: async () => undefined }));
vi.mock('../ui/list', () => ({ addCardDecorator: () => {}, addHeaderExtra: () => {} }));
vi.mock('../ui/saveBox', () => ({ onLinkSaved: (fn: typeof state.saved) => { state.saved = fn; } }));
vi.mock('./access', () => ({
  aiReady: () => state.ready, ownKeyReady: () => state.own, ownKeyAllowed: () => state.own, aiSettled: async () => {},
  byokErrorReason: () => null, markByokInvalid: invalid, refreshAiAccess: async () => {},
}));
vi.mock('./byok', () => ({ byokCall, AI_LIMIT_SHOWN_PREFIX: 'backpocket_ai_limit_shown:' }));
const fixKey = vi.hoisted(() => vi.fn());
vi.mock('../ui/aiUi', () => ({ openByokModal: fixKey }));
vi.mock('./related', () => ({ checkNewForDuplicates: duplicates }));

document.body.innerHTML = '<div id="toast"></div>';
const { store } = await import('../data/store');
const { openLocalDb } = await import('../data/localStore');
const { freshInboxSnapshot } = await import('../data/migrate');
const { createFolder, createLink } = await import('../actions');
const { addAutoRule, loadAutoRules } = await import('../data/rules');
const { hideToast } = await import('../ui/toast');
const { AiError } = await import('./client');
const { initServerSort, limitMessage, requestSort, showLimit, sortWithOwnKey } = await import('./serverSort');
const { initSortOnSave } = await import('./sortOnSave');

const INBOX = 'inbox-id';
const RESET = '2026-12-26T00:00:00Z';
const LIMIT = { scope: 'you', resetAt: RESET };
const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);
const answer = (body: object, status = 200) => fetchMock.mockImplementation(async () => new Response(JSON.stringify(body), { status }));
const sent = () => fetchMock.mock.calls.map((c) => JSON.parse(c[1].body));
const messages = () => [...document.querySelectorAll('#toast .toast-card:not(.is-leaving) .toast-msg')].map((e) => e.textContent);
const tap = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('#toast .toast-card:not(.is-leaving) .toast-undo')].find((b) => b.textContent === label)!.click();
const link = (p: Partial<Parameters<typeof createLink>[0]> = {}) => createLink({ url: 'https://x.example/' + Math.random(), folderId: INBOX, ...p });
const wait = (ms = 0) => new Promise((r) => setTimeout(r, ms));
/** What a pull applies after the server sorted a link. */
const sorted = (l: Link, folderId: string, p: object = {}): Link => ({
  ...store.link(l.id)!, folderId, updatedAt: store.link(l.id)!.updatedAt + 1,
  aiMeta: { source: 'server', model: 'm', at: Date.now(), output: { folder_id: folderId }, outcome: 'moved', suggestion: null, ...p },
});
const gemini = (p: object = {}) => ({ model: 'gemini', result: { folder_id: null, new_folder_path: null, title: 'T', tags: ['t'], confidence: 0.9, reason: 'r', ...p } });
async function save(l: Link, explicitFolder = false) {
  state.saved!({ link: l, explicitFolder });
  await wait(20);
}

initServerSort();
initSortOnSave();
let dbn = 0;
beforeEach(async () => {
  hideToast();
  localStorage.clear();
  vi.clearAllMocks();
  byokCall.mockReset();
  syncNow.mockReset().mockImplementation(async () => {});
  Object.assign(state, { ready: true, own: false, user: { id: 'ann' }, current: true });
  answer({ done: [], waiting: 0, limit: null });
  await store.init(await openLocalDb('server-sort-' + ++dbn));
  await store.replaceAll(freshInboxSnapshot(1, INBOX));
  await loadAutoRules();
});
afterEach(() => { vi.useRealTimers(); });

describe('requestSort', () => {
  it('asks only after the link has synced, then pulls', async () => {
    const order: string[] = [];
    syncNow.mockImplementation(async () => { order.push('sync'); });
    fetchMock.mockImplementation(async () => { order.push('sort'); return new Response(JSON.stringify({ done: ['x'], waiting: 0, limit: null })); });
    await requestSort();
    expect(order).toEqual(['sync', 'sort', 'sync']);
    expect(duplicates).toHaveBeenCalledWith(['x']);
  });

  it('doesn\'t ask for links the server doesn\'t have', async () => {
    await store.setOwner('ann'); // an account's edits are queued
    const l = link();
    await expect(requestSort([l.id])).resolves.toBeNull();
    state.current = false;
    await expect(requestSort()).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('runs one call at a time and merges the ones that wait', async () => {
    let open = 0;
    let most = 0;
    fetchMock.mockImplementation(async () => {
      most = Math.max(most, ++open);
      await wait(10);
      open--;
      return new Response(JSON.stringify({ done: [], waiting: 0, limit: null }));
    });
    const [a, b] = [link(), link()];
    const first = requestSort();
    await wait(2);
    await Promise.all([first, requestSort([a.id]), requestSort([b.id]), requestSort()]);
    expect(most).toBe(1);
    expect(sent()).toEqual([{ action: 'sort' }, { action: 'sort', ids: [a.id, b.id] }]);
  });

  it('sends nothing without permission, or once the account changed', async () => {
    state.ready = false; // a guest, no agreement, or AI off
    await expect(requestSort()).resolves.toBeNull();
    expect(syncNow).not.toHaveBeenCalled();
    state.ready = true;
    syncNow.mockImplementation(async () => { state.user = { id: 'bob' }; });
    await expect(requestSort()).resolves.toBeNull();
    state.user = null;
    await expect(requestSort()).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(byokCall).not.toHaveBeenCalled();
  });
});

describe('on save', () => {
  it('asks the server and never waits for it', async () => {
    await save(link());
    expect(sent()).toEqual([{ action: 'sort' }]);
  });

  it('own rules file it first, for a guest too', async () => {
    const job = createFolder('Job', '#fff', null);
    await addAutoRule('domain', 'work.example', job.id);
    state.ready = false;
    const l = link({ url: 'https://work.example/1' });
    await save(l);
    expect(store.link(l.id)).toMatchObject({ folderId: job.id, aiMeta: { source: 'rule' } });
    expect(messages()[0]).toMatch(/^Filed to Job/);
    expect(fetchMock).not.toHaveBeenCalled();
    tap('Undo');
    expect(store.link(l.id)).toMatchObject({ folderId: INBOX, aiMeta: { outcome: 'undone' } });
  });

  it('checks a save that needed no sorting for duplicates too', async () => {
    const l = link({ title: 'Mine', folderId: createFolder('Fun', '#fff', null).id });
    await save(l);
    expect(duplicates).toHaveBeenLastCalledWith(expect.arrayContaining([l.id]));
  });

  it('leaves a guest\'s save alone', async () => {
    state.ready = false;
    await save(link());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(messages()).toEqual([]);
  });
});

describe('the "Moved to" message', () => {
  it('appears once for each new result', async () => {
    const job = createFolder('Job', '#fff', null);
    const l = link();
    const row = sorted(l, job.id);
    store.applyRemote('links', [row]);
    store.applyRemote('links', [{ ...row, openedAt: 5, updatedAt: row.updatedAt + 1 }]);
    await wait(20);
    expect(messages()).toEqual(['Moved to Job']);
  });

  it('stays away for old results and for ones the person dealt with', async () => {
    const job = createFolder('Job', '#fff', null);
    store.applyRemote('links', [
      sorted(link(), job.id, { at: Date.now() - 121_000 }), sorted(link(), job.id, { outcome: 'undone' }),
      sorted(link(), INBOX, { outcome: 'suggested' }), sorted(link(), job.id, { source: 'byok' }),
    ]);
    await wait(20);
    expect(messages()).toEqual([]);
  });

  it('is one message for several moves', async () => {
    const job = createFolder('Job', '#fff', null);
    const fun = createFolder('Fun', '#fff', null);
    const [a, b] = [link(), link()];
    store.applyRemote('links', [sorted(a, job.id), sorted(b, fun.id)]);
    await wait(20);
    expect(messages()).toEqual(['Moved 2 saves to their folders']);
    tap('Undo');
    for (const l of [a, b]) expect(store.link(l.id)).toMatchObject({ folderId: INBOX, aiMeta: { outcome: 'undone' } });
  });

  it('Undo returns the link to the Inbox and marks it in the same write', async () => {
    const job = createFolder('Job', '#fff', null);
    const l = link();
    store.applyRemote('links', [sorted(l, job.id)]);
    await wait(20);
    const writes: Array<Link | undefined> = [];
    const stop = store.subscribe(() => writes.push(store.link(l.id)));
    tap('Undo');
    stop();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ folderId: INBOX, aiMeta: { outcome: 'undone' } });
  });
});

describe('when another tab switched the account, so the write is refused', () => {
  beforeEach(async () => { await store.db.setMeta('linkedUserId', 'someone-else'); });

  it('says nothing for a result from the server, the own key or a local rule', async () => {
    const job = createFolder('Job', '#fff', null);
    await addAutoRule('domain', 'work.example', job.id);
    store.applyRemote('links', [sorted(link(), job.id)]);
    state.own = true;
    byokCall.mockResolvedValue(gemini({ folder_id: job.id }));
    const l = link();
    await sortWithOwnKey([l]);
    expect(store.link(l.id)!.folderId).toBe(job.id); // shown, but not stored
    state.ready = false;
    await save(link({ url: 'https://work.example/2' }));
    expect(messages()).toEqual([]);
  });
});

describe('the limit message', () => {
  const at = new Date(2026, 11, 25, 18, 0).toISOString();
  it('has the three texts, in local time', () => {
    expect(limitMessage({ scope: 'you', resetAt: at, saving: true }))
      .toBe('You\'ve reached today\'s AI limit. New saves will be sorted after it resets at 6:00 PM.');
    expect(limitMessage({ scope: 'you', resetAt: at, saving: false })).toBe('You\'ve reached today\'s AI limit. It resets at 6:00 PM.');
    expect(limitMessage({ scope: 'service', resetAt: at, saving: false })).toBe('Backpocket\'s AI is busy today. It resets at 6:00 PM.');
  });

  it('is an alert that leaves after 5 seconds', () => {
    vi.useFakeTimers();
    showLimit({ scope: 'you', resetAt: at, saving: false });
    expect(document.getElementById('toast')!.getAttribute('role')).toBe('alert');
    vi.advanceTimersByTime(4900);
    expect(messages()).toHaveLength(1);
    vi.advanceTimersByTime(400);
    expect(messages()).toHaveLength(0);
  });

  it('shows once per UTC day for saves and every time for a tap', () => {
    const show = (saving: boolean, resetAt = RESET) => { hideToast(); showLimit({ scope: 'you', resetAt, saving }); return messages().length; };
    expect([show(true), show(true), show(false), show(false)]).toEqual([1, 0, 1, 1]);
    expect(show(true, '2026-12-27T00:00:00Z')).toBe(1);
  });
});

describe('at the limit', () => {
  beforeEach(() => answer({ done: [], waiting: 1, limit: LIMIT }));

  it('shows the message once for saves, and asks only once each time', async () => {
    await save(link());
    expect(messages()).toHaveLength(1);
    expect(messages()[0]).toMatch(/^You've reached today's AI limit\. New saves will be sorted after/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    hideToast();
    await save(link());
    expect(messages()).toEqual([]);
    expect(byokCall).not.toHaveBeenCalled();
  });

  it('says so on every tap', async () => {
    const l = link();
    for (let i = 0; i < 2; i++) {
      hideToast();
      expect((await requestSort([l.id]))?.limit).toEqual(LIMIT);
      expect(messages()[0]).toMatch(/limit\. It resets at/);
    }
  });

  it('sorts with a working own key instead, after asking the server, and shows no limit message', async () => {
    state.own = true;
    const job = createFolder('Job', '#fff', null);
    byokCall.mockImplementation(async () => { expect(fetchMock).toHaveBeenCalled(); return gemini({ folder_id: job.id }); });
    const l = link();
    await save(l);
    expect(store.link(l.id)).toMatchObject({ folderId: job.id, title: 'T', aiMeta: { source: 'byok', outcome: 'moved' } });
    expect(messages()).toEqual(['Moved to Job']);
    const tapped = link();
    byokCall.mockResolvedValue(gemini({ folder_id: job.id, confidence: 0.5 }));
    await expect(requestSort([tapped.id])).resolves.toEqual({ done: [tapped.id], waiting: 1, limit: null });
    expect(store.link(tapped.id)!.aiMeta).toMatchObject({ source: 'byok', outcome: 'suggested' });
    expect(byokCall).toHaveBeenCalledTimes(2);
  });

  it('shows the message when Gemini fails too', async () => {
    state.own = true;
    byokCall.mockRejectedValue(new AiError('failed', 'down'));
    await requestSort([link().id, link().id]);
    expect(messages()).toEqual([expect.stringMatching(/limit\. It resets at/)]);
    expect(byokCall).toHaveBeenCalledTimes(1);
  });

  it('says that the own key was rejected, and helps to fix it', async () => {
    state.own = true;
    byokCall.mockRejectedValue(new AiError('bad_key', 'Key revoked'));
    await requestSort([link().id, link().id]);
    expect(messages()).toEqual(['Your Gemini key was rejected.']);
    expect(byokCall).toHaveBeenCalledTimes(1);
    expect(invalid).toHaveBeenCalledWith('Key revoked');
    tap('Fix key');
    expect(fixKey).toHaveBeenCalledTimes(1);
  });

  it('counts as no limit for a tap when the server sorted all of it', async () => {
    const l = link();
    answer({ done: [l.id], waiting: 3, limit: LIMIT });
    expect(await requestSort([l.id])).toMatchObject({ done: [l.id], limit: null });
    expect(messages()).toEqual([]);
  });

  it('a tapped link goes before the rest of a backlog, which then continues', async () => {
    state.own = true;
    const [a, b, c] = [link(), link(), link()];
    const order: string[] = [];
    let resolved = -1;
    byokCall.mockImplementation(async (_a, { input }) => { order.push(input.url); await wait(15); return gemini(); });
    for (const l of [a, b, c]) state.saved!({ link: l, explicitFolder: false });
    while (!order.length) await wait(2);
    const tapped = link();
    const result = await requestSort([tapped.id]);
    resolved = order.length;
    expect(result).toMatchObject({ done: [tapped.id], limit: null });
    expect([order[1], resolved]).toEqual([tapped.url, 2]);
    await vi.waitFor(() => { for (const l of [a, b, c]) expect(store.link(l.id)!.aiMeta?.source).toBe('byok'); });
    expect(order).toHaveLength(4);
    expect(messages()).toEqual([]);
  });

  it('says nothing when this session has nothing waiting', async () => {
    await save(link({ folderId: createFolder('Job', '#fff', null).id, title: 'Mine' }), true);
    expect(messages()).toEqual([]);
  });
});

it('a server that is down or not set up is not a limit', async () => {
  state.own = true;
  for (const [status, code] of [[403, 'shared_disabled'], [503, 'not_configured'], [401, 'unauthorized']] as const) {
    answer({ code }, status);
    await expect(requestSort([link().id])).resolves.toBeNull();
  }
  expect(byokCall).not.toHaveBeenCalled();
  expect(messages()).toEqual([]);
});

it('after a timeout the links still wait: nothing is sent again, and a sync soon after brings the results', async () => {
  answer({ code: 'timeout' }, 504);
  const l = link();
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  await expect(requestSort([l.id])).resolves.toEqual({ done: [], waiting: 1, limit: null });
  expect(syncNow).toHaveBeenCalledTimes(1); // the one before asking
  await vi.advanceTimersByTimeAsync(10_000);
  expect(syncNow).toHaveBeenCalledTimes(2);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(messages()).toEqual([]);
});

it('an unexpected error counts as not asked, so no button stays on Sorting', async () => {
  const id = link().id;
  const broken = vi.spyOn(store.db, 'outboxAll').mockRejectedValue(new Error('storage'));
  await expect(requestSort([id])).resolves.toBeNull();
  broken.mockRestore();
});

describe('sortWithOwnKey', () => {
  beforeEach(() => { state.own = true; });

  it('goes one at a time, at most 20, with one message for all moves', async () => {
    const job = createFolder('Job', '#fff', null);
    let open = 0;
    byokCall.mockImplementation(async () => { expect(++open).toBe(1); await wait(); open--; return gemini({ folder_id: job.id }); });
    const links = Array.from({ length: 22 }, () => link());
    await expect(sortWithOwnKey(links)).resolves.toEqual({ handled: 20 });
    expect(byokCall).toHaveBeenCalledTimes(20);
    expect(messages()).toEqual(['Moved 20 saves to Job']);
  });

  it('waits when the key is used too fast, then reads the link again', async () => {
    const l = link();
    byokCall.mockImplementationOnce(async () => {
      store.patch('links', l.id, { note: 'typed meanwhile' });
      throw new AiError('rate_limited', 'Slow down.', 0.01);
    }).mockResolvedValueOnce(gemini());
    await expect(sortWithOwnKey([l])).resolves.toEqual({ handled: 1 });
    expect(byokCall.mock.calls[1][1].input.note).toBe('typed meanwhile');
  });

  it('never moves a link that was undone, sorted or filed meanwhile', async () => {
    const job = createFolder('Job', '#fff', null);
    const l = link();
    byokCall.mockImplementation(async () => {
      store.applyRemote('links', [sorted(l, INBOX, { outcome: 'undone' })]);
      return gemini({ folder_id: job.id });
    });
    await sortWithOwnKey([l]);
    expect(store.link(l.id)).toMatchObject({ folderId: INBOX, aiMeta: { outcome: 'undone' } });
  });

  it('stops when AI is switched off or the account changes', async () => {
    const [a, b] = [link(), link()];
    byokCall.mockImplementation(async () => { state.ready = false; return gemini(); });
    await expect(sortWithOwnKey([a, b])).resolves.toEqual({ handled: 0 });
    expect(byokCall).toHaveBeenCalledTimes(1);
    expect(store.link(a.id)!.aiMeta).toBeNull();
  });
});
