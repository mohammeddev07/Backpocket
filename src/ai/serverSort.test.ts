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
const { setOutcome } = await import('./sortResult');
const { initServerSort, limitMessage, requestSort, showLimit } = await import('./serverSort');
const { inboxSortHeaderButton, initSortOnSave, needsSort, suggestionChips } = await import('./sortOnSave');
const { view } = await import('../ui/view');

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
/** Lets everything under way finish, however busy the machine is: storage answers in order. */
async function flush(ms = 5): Promise<void> {
  await wait(ms);
  for (let i = 0; i < 5; i++) { await store.db.outboxAll(); await wait(); }
}
/** What a pull applies after the server sorted a link. */
const sorted = (l: Link, folderId: string, p: object = {}): Link => ({
  ...store.link(l.id)!, folderId, updatedAt: store.link(l.id)!.updatedAt + 1,
  aiMeta: { source: 'server', model: 'm', at: Date.now(), output: { folder_id: folderId }, outcome: 'moved', suggestion: null, ...p },
});
const gemini = (p: object = {}) => ({ model: 'gemini', result: { folder_id: null, new_folder_path: null, title: 'T', tags: ['t'], confidence: 0.9, reason: 'r', ...p } });
async function save(l: Link, explicitFolder = false) {
  state.saved!({ link: l, explicitFolder });
  await flush(20);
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
    await flush(20);
    expect(messages()).toEqual(['Moved to Job']);
  });

  it('stays away for old results and for ones the person dealt with', async () => {
    const job = createFolder('Job', '#fff', null);
    store.applyRemote('links', [
      sorted(link(), job.id, { at: Date.now() - 121_000 }), sorted(link(), job.id, { outcome: 'undone' }),
      sorted(link(), INBOX, { outcome: 'suggested' }), sorted(link(), job.id, { source: 'byok' }),
    ]);
    await flush(20);
    expect(messages()).toEqual([]);
  });

  it('is one message for several moves', async () => {
    const job = createFolder('Job', '#fff', null);
    const fun = createFolder('Fun', '#fff', null);
    const [a, b] = [link(), link()];
    store.applyRemote('links', [sorted(a, job.id), sorted(b, fun.id)]);
    await flush(20);
    expect(messages()).toEqual(['Moved 2 saves to their folders']);
    tap('Undo');
    for (const l of [a, b]) expect(store.link(l.id)).toMatchObject({ folderId: INBOX, aiMeta: { outcome: 'undone' } });
  });

  it('Undo returns the link to the Inbox and marks it in the same write', async () => {
    const job = createFolder('Job', '#fff', null);
    const l = link();
    store.applyRemote('links', [sorted(l, job.id)]);
    await flush(20);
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
    answer({ done: [], waiting: 1, limit: LIMIT });
    await requestSort([l.id]);
    expect(store.link(l.id)!.aiMeta?.outcome).toBe('suggested'); // shown, but not stored
    state.ready = false;
    await save(link({ url: 'https://work.example/2' }));
    expect(messages()).toEqual([]);
  });
});

it('Sort Inbox includes a save whose suggested folder is gone', () => {
  const job = createFolder('Job', '#fff', null);
  const suggested = sorted(link(), INBOX, { outcome: 'suggested', suggestion: { folderId: job.id, newFolderPath: null } });
  expect(needsSort(suggested)).toBe(false);
  store.patch('folders', job.id, { deletedAt: Date.now() });
  expect(needsSort(suggested)).toBe(true);
  expect(needsSort(sorted(link(), INBOX, { outcome: 'undone' }))).toBe(false);
  expect(needsSort(link())).toBe(true);
});

