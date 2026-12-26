import { expect, test, type Page } from '@playwright/test';
import { seed } from './trip';

// Back and Forward go one visible step at a time: a dialog closes first, then the
// screen changes. A press that seems to do nothing is the thing to catch here.

const nav = (page: Page, name: string) => page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name });
const title = (page: Page) => page.getByRole('heading', { level: 1 });
const sheet = (page: Page) => page.locator('#saveSheet');
const openTrip = (page: Page) => page.locator('.folder-card-btn', { hasText: 'Trip' }).click();
const onQueue = (page: Page) => expect(nav(page, 'Daily Queue')).toHaveAttribute('aria-current', 'page');

test.beforeEach(async ({ page }) => {
  await seed(page);
  await page.goto('about:blank');
  await page.goto('./');
  await page.locator('#linksList[role=none]').waitFor({ state: 'attached' });
  await nav(page, 'Library').click();
  await expect(title(page)).toHaveText('Library');
});

test('Back closes only the top dialog, then the one under it, then changes the screen', async ({ page }) => {
  await nav(page, 'Save a link').click();
  await page.locator('#saveTargetBtn').click();
  await expect(page.locator('#pickerModal')).toHaveClass(/show/);
  await page.goBack();
  await expect(page.locator('#pickerModal')).not.toHaveClass(/show/);
  await expect(sheet(page)).toHaveClass(/show/);
  await page.goBack();
  await expect(sheet(page)).not.toHaveClass(/show/);
  await expect(title(page)).toHaveText('Library');
  await page.goBack();
  await onQueue(page);
});

test('dialogs closed without Back leave no steps behind, also after moving on', async ({ page }) => {
  for (let i = 0; i < 3; i++) {
    await nav(page, 'Save a link').click();
    await page.locator('#saveTargetBtn').click();
    await expect(page.locator('#pickerModal')).toHaveClass(/show/);
    await page.keyboard.press('Escape');
    await expect(page.locator('#pickerModal')).not.toHaveClass(/show/);
    await page.keyboard.press('Escape');
    await expect(sheet(page)).not.toHaveClass(/show/);
  }
  await openTrip(page);
  await expect(title(page)).toHaveText('Trip');
  await page.goBack();
  await expect(title(page)).toHaveText('Library');
  await page.goBack();
  await onQueue(page);
  await page.goBack();
  await expect(page).toHaveURL('about:blank');
});

test('Settings closes with Back, and leaving it for another tab goes back to where it was opened', async ({ page }) => {
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.locator('#settingsModal')).toHaveClass(/show/);
  await page.goBack();
  await expect(page.locator('#settingsModal')).not.toHaveClass(/show/);
  await expect(title(page)).toHaveText('Library');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  // Phones show no tabs above Settings.
  if (test.info().project.name === 'mobile') await page.locator('#closeSettingsBtn').click();
  await nav(page, 'Revisit').click();
  await expect(title(page)).toHaveText('Revisit');
  await page.goBack();
  await expect(title(page)).toHaveText('Library');
});

test('Back brings back the search and the Plan tab, and Forward works', async ({ page }) => {
  await page.locator('#searchInput').fill('Two');
  await expect(page.locator('.link-item')).toHaveCount(1);
  await page.locator('.link-item').getByRole('button', { name: 'Go to folder Trip' }).click();
  await expect(title(page)).toHaveText('Trip');
  await expect(page.locator('#searchInput')).toHaveValue('');
  await page.getByRole('tab', { name: 'Plan' }).click();
  await expect(page.locator('#planTitle')).toBeVisible();
  await page.goBack();
  await expect(title(page)).toHaveText('Library');
  await expect(page.locator('#searchInput')).toHaveValue('Two');
  await expect(page.locator('.link-item')).toHaveCount(1);
  await page.goForward();
  await expect(title(page)).toHaveText('Trip');
  await expect(page.locator('#planTitle')).toBeVisible();
});

test('a folder that was deleted is skipped by Back, and a reload there opens the Library', async ({ page, context }) => {
  await openTrip(page);
  await expect(title(page)).toHaveText('Trip');
  const other = await context.newPage();
  await other.goto('./');
  await nav(other, 'Library').click();
  await other.locator('.folder-card', { hasText: 'Trip' }).getByRole('button', { name: 'Folder actions for Trip' }).click();
  await other.getByRole('menuitem', { name: 'Delete' }).click();
  await other.getByRole('button', { name: 'Delete folder' }).click();
  await expect(title(page)).toHaveText('Library');
  await page.reload();
  await expect(title(page)).toHaveText('Library');
  await page.goBack();
  await onQueue(page);
});

test('a reload with a dialog open drops the dialog, and Back still changes the screen', async ({ page }) => {
  await nav(page, 'Save a link').click();
  await expect(sheet(page)).toHaveClass(/show/);
  await page.reload();
  await expect(title(page)).toHaveText('Library');
  await expect(sheet(page)).not.toHaveClass(/show/);
  await page.goBack();
  await onQueue(page);
});

test('Back does not bring back a search once the saves were removed from this device', async ({ page }) => {
  const wipe = () => page.evaluate(async () => {
    const load = (file: string) => import(/* @vite-ignore */ '/Backpocket/src/data/' + file);
    const [{ store }, { freshInboxSnapshot }] = await Promise.all([load('store.ts'), load('migrate.ts')]);
    await store.replaceAll(freshInboxSnapshot(), null);
  });
  await page.locator('#searchInput').fill('private words');
  await nav(page, 'Revisit').click();
  await page.locator('#searchInput').fill('more private words');
  await wipe();
  await expect(page.locator('#searchInput')).toHaveValue('');
  await nav(page, 'Daily Queue').click();
  for (const screen of ['Revisit', 'Library']) {
    await page.goBack();
    await expect(title(page)).toHaveText(screen);
    await expect(page.locator('#searchInput')).toHaveValue('');
  }
  expect(await page.evaluate(() => JSON.stringify(history.state))).not.toContain('private');
});
