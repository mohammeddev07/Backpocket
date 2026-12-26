import { expect, test, type Page } from '@playwright/test';

// Two tabs of the same browser show each other's changes without a reload, and
// what is half typed in one is not lost when the other changes something.

async function seed(page: Page): Promise<void> {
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

async function twoTabs(first: Page): Promise<Page> {
  await seed(first);
  const second = await first.context().newPage();
  for (const page of [first, second]) {
    await page.goto('./');
    await page.locator('#linksList[role=none]').waitFor({ state: 'attached' });
  }
  return second;
}
const library = (page: Page) => page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Library' }).click();
const choose = async (page: Page, title: string, item: string) => {
  await expect(page.getByRole('menuitem')).toHaveCount(0); // an earlier menu fades out
  await page.getByRole('button', { name: 'More actions for ' + title, exact: true }).click();
  await page.getByRole('menuitem', { name: item, exact: true }).click();
};
const card = (page: Page, title: string) => page.getByRole('main').getByRole('listitem').filter({ has: page.getByRole('link', { name: title, exact: true }) });

test('a change, a deletion and the theme show in the other tab', async ({ page: first }) => {
  const second = await twoTabs(first);
  await library(first);
  await library(second);
  await choose(first, 'One', 'Add to favorites');
  await expect(card(second, 'One').getByText('Favorite', { exact: true })).toBeAttached();
  await choose(first, 'Two', 'Delete');
  await expect(card(second, 'Two')).toHaveCount(0);

  await expect(second.locator('html')).toHaveAttribute('data-theme', 'dark');
  await first.getByRole('button', { name: 'Settings', exact: true }).click();
  await first.getByRole('radio', { name: 'Light' }).click();
  await expect(second.locator('html')).toHaveAttribute('data-theme', 'light');
  await second.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(second.getByRole('radio', { name: 'Light' })).toHaveAttribute('aria-checked', 'true');
  // The switches too, while Settings is open in both.
  const previews = (p: Page) => p.locator('#previewsToggle');
  const before = await previews(second).isChecked();
  await previews(first).evaluate((el: HTMLInputElement) => el.click());
  await expect(previews(second)).toBeChecked({ checked: !before });
});

test('an open edit form keeps what was typed, and saves without undoing the other tab', async ({ page: first }) => {
  const second = await twoTabs(first);
  await library(first);
  await library(second);
  await choose(second, 'One', 'Edit…');
  const form = second.getByRole('dialog', { name: 'Edit link' });
  await form.getByLabel('Title').fill('Renamed');
  await choose(first, 'One', 'Mark as done');
  await expect(card(first, 'One').getByText('Done', { exact: true })).toBeVisible();
  await expect(form.getByLabel('Title')).toHaveValue('Renamed');
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  for (const page of [first, second]) await expect(card(page, 'Renamed').getByText('Done', { exact: true })).toBeVisible();
});

test('a half typed plan step stays, with the cursor in it, when the other tab ticks a step', async ({ page: first }) => {
  const second = await twoTabs(first);
  for (const page of [first, second]) {
    await library(page);
    await page.locator('.folder-card-btn', { hasText: 'Trip' }).click();
    await page.getByRole('tab', { name: 'Plan' }).click();
  }
  const input = second.getByRole('textbox', { name: 'Add a step' });
  await input.fill('Buy sun');
  await first.getByRole('checkbox').first().click();
  await expect(second.getByRole('checkbox').first()).toBeChecked();
  await expect(input).toHaveValue('Buy sun');
  await expect(input).toBeFocused();
});

test('the Daily Queue shows an order changed in the other tab', async ({ page: first }) => {
  await seed(first);
  await first.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((done) => { const r = indexedDB.open('backpocket'); r.onsuccess = () => done(r.result); });
    const tx = db.transaction('links', 'readwrite');
    const all = await new Promise<any[]>((done) => { const r = tx.objectStore('links').getAll(); r.onsuccess = () => done(r.result); });
    all.forEach((l, i) => tx.objectStore('links').put({ ...l, createdAt: Date.now() - (40 + i) * 86_400_000 }));
    await new Promise((done) => { tx.oncomplete = done; });
    db.close();
  });
  const second = await first.context().newPage();
  const order = (p: Page) => p.locator('.queue [data-qid]').evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.qid));
  for (const page of [first, second]) {
    await page.goto('./');
    await expect(page.locator('.queue [data-qid]')).toHaveCount(3);
  }
  const before = await order(second);
  await first.bringToFront();
  await first.keyboard.press('j'); // focuses the first card
  await first.keyboard.press('Shift+J');
  await expect.poll(() => order(first)).not.toEqual(before);
  const moved = await order(first);
  await expect.poll(() => order(second)).toEqual(moved);
});