describe('the Sort Inbox button', () => {
  /** What the list header does on every change: build it again. */
  const header = () => {
    const el = document.createElement('div');
    inboxSortHeaderButton(el);
    return el.querySelector('button');
  };
  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    Object.assign(view, { mode: 'folder', folderId: INBOX });
  });

  it('becomes the progress bar, survives a redraw and turns blue once sorted', async () => {
    const l = link();
    const btn = header()!;
    expect(btn.textContent).toBe('Sort Inbox (1)');
    let finish = () => {};
    fetchMock.mockImplementation(() => new Promise((r) => {
      finish = () => r(new Response(JSON.stringify({ done: [l.id], waiting: 0, limit: null })));
    }));
    btn.click();
    await flush();
    expect(btn.classList.contains('is-progress')).toBe(true);
    expect(btn.classList.contains('is-progress-done')).toBe(false);
    expect(header()).toBe(btn);
    finish();
    await vi.waitFor(() => expect(btn.classList.contains('is-progress-done')).toBe(true));
    await vi.waitFor(() => expect(btn.classList.contains('is-progress')).toBe(false), 2000);
    expect(header()).not.toBe(btn);
  });

  it('never turns blue when nothing was sorted', async () => {
    link();
    const btn = header()!;
    const add = vi.spyOn(btn.classList, 'add');
    answer({}, 503);
    btn.click();
    await vi.waitFor(() => expect(messages()).toEqual(['Couldn\'t sort right now. Try again in a moment.']), 6000);
    expect(add).not.toHaveBeenCalledWith('is-progress-done');
    expect(header()!.textContent).toBe('Sort Inbox (1)');
  }, 8000);
});

it('the Inbox card offers each folder with one tap, and leaves out deleted ones', async () => {
  const [job, gone, fun] = ['Job', 'Gone', 'Fun'].map((n) => createFolder(n, '#fff', null).id);
  const has = (folderId: string) => ({ folderId, newFolderPath: null });
  const l = link();
  const offer = (more: object[]) => {
    store.applyRemote('links', [sorted(l, INBOX, { outcome: 'suggested', suggestion: { ...has(job), reason: 'Fits', confidence: 1, more } })]);
    const card = document.createElement('div');
    suggestionChips(store.link(l.id)!, card);
    return card;
  };
  store.patch('folders', gone, { deletedAt: Date.now() });
  expect(offer([]).textContent).toContain('Fits');
  const card = offer([has(gone), has(fun), { folderId: null, newFolderPath: 'Food › Cakes' }]);
  const buttons = [...card.querySelectorAll('button')];
  expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual(['Move to Job', 'Move to Fun', 'Move to Food › Cakes (new)', 'Dismiss suggestions']);
  expect(card.textContent).not.toContain('Fits');
  buttons[1].click();
  await flush();
  expect(store.link(l.id)).toMatchObject({ folderId: fun, aiMeta: { outcome: 'accepted' } });
  expect(messages()).toEqual(['Moved to Fun']);
  tap('Undo');
  expect(store.link(l.id)).toMatchObject({ folderId: INBOX, aiMeta: { outcome: 'suggested' } });
  buttons[2].click();
  await flush();
  expect(store.folder(store.link(l.id)!.folderId)!.name).toBe('Cakes');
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
    expect(store.link(l.id)).toMatchObject({ folderId: INBOX, title: 'T', aiMeta: { source: 'byok', outcome: 'suggested' } });
    expect(messages()).toEqual([]);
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

  it('says nothing when this session has nothing waiting', async () => {
    await save(link({ folderId: createFolder('Job', '#fff', null).id, title: 'Mine' }), true);
    expect(messages()).toEqual([]);
  });
});

