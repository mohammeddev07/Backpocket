import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';

const requestSort = vi.hoisted(() => vi.fn());
const toasts = vi.hoisted(() => [] as string[]);
vi.mock('../ai/access', () => ({ aiReady: () => true }));
vi.mock('../ai/serverSort', () => ({ requestSort, sortFailedMessage: () => 'failed' }));
const picked = vi.hoisted(() => ({ id: '' }));
vi.mock('./folderPicker', async (original) => ({ ...await original<object>(), pickFolder: async () => picked.id }));
vi.mock('./toast', () => ({ showToast: (m: string) => { toasts.push(m); } }));

const { store } = await import('../data/store');
const { openLocalDb } = await import('../data/localStore');
const { freshInboxSnapshot } = await import('../data/migrate');
const { createFolder, createLink } = await import('../actions');
const { byId } = await import('./dom');
const { initLinkEditor, openLinkEditor } = await import('./linkEditor');

const button = () => byId('editResortBtn');
const wait = () => new Promise((r) => setTimeout(r, 5));
const save = (p: object = {}) => createLink({ url: 'https://x.example/a', folderId: 'inbox', ...p });
const sort = (id: string, p: object, outcome = 'moved') => {
  const l = store.link(id)!;
  store.applyRemote('links', [{ ...l, ...p, updatedAt: l.updatedAt + 1, aiMeta: { source: 'server', model: 'm', at: Date.now(), output: {}, outcome } }]);
};

beforeAll(async () => {
  document.body.innerHTML = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html').body.innerHTML;
  window.matchMedia ??= (() => ({ matches: true, addEventListener() {} })) as never;
  await store.init(await openLocalDb('link-editor'));
  initLinkEditor();
});
beforeEach(async () => { toasts.length = 0; await store.replaceAll(freshInboxSnapshot(1, 'inbox')); });

it('saving a form that was open while the link was sorted keeps the new folder, title and tags', () => {
  const job = createFolder('Job', '#fff', null);
  const l = save();
  openLinkEditor(l);
  sort(l.id, { folderId: job.id, title: 'AI title', titleSource: 'ai', tags: ['ai'] });
  byId<HTMLTextAreaElement>('editNote').value = 'my note';
  byId('editSaveBtn').click();
  expect(store.link(l.id)).toMatchObject({ folderId: job.id, title: 'AI title', titleSource: 'ai', tags: ['ai'], note: 'my note' });
});

it('saving an open form keeps a note and a Done from another tab that the form did not touch', () => {
  const l = save({ note: 'old' });
  openLinkEditor(l);
  store.adopt('links', { ...l, note: 'from the other tab', status: 'done', updatedAt: l.updatedAt + 1 });
  byId<HTMLInputElement>('editTitle').value = 'Mine';
  byId('editSaveBtn').click();
  expect(store.link(l.id)).toMatchObject({ title: 'Mine', note: 'from the other tab', status: 'done' });
});

it('a tag added in an open form does not remove one added in another tab', () => {
  const l = save({ tags: ['old'] });
  openLinkEditor(l);
  store.adopt('links', { ...l, tags: ['old', 'theirs'], updatedAt: l.updatedAt + 1 });
  const input = byId('editTags').querySelector('input')!;
  input.value = 'mine';
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  byId('editSaveBtn').click();
  expect(store.link(l.id)!.tags).toEqual(['old', 'theirs', 'mine']);
});

it('says so when the save was deleted while its form was open', () => {
  const l = save();
  openLinkEditor(l);
  store.adopt('links', { ...l, deletedAt: 5, updatedAt: l.updatedAt + 1 });
  byId<HTMLInputElement>('editTitle').value = 'Mine';
  byId('editSaveBtn').click();
  expect(toasts).toEqual(['This save was deleted, so your changes were not kept']);
});

it('what was typed in the form wins', () => {
  const l = save();
  openLinkEditor(l);
  sort(l.id, { title: 'AI title', titleSource: 'ai' }, 'kept');
  byId<HTMLInputElement>('editTitle').value = 'Mine';
  byId('editSaveBtn').click();
  expect(store.link(l.id)).toMatchObject({ title: 'Mine', titleSource: 'user' });
});

it('offers a filed link only what AI can still fill in', () => {
  const folderId = createFolder('Job', '#fff', null).id;
  openLinkEditor(save());
  expect(button().textContent).toBe('Re-sort with AI');
  openLinkEditor(save({ folderId }));
  expect(button().textContent).toBe('Fill in title and tags with AI');
  openLinkEditor(save({ folderId, title: 'Mine' }));
  expect(button().textContent).toBe('Fill in tags with AI');
  openLinkEditor(save({ folderId, title: 'Mine', tags: ['me'] }));
  expect(button().hidden).toBe(true);
});

it('fills the form after a re-sort, and only for the link that was tapped', async () => {
  const l = save();
  requestSort.mockImplementation(async (ids: string[]) => { sort(ids[0], { title: 'AI title', tags: ['ai'] }, 'kept'); return { done: ids, waiting: 0, limit: null }; });
  openLinkEditor(l);
  button().click();
  await wait();
  expect(byId<HTMLInputElement>('editTitle').value).toBe('AI title');
  expect(toasts).toEqual(['AI filled in the title and tags']);

  const [first, other] = [save(), save()];
  openLinkEditor(first);
  button().click();
  openLinkEditor(other);
  await wait();
  expect(byId<HTMLInputElement>('editTitle').value).toBe('');
});

it('shows progress only on the link that is being sorted, also after closing and coming back', async () => {
  let finish!: (r: object) => void;
  requestSort.mockImplementation(() => new Promise((r) => { finish = r; }));
  const [first, other] = [save(), save()];
  const state = () => [button().textContent, (button() as HTMLButtonElement).disabled];
  openLinkEditor(first);
  button().click();
  expect(state()).toEqual(['Sorting…', true]);
  openLinkEditor(other);
  expect(state()).toEqual(['Re-sort with AI', false]);
  openLinkEditor(first);
  expect(state()).toEqual(['Sorting…', true]);
  finish({ done: [], waiting: 1, limit: null });
  await wait();
  expect(state()).toEqual(['Re-sort with AI', false]);
});

it('after a re-sort filled the open form, clearing the title or tags or taking the old folder back is saved', async () => {
  const job = createFolder('Job', '#fff', null);
  requestSort.mockImplementation(async (ids: string[]) => {
    sort(ids[0], { folderId: job.id, title: 'AI title', titleSource: 'ai', tags: ['ai'] });
    return { done: ids, waiting: 0, limit: null };
  });
  const filled = { folderId: job.id, title: 'AI title', titleSource: 'ai', tags: ['ai'] };
  const undo: [() => void | Promise<void>, object][] = [
    [() => { byId<HTMLInputElement>('editTitle').value = ''; }, { title: null, titleSource: null }],
    [() => { byId('editTags').querySelector<HTMLElement>('button')!.click(); }, { tags: [] }],
    [async () => { picked.id = 'inbox'; byId('editFolderBtn').click(); await wait(); }, { folderId: 'inbox' }],
    [() => {}, {}],
  ];
  for (const [change, expected] of undo) {
    const l = save();
    openLinkEditor(l);
    button().click();
    await wait();
    await change();
    byId('editSaveBtn').click();
    expect(store.link(l.id)).toMatchObject({ ...filled, ...expected });
  }
});
