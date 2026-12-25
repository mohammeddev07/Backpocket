import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const toasts: string[] = [];
vi.mock('../ui/toast', () => ({ showToast: (msg: string) => toasts.push(msg) }));
vi.mock('../ui/folderPicker', () => ({ pickFolder: async () => undefined }));

const { store } = await import('../data/store');
const { openLocalDb } = await import('../data/localStore');
const { freshInboxSnapshot } = await import('../data/migrate');
const { createFolder, createLink } = await import('../actions');
const { announceMoved, applyResult, inboxSortMessage, resortMessage, SORTING_SLOW } = await import('./sortResult');

const INBOX = 'inbox-id';
const out = (p: Record<string, unknown> = {}) => ({
  folder_id: null, new_folder_path: null, title: 'AI title', tags: ['ai'], confidence: 0.9, reason: 'fits', ...p,
});

let dbn = 0;
beforeEach(async () => {
  toasts.length = 0;
  await store.init(await openLocalDb('sort-' + ++dbn));
  await store.replaceAll(freshInboxSnapshot(1, INBOX));
});

describe('a result from the own key', () => {
  it('only suggests a folder, however sure the model is (and also a new one)', () => {
    const job = createFolder('Job', '#fff', null);
    const a = createLink({ url: 'https://x.example/2', folderId: INBOX });
    applyResult(a.id, out({ folder_id: job.id, confidence: 1 }) as never, 'm');
    expect(store.link(a.id)!.folderId).toBe(INBOX);
    expect(store.link(a.id)!.aiMeta).toMatchObject({ outcome: 'suggested', source: 'byok', suggestion: { folderId: job.id } });

    const b = createLink({ url: 'https://x.example/3', folderId: INBOX });
    applyResult(a.id, out({ folder_id: job.id, new_folder_path: 'Interviews' }) as never, 'm');
    expect(store.link(a.id)!.aiMeta!.suggestion).toMatchObject({ folderId: job.id, more: [{ folderId: null, newFolderPath: 'Interviews' }] });
    applyResult(b.id, out({ new_folder_path: 'Recipes › Breakfast', confidence: 0.95 }) as never, 'm');
    expect(store.link(b.id)!.folderId).toBe(INBOX);
    expect(store.link(b.id)!.aiMeta?.suggestion?.newFolderPath).toBe('Recipes › Breakfast');
    expect(store.liveFolders().some((f) => f.name === 'Recipes')).toBe(false); // created only on accept
  });

  it('remembers that the person undid or dismissed an earlier result', () => {
    const l = createLink({ url: 'https://x.example/11', folderId: INBOX });
    applyResult(l.id, out() as never, 'm');
    expect(store.link(l.id)!.aiMeta?.decided).toBeUndefined();
    store.patch('links', l.id, { aiMeta: { ...store.link(l.id)!.aiMeta!, outcome: 'undone' } });
    for (let i = 0; i < 2; i++) {
      applyResult(l.id, out() as never, 'm');
      expect(store.link(l.id)!.aiMeta).toMatchObject({ outcome: 'kept', decided: true });
    }
  });

  it('never moves a link the user filed themselves', () => {
    const job = createFolder('Job', '#fff', null);
    const fun = createFolder('Fun', '#fff', null);
    const l = createLink({ url: 'https://x.example/4', folderId: fun.id });
    applyResult(l.id, out({ folder_id: job.id, confidence: 0.99 }) as never, 'm');
    expect(store.link(l.id)!.folderId).toBe(fun.id);
    expect(store.link(l.id)!.aiMeta?.outcome).toBe('kept');
  });

  it('never moves a link the user already moved while AI was thinking', () => {
    const job = createFolder('Job', '#fff', null);
    const fun = createFolder('Fun', '#fff', null);
    const l = createLink({ url: 'https://x.example/5', folderId: INBOX });
    store.patch('links', l.id, { folderId: fun.id });
    applyResult(l.id, out({ folder_id: job.id, confidence: 0.99 }) as never, 'm');
    expect(store.link(l.id)!.folderId).toBe(fun.id);
  });

  it('fills an empty title/tags but never overwrites what the user typed', () => {
    const typed = createLink({ url: 'https://x.example/6', folderId: INBOX, title: 'Mine', tags: ['me'] });
    applyResult(typed.id, out() as never, 'm');
    expect(store.link(typed.id)).toMatchObject({ title: 'Mine', titleSource: 'user', tags: ['me'] });

    const empty = createLink({ url: 'https://x.example/7', folderId: INBOX });
    applyResult(empty.id, out() as never, 'm');
    expect(store.link(empty.id)).toMatchObject({ title: 'AI title', titleSource: 'ai', tags: ['ai'] });
  });

  it('ignores a suggestion that points at the Inbox itself', () => {
    const l = createLink({ url: 'https://x.example/8', folderId: INBOX });
    applyResult(l.id, out({ folder_id: INBOX, confidence: 0.99 }) as never, 'm');
    expect(store.link(l.id)!.folderId).toBe(INBOX);
    expect(store.link(l.id)!.aiMeta?.outcome).toBe('kept');
  });
});