describe('a tap on a link the server is sorting already', () => {
  /** A save whose own request is open, tapped meanwhile. The next sync brings its result. */
  async function tapDuring(): Promise<{ l: Link; job: string; finish: () => void; result: ReturnType<typeof requestSort> }> {
    const job = createFolder('Job', '#fff', null).id;
    const l = link();
    let finish!: () => void;
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => {
        syncNow.mockImplementationOnce(async () => { store.applyRemote('links', [sorted(l, job)]); });
        resolve(new Response(JSON.stringify({ done: [l.id], waiting: 0, limit: null })));
      };
    }));
    state.saved!({ link: l, explicitFolder: false });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    return { l, job, finish, result: requestSort([l.id]) };
  }

  it('takes that result', async () => {
    const { l, job, finish, result } = await tapDuring();
    finish();
    await expect(result).resolves.toEqual({ done: [l.id], waiting: 0, limit: null });
    expect(sent()).toEqual([{ action: 'sort' }]);
    // Tapped again, it is sorted again.
    answer({ done: [l.id], waiting: 0, limit: null });
    await requestSort([l.id]);
    expect(sent()).toEqual([{ action: 'sort' }, { action: 'sort', ids: [l.id] }]);
    expect(store.link(l.id)!.folderId).toBe(job);
  });

  it('keeps an Undo of that result', async () => {
    const { l, finish, result } = await tapDuring();
    // Undone while the tap's own run is still syncing.
    const first = syncNow.getMockImplementation()!;
    let syncs = 0;
    syncNow.mockImplementation(async () => {
      await first();
      if (++syncs === 1) { await vi.waitFor(() => expect(messages()).toEqual(['Moved to Job'])); tap('Undo'); }
    });
    finish();
    await expect(result).resolves.toMatchObject({ done: [l.id] });
    expect(sent()).toEqual([{ action: 'sort' }]);
    expect(store.link(l.id)).toMatchObject({ folderId: INBOX, aiMeta: { outcome: 'undone' } });
  });

  it('still asks for a save made at the same time', async () => {
    const { l, finish, result } = await tapDuring();
    const other = link();
    await save(other);
    finish();
    await expect(result).resolves.toMatchObject({ done: [l.id] });
    await vi.waitFor(() => expect(sent()).toEqual([{ action: 'sort' }, { action: 'sort' }]));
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

it('a storage error while checking a write says nothing and doesn\'t stop the sort', async () => {
  const job = createFolder('Job', '#fff', null);
  await addAutoRule('domain', 'work.example', job.id);
  const l = link({ url: 'https://work.example/3' });
  const broken = vi.spyOn(store.db, 'getMeta').mockRejectedValue(new Error('storage'));
  await save(l);
  broken.mockRestore();
  expect(messages()).toEqual([]);
  expect(sent()).toEqual([{ action: 'sort' }]);
});

describe('sorting with the own key after a limit', () => {
  /** What Gemini was asked to sort, in order. It answers one link at a time, when told to. */
  let order: string[];
  let replies: Array<{ resolve: (p?: object) => void; reject: (e: unknown) => void }>;
  const name = (l: Link) => l.url;
  const reply = async (p?: object) => { replies.shift()!.resolve(p); await flush(); };
  const meta = (l: Link) => store.link(l.id)!.aiMeta;
  /** Saves a, b and c, with Gemini busy on c: the newest goes first. */
  async function backlog(): Promise<Link[]> {
    const links = [link(), link(), link()];
    for (const l of links) state.saved!({ link: l, explicitFolder: false });
    await vi.waitFor(() => expect(order).toHaveLength(1));
    await flush(5);
    expect(order).toEqual([name(links[2])]);
    return links;
  }

  beforeEach(() => {
    state.own = true;
    order = [];
    replies = [];
    byokCall.mockImplementation((_action, { input }) => new Promise((resolve, reject) => {
      order.push(input.url);
      replies.push({ resolve: (p) => resolve(gemini(p)), reject });
    }));
    // As the real server: the jobs wait for the reset now, so a second look finds nothing due.
    let asked = false;
    fetchMock.mockImplementation(async (_url, init) => {
      const limit = JSON.parse(init.body).ids || !asked ? { ...LIMIT, resetAt: new Date(Date.now() + 60_000).toISOString() } : null;
      asked = true;
      return new Response(JSON.stringify({ done: [], waiting: limit ? 1 : 0, limit }));
    });
  });

  it('a link tapped meanwhile is next and answered at once, and the rest goes on', async () => {
    const [a, b, c] = await backlog();
    const tapped = link();
    let result: unknown;
    void requestSort([tapped.id]).then((r) => { result = r; });
    await reply();
    expect(order).toEqual([c, tapped].map(name));
    expect(result).toBeUndefined();
    await reply();
    expect(result).toEqual({ done: [tapped.id], waiting: 0, limit: null });
    await reply();
    await reply();
    expect(order).toEqual([c, tapped, b, a].map(name));
    for (const l of [a, b, c, tapped]) expect(meta(l)).toMatchObject({ source: 'byok' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(messages()).toEqual([]);
  });

  it('a tap on the link being sorted waits for that result, and dismissing it stays', async () => {
    const job = createFolder('Job', '#fff', null);
    const [a, b, c] = await backlog();
    const tap1 = requestSort([c.id]);
    await reply({ folder_id: job.id });
    await expect(tap1).resolves.toMatchObject({ done: [c.id], limit: null });
    expect(meta(c)).toMatchObject({ outcome: 'suggested', suggestion: { folderId: job.id } });
    setOutcome(c.id, 'rejected');
    await reply();
    await reply();
    expect(order).toEqual([c, b, a].map(name));
    expect(store.link(c.id)).toMatchObject({ folderId: INBOX, aiMeta: { outcome: 'rejected' } });
  });

  it('a waiting link that is tapped moves to the front and is sorted once', async () => {
    const [a, b, c] = await backlog();
    const both = Promise.all([requestSort([a.id]), requestSort([a.id])]);
    for (let i = 0; i < 3; i++) await reply();
    expect((await both).map((r) => r!.done)).toEqual([[a.id], [a.id]]);
    expect(order).toEqual([c, a, b].map(name));
  });

  it('a waiting link that got a result or an Undo elsewhere is left alone', async () => {
    const [a, b, c] = await backlog();
    store.applyRemote('links', [sorted(b, INBOX, { outcome: 'undone' })]);
    await reply();
    await reply();
    expect(order).toEqual([c, a].map(name));
    expect(meta(b)).toMatchObject({ outcome: 'undone' });
  });

  it('a result that is overtaken by an Undo is dropped, and a tap after that Undo sorts again', async () => {
    const [, , c] = await backlog();
    store.applyRemote('links', [sorted(c, INBOX, { outcome: 'undone' })]);
    const again = requestSort([c.id]);
    await reply({ title: 'too late' });
    expect(order).toEqual([c, c].map(name));
    expect(meta(c)).toMatchObject({ outcome: 'undone' });
    await reply();
    await expect(again).resolves.toMatchObject({ done: [c.id] });
    expect(meta(c)).toMatchObject({ source: 'byok' });
    await reply();
    await reply();
  });

  it('a deliberate re-sort of a sorted link still works', async () => {
    const [a, b, c] = await backlog();
    await reply();
    const again = requestSort([c.id]);
    for (let i = 0; i < 3; i++) await reply();
    await expect(again).resolves.toMatchObject({ done: [c.id] });
    expect(order).toEqual([c, b, c, a].map(name));
  });

  it('a save made meanwhile joins the end without another request', async () => {
    const [a, b, c] = await backlog();
    const late = link();
    await save(late);
    for (let i = 0; i < 4; i++) await reply();
    expect(order).toEqual([c, b, a, late].map(name));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a tap made while the server is still being asked doesn\'t wait for the backlog either', async () => {
    const real = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementationOnce(async (...args) => { await wait(20); return real(...args); });
    const [a, b] = [link(), link()];
    for (const l of [a, b]) state.saved!({ link: l, explicitFolder: false });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const tapped = link();
    const result = requestSort([tapped.id]);
    await vi.waitFor(() => expect(order).toHaveLength(1));
    await reply();
    await reply();
    await expect(result).resolves.toMatchObject({ done: [tapped.id] });
    await reply();
    expect(order).toEqual([b, tapped, a].map(name));
  });

  it('once the limit has reset, a tap goes to the server, after the link being sorted', async () => {
    const [, , c] = await backlog();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000);
    const tapped = link();
    fetchMock.mockImplementation(async (_url, init) => new Response(JSON.stringify({ done: JSON.parse(init.body).ids, waiting: 0, limit: null })));
    const result = requestSort([c.id, tapped.id]);
    await flush(5);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await reply();
    await expect(result).resolves.toEqual({ done: [c.id, tapped.id], waiting: 0, limit: null });
    clock.mockRestore();
    expect(sent().at(-1)).toEqual({ action: 'sort', ids: [tapped.id] });
    expect(order).toEqual([name(c)]);
  });

  it('stops once the limit has reset, and a waiting tap asks the server', async () => {
    const [, , c] = await backlog();
    const tapped = link();
    const result = requestSort([tapped.id]);
    await flush(5);
    fetchMock.mockImplementation(async (_url, init) => new Response(JSON.stringify({ done: JSON.parse(init.body).ids, waiting: 0, limit: null })));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000);
    await reply();
    await expect(result).resolves.toEqual({ done: [tapped.id], waiting: 0, limit: null });
    clock.mockRestore();
    expect(order).toEqual([name(c)]);
    expect(meta(c)).toMatchObject({ source: 'byok' });
  });

  it('goes by the list alone when the device\'s clock was past the reset from the start', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86_400_000);
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ done: [], waiting: 1, limit: { ...LIMIT, resetAt: new Date(Date.now() - 60_000).toISOString() } })));
    const [a, b, c] = await backlog();
    const [d, e] = [link(), link()];
    const taps = Promise.all([requestSort([d.id]), wait(2).then(() => requestSort([e.id]))]);
    for (let i = 0; i < 5; i++) await reply();
    expect((await taps).map((r) => r!.done)).toEqual([[d.id], [e.id]]);
    clock.mockRestore();
    expect(order).toEqual([c, d, e, b, a].map(name));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('when the key fails, no tap ends silently, also when the server can\'t be asked again', async () => {
    const [x, y] = [link(), link()];
    const first = requestSort([x.id]);
    await vi.waitFor(() => expect(order).toHaveLength(1));
    const second = requestSort([y.id]);
    await flush(5);
    state.current = false; // offline
    replies.shift()!.reject(new AiError('offline', 'You\'re offline.'));
    // null: the button says that it couldn't sort.
    await expect(Promise.all([first, second])).resolves.toEqual([null, null]);
  });

  it('when the key fails, a waiting tap asks the server and gets its message', async () => {
    await backlog();
    const tapped = link();
    const result = requestSort([tapped.id]);
    await flush(5);
    state.own = false;
    replies.shift()!.reject(new AiError('failed', 'down'));
    expect((await result)!.limit).toMatchObject({ scope: 'you' });
    expect(sent().at(-1)).toEqual({ action: 'sort', ids: [tapped.id] });
    expect(messages()).toEqual([expect.stringMatching(/limit\. It resets at/)]);
  });

  it('stops when AI is switched off or the account changes', async () => {
    for (const change of [() => { state.ready = false; }, () => { state.user = { id: 'bob' }; }]) {
      order = [];
      Object.assign(state, { ready: true, user: { id: 'ann' } });
      const [a, b] = [link(), link()];
      const result = requestSort([a.id, b.id]);
      await vi.waitFor(() => expect(order).toHaveLength(1));
      change();
      await reply();
      await expect(result).resolves.toBeNull();
      expect(order).toHaveLength(1);
      expect(meta(a)).toBeNull();
    }
    expect(messages()).toEqual([]);
  });

  it('sorts at most 20 saves, without a message', async () => {
    const job = createFolder('Job', '#fff', null);
    byokCall.mockImplementation(async (_a, { input }) => { order.push(input.url); return gemini({ folder_id: job.id }); });
    for (const l of Array.from({ length: 22 }, () => link())) state.saved!({ link: l, explicitFolder: false });
    await vi.waitFor(() => expect(order).toHaveLength(20));
    await flush(30);
    expect(order).toHaveLength(20);
    expect(messages()).toEqual([]);
  });

  it('waits when the key is used too fast, then reads the link again', async () => {
    const l = link();
    byokCall.mockReset().mockImplementationOnce(async () => {
      store.patch('links', l.id, { note: 'typed meanwhile' });
      throw new AiError('rate_limited', 'Slow down.', 0.01);
    }).mockResolvedValueOnce(gemini());
    await expect(requestSort([l.id])).resolves.toMatchObject({ done: [l.id] });
    expect(byokCall.mock.calls[1][1].input.note).toBe('typed meanwhile');
  });
});
