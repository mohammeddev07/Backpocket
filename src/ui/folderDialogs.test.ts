import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';

const toasts = vi.hoisted(() => [] as string[]);
vi.mock('./toast', () => ({ showToast: (m: string) => { toasts.push(m); } }));

const { store } = await import('../data/store');
const { openLocalDb } = await import('../data/localStore');
const { freshInboxSnapshot } = await import('../data/migrate');
const { createFolder } = await import('../actions');
const { byId } = await import('./dom');
const { initFolderDialogs, openFolderModal } = await import('./folderDialogs');

beforeAll(async () => {
  document.body.innerHTML = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html').body.innerHTML;
  window.matchMedia ??= (() => ({ matches: true, addEventListener() {} })) as never;
  await store.init(await openLocalDb('folder-dialogs'));
  initFolderDialogs();
});
beforeEach(async () => { toasts.length = 0; await store.replaceAll(freshInboxSnapshot(1, 'inbox')); });

it('saving an open form changes only what was changed in it', () => {
  const job = createFolder('Job', '#111111', null);
  const parent = createFolder('Parent', '#111111', null);
  openFolderModal(job.id);
  store.adopt('folders', { ...job, name: 'Work', parentId: parent.id, updatedAt: job.updatedAt + 1 });
  byId('colorPicker').querySelectorAll('button')[2].click();
  byId('createFolderBtn').click();
  const saved = store.folder(job.id)!;
  expect(saved).toMatchObject({ name: 'Work', parentId: parent.id });
  expect(saved.color).not.toBe('#111111');
  expect(toasts).toEqual(['Folder updated']);
});

it('says so when the folder was deleted while its form was open', () => {
  const job = createFolder('Job', '#111111', null);
  openFolderModal(job.id);
  store.adopt('folders', { ...job, deletedAt: 5, updatedAt: job.updatedAt + 1 });
  byId('createFolderBtn').click();
  expect(toasts).toEqual(['This folder was deleted, so your changes were not kept']);
});
