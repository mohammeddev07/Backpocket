import { expect, test, type Page } from '@playwright/test';

// The Library draws only the saves near the screen. Nobody should be able to tell:
// no blank gaps, no jumps, whatever way they get around the list.

const COUNT = 600;

test.beforeEach(async ({ page }) => {
  await page.goto('./');
  await page.locator('#linksList[role=none]').waitFor({ state: 'attached' });
  await page.evaluate(async (count) => {
    const now = Date.now();
    const base = { createdAt: now, updatedAt: now, deletedAt: null };
    const db = await new Promise<IDBDatabase>((done) => { const r = indexedDB.open('backpocket'); r.onsuccess = () => done(r.result); });
    const tx = db.transaction(['folders', 'links'], 'readwrite');
    tx.objectStore('folders').clear();
    tx.objectStore('folders').put({ ...base, id: 'inbox', parentId: null, name: 'Inbox', color: '#c9cdd6', isSystem: true, position: 0 });
    for (let i = 0; i < count; i++) {
      tx.objectStore('links').put({ // cards of different heights, but not at the top: those are no guide to the rest
        ...base, id: 'l' + i, folderId: 'inbox', url: 'https://example.com/' + i, platform: 'Link', title: 'Save ' + i, titleSource: 'user',
        note: i < 60 || i % 3 ? null : 'A note that makes this card taller '.repeat(1 + (i % 4)), sharedText: null, thumbnailUrl: null,
        tags: i % 5 ? [] : ['tag'], status: 'unread', openedAt: null, aiMeta: null, createdAt: now - i * 1000,
      });
    }
    await new Promise((done) => { tx.oncomplete = done; });
    db.close();
  }, COUNT);
  await page.reload();
  await page.locator('#linksList[role=none]').waitFor({ state: 'attached' }); // or the click comes before the app listens
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Library' }).click();
  await expect(page.getByRole('link', { name: 'Save 0', exact: true })).toBeVisible();
});

/** Places in the list that are on screen but have no save drawn in them. */
const blanks = (page: Page) => page.evaluate(() => new Promise<number>((done) => requestAnimationFrame(() => requestAnimationFrame(() => {
  done([...document.querySelectorAll('#linksList > li')].filter((li) => {
    const r = li.getBoundingClientRect();
    return r.bottom > 0 && r.top < innerHeight && !li.querySelector('.link-title');
  }).length);
}))));
const drawn = (page: Page) => page.locator('#linksList .link-title').count();
const scrollTo = (page: Page, part: number) => page.evaluate((p) => window.scrollTo({ top: document.documentElement.scrollHeight * p, behavior: 'instant' }), part);
/** The first save fully on screen, and where it is. */
const spot = (page: Page) => page.evaluate(() => {
  const li = [...document.querySelectorAll('#linksList > li')].find((el) => el.getBoundingClientRect().top > 150)!;
  return { title: li.querySelector('.link-title')!.textContent!, top: Math.round(li.getBoundingClientRect().top) };
});

test('only what is near the screen is drawn, and every jump lands on saves', async ({ page }) => {
  for (const part of [0, 0.5, 0.2, 0.9, 1, 0]) {
    await scrollTo(page, part);
    expect(await blanks(page), 'at ' + part).toBe(0);
  }
  await scrollTo(page, 1);
  await expect(page.getByRole('link', { name: 'Save ' + (COUNT - 1), exact: true })).toBeInViewport();
  expect(await drawn(page)).toBeLessThan(COUNT / 2);
  await expect(page.locator('#linksList > li')).toHaveCount(COUNT); // what a screen reader counts
});

test('marking a save done far down redraws little and keeps everything in place', async ({ page }) => {
  await scrollTo(page, 0.6);
  await blanks(page);
  const before = await spot(page);
  await page.getByRole('button', { name: `More actions for ${before.title}`, exact: true }).click();
  await page.getByRole('menuitem', { name: 'Mark as done' }).click();
  const row = page.locator('#linksList > li', { has: page.getByRole('link', { name: before.title, exact: true }) });
  await expect(row).toHaveClass(/is-done/);
  await page.waitForTimeout(700); // its animation
  const after = await spot(page);
  expect(after.title).toBe(before.title);
  expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(2);
  expect(await blanks(page)).toBe(0);
  expect(await drawn(page)).toBeLessThan(100);
});

test('there are no gaps after switching layout, resizing, or going to a folder and back', async ({ page }) => {
  await scrollTo(page, 0.5);
  await page.evaluate(() => document.getElementById('layoutToggleBtn')!.click());
  await expect.poll(() => blanks(page)).toBe(0);
  await scrollTo(page, 0.7);
  expect(await blanks(page)).toBe(0);
  await page.evaluate(() => document.getElementById('layoutToggleBtn')!.click());
  await expect.poll(() => blanks(page)).toBe(0);
  await page.setViewportSize({ width: 700, height: 1000 });
  await expect.poll(() => blanks(page)).toBe(0);

  await scrollTo(page, 0.4);
  await blanks(page);
  const before = await spot(page);
  await page.locator('#linksList > li', { has: page.getByRole('link', { name: before.title, exact: true }) }).getByRole('button', { name: 'Go to folder Inbox' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Inbox');
  await page.goBack();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Library');
  await expect(page.getByRole('link', { name: before.title, exact: true })).toBeInViewport();
  expect(await blanks(page)).toBe(0);
});

test('Tab goes on from save to save past what was drawn at first', async ({ page }) => {
  const first = await drawn(page);
  const last = page.locator('#linksList .link-title').nth(first - 1);
  const title = await last.textContent();
  await last.focus();
  const next = 'Save ' + (Number(title!.split(' ')[1]) + 1);
  await expect.poll(async () => {
    await page.keyboard.press('Tab');
    return page.evaluate(() => document.activeElement?.textContent);
  }, { intervals: [30] }).toBe(next);
});

test('turning Select on and off far down keeps the place', async ({ page }) => {
  for (let part = 0; part < 0.6; part += 0.01) { await scrollTo(page, part); await blanks(page); }
  const before = await spot(page);
  for (const select of [true, false]) {
    await page.evaluate(() => document.getElementById('selectToggleBtn')!.click());
    await expect(page.locator('#linksList .select-checkbox').first()).toBeAttached({ attached: select });
    expect(await blanks(page)).toBe(0);
    const after = await spot(page);
    expect(after.title).toBe(before.title);
    expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(2);
  }
});

test('marking a save done keeps the rows that are not drawn', async ({ page }) => {
  const last = page.locator('#linksList > li').last();
  await last.evaluate((li) => { (li as HTMLElement).dataset.kept = 'yes'; });
  await page.getByRole('button', { name: 'More actions for Save 0', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Mark as done' }).click();
  await expect(page.locator('#linksList > li').first()).toHaveClass(/is-done/);
  await expect(last).toHaveAttribute('data-kept', 'yes');
  await expect(page.locator('#linksList > li')).toHaveCount(COUNT);
});
