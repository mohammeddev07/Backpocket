import { expect, test, type Page } from '@playwright/test';
import { seed } from './trip';

// Two tabs of the same browser show each other's changes without a reload, and
// what is half typed in one is not lost when the other changes something.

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

test('a change made while an edit was open shows after Cancel', async ({ page: first }) => {
  const second = await twoTabs(first);
  await library(first);
  await library(second);
  await choose(first, 'One', 'Edit…');
  await expect(first.locator('#linkModal')).toHaveClass(/show/);
  await choose(second, 'Two', 'Mark as done');
  await expect(card(second, 'Two').getByText('Done', { exact: true })).toBeAttached();
  await first.waitForTimeout(300); // for it to arrive while the form is open
  await first.locator('#editCancelBtn').click();
  await expect(card(first, 'Two').getByText('Done', { exact: true })).toBeAttached();
});
