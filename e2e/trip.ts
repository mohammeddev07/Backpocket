import type { Page } from '@playwright/test';

/** Fills the browser with a Trip folder of three saves and a plan. */
export async function seed(page: Page): Promise<void> {
  await page.goto('./');
  await page.locator('#linksList[role=none]').waitFor({ state: 'attached' });
  await page.evaluate(async () => {
    const now = Date.now();
    const base = { createdAt: now, updatedAt: now, deletedAt: null };
    const db = await new Promise<IDBDatabase>((done) => { const r = indexedDB.open('backpocket'); r.onsuccess = () => done(r.result); });
    const tx = db.transaction(['folders', 'links', 'plans'], 'readwrite');
    for (const s of ['folders', 'links', 'plans']) tx.objectStore(s).clear();
    tx.objectStore('folders').put({ ...base, id: 'inbox', parentId: null, name: 'Inbox', color: '#c9cdd6', isSystem: true, position: 0 });
    tx.objectStore('folders').put({ ...base, id: 'trip', parentId: null, name: 'Trip', color: '#3B82F6', isSystem: false, position: 1 });
    ['One', 'Two', 'Three'].forEach((title, i) => tx.objectStore('links').put({
      ...base, id: 'l' + i, folderId: 'trip', url: 'https://example.com/' + i, platform: 'Link', title, titleSource: 'user',
      note: null, sharedText: null, thumbnailUrl: null, tags: [], status: 'unread', openedAt: null, aiMeta: null, createdAt: now - i * 1000,
    }));
    tx.objectStore('plans').put({
      ...base, id: 'plan', folderId: 'trip', title: 'Trip plan', summary: '', model: '',
      items: [{ id: 'a', text: 'Book train', done: false, linkIds: [] }, { id: 'b', text: 'Pack', done: false, linkIds: [] }],
    });
    await new Promise((done) => { tx.oncomplete = done; });
    db.close();
  });
}
