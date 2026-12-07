import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { createFolder, createLink, deleteFolderTree, restoreFolderTree } from './actions';
import { openLocalDb } from './data/localStore';
import { freshInboxSnapshot } from './data/migrate';
import { store } from './data/store';

const INBOX = 'inbox-id';
let dbn = 0;

beforeEach(async () => {
  await store.init(await openLocalDb('actions-' + ++dbn));
  await store.replaceAll(freshInboxSnapshot(1, INBOX));
});

describe('deleteFolderTree and restoreFolderTree', () => {
  it('soft-deletes a folder tree with its links and plans, and restores everything cleanly', () => {
    const parent = createFolder('Fitness', '#10B981', null);
    const child = createFolder('Mobility', '#3B82F6', parent.id);
    const a = createLink({ url: 'https://example.com/a', folderId: parent.id, title: 'Warmup' });
    const b = createLink({ url: 'https://example.com/b', folderId: child.id, title: 'Stretches' });
    const keep = createLink({ url: 'https://example.com/c', folderId: INBOX, title: 'Keep me' });

    const now = Date.now();
    store.write('plans', [{
      id: 'plan-1', folderId: parent.id, title: 'Weekly routine', summary: 'Do both', model: 'test',
      items: [{ id: 'it-1', text: 'Warm up', done: false, linkIds: [a.id] }],
      createdAt: now, updatedAt: now, deletedAt: null,
    }]);

    const deleted = deleteFolderTree(parent.id);
    expect(deleted.folderIds).toEqual([parent.id, child.id]);
    expect(deleted.linkIds.sort()).toEqual([a.id, b.id].sort());
    expect(deleted.planIds).toEqual(['plan-1']);

    expect(store.folder(parent.id)).toBeUndefined();
    expect(store.folder(child.id)).toBeUndefined();
    expect(store.liveLinks().map((l) => l.id)).toEqual([keep.id]);
    expect(store.livePlans()).toHaveLength(0);

    restoreFolderTree(deleted);
    expect(store.folder(parent.id)?.name).toBe('Fitness');
    expect(store.folder(child.id)?.parentId).toBe(parent.id);
    expect(store.liveLinks().map((l) => l.id).sort()).toEqual([a.id, b.id, keep.id].sort());
    expect(store.livePlans().map((p) => p.id)).toEqual(['plan-1']);
  });
});

describe('createLink prefetchedOembed', () => {
  it('uses prefetched oEmbed title and thumbnail immediately without overwriting user title', () => {
    const auto = createLink({
      url: 'https://www.youtube.com/watch?v=abc123',
      folderId: INBOX,
      prefetchedOembed: { title: 'Video Title', thumbnailUrl: 'https://i.ytimg.com/vi/abc123/hqdefault.jpg' },
    });
    expect(auto.title).toBe('Video Title');
    expect(auto.titleSource).toBe('oembed');
    expect(auto.thumbnailUrl).toBe('https://i.ytimg.com/vi/abc123/hqdefault.jpg');

    const manual = createLink({
      url: 'https://www.youtube.com/watch?v=xyz789',
      folderId: INBOX,
      title: 'My Custom Name',
      prefetchedOembed: { title: 'Video Title', thumbnailUrl: 'https://i.ytimg.com/vi/xyz789/hqdefault.jpg' },
    });
    expect(manual.title).toBe('My Custom Name');
    expect(manual.titleSource).toBe('user');
  });
});