it('says after a re-sort only what happened', () => {
  const filed = createFolder('Job', '#fff', null);
  const before = createLink({ url: 'https://x.example/9', folderId: INBOX });
  const after = (p: object, outcome = 'kept') => ({ ...before, ...p, aiMeta: { source: 'server' as const, model: 'm', at: 1, output: {}, outcome } });
  expect(resortMessage(before, before)).toMatch(/longer than usual/);
  expect(resortMessage(before, after({ folderId: filed.id }, 'moved'))).toBeNull(); // has its own message
  const suggesting = (suggestion: object) => ({ ...before, aiMeta: { ...after({}, 'suggested').aiMeta, suggestion } }) as typeof before;
  expect(resortMessage(before, suggesting({ folderId: filed.id, newFolderPath: null }))).toBe('AI suggests Job. You can accept it in your Inbox.');
  const more = [{ folderId: 'gone', newFolderPath: null }, { folderId: null, newFolderPath: 'Food' }];
  expect(resortMessage(before, suggesting({ folderId: filed.id, newFolderPath: null, more }))).toBe('2 folders may fit. Pick one in your Inbox.');
  expect(resortMessage(before, suggesting({ folderId: null, newFolderPath: 'Food › Cakes' }))).toBe('AI suggests Food › Cakes. You can accept it in your Inbox.');
  expect(resortMessage(before, after({ title: 'T', tags: ['a'] }))).toBe('AI filled in the title and tags');
  expect(resortMessage(before, after({ tags: ['a'] }))).toBe('AI filled in the tags');
  expect(resortMessage(before, after({}))).toBe('AI didn\'t find a folder that fits');
  expect(resortMessage({ ...before, folderId: filed.id }, after({ folderId: filed.id }))).toBe('AI had nothing to add');
});

it('says "Moved to" only for links still in the folder AI chose', async () => {
  const [job, fun] = [createFolder('Job', '#fff', null), createFolder('Fun', '#fff', null)];
  const [a, b] = [1, 2].map((n) => createLink({ url: 'https://x.example/m' + n, folderId: INBOX }));
  for (const l of [a, b]) {
    store.patch('links', l.id, { folderId: job.id, aiMeta: { source: 'server', model: 'm', at: 1, output: out({ folder_id: job.id }), outcome: 'moved' } });
  }
  store.patch('links', a.id, { folderId: fun.id });
  await announceMoved([a.id]);
  expect(toasts).toEqual([]);
  await announceMoved([a.id, b.id]);
  expect(toasts).toEqual(['Moved to Job']);
});

it('says after Sort Inbox what was found, and that the rest follows only when it still waits', () => {
  const l = createLink({ url: 'https://x.example/10', folderId: INBOX });
  const done = (...outcomes: string[]) => outcomes.map((outcome) => ({ ...l, aiMeta: { source: 'server' as const, model: 'm', at: 1, output: {}, outcome } }));
  expect(inboxSortMessage(3, done('moved', 'suggested', 'suggested'), 0)).toBe('Checked 3 of 3 Inbox saves: 1 moved, 2 with suggestions');
  expect(inboxSortMessage(5, done('moved', 'moved', 'kept'), 2)).toBe('Checked 3 of 5 Inbox saves: 2 moved. The rest will follow.');
  expect(inboxSortMessage(5, done('suggested', 'kept', 'kept'), 1)).toBe('Checked 3 of 5 Inbox saves: 1 with suggestions');
  expect(inboxSortMessage(1, done('kept'), 0)).toBe('Checked 1 of 1 Inbox saves: no folder fits yet');
  expect(inboxSortMessage(5, [], 5)).toBe(SORTING_SLOW);
  expect(inboxSortMessage(5, [], 0)).toBe(SORTING_SLOW); // sorted, but the result hasn't arrived here
});
