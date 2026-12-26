import { expect, test, type Page } from '@playwright/test';
import { seed } from './trip';

// Working through the list from the keyboard: each action redraws the list, and
// focus has to stay with the save instead of falling back to the top of the page.

const card = (page: Page, title: string) => page.locator('#linksList > li', { has: page.getByRole('link', { name: title, exact: true }) });
const focused = (page: Page) => page.evaluate(() => {
  const a = document.activeElement!;
  return [a.closest('li')?.querySelector('.link-title')?.textContent ?? null, a.getAttribute('aria-label') ?? a.textContent];
});

const quickButtons = () => test.skip(test.info().project.name === 'mobile', 'Phones have no quick buttons in the list');

test.beforeEach(async ({ page }) => {
  await seed(page);
  await page.reload();
  await page.locator('#tabLibrary').click();
  await expect(card(page, 'One')).toBeVisible();
});

test('the button pressed keeps focus, and works again right away', async ({ page }) => {
  quickButtons();
  await card(page, 'Two').getByRole('button', { name: 'Mark Two as done' }).focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => focused(page)).toEqual(['Two', 'Mark Two as unread']);
  await page.keyboard.press('Enter');
  await expect.poll(() => focused(page)).toEqual(['Two', 'Mark Two as done']);
});

test('a menu hands focus back to its button', async ({ page }) => {
  await card(page, 'Two').getByRole('button', { name: 'More actions for Two' }).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('menuitem', { name: 'Add to favorites' }).focus();
  await page.keyboard.press('Enter');
  await expect(card(page, 'Two').getByText('Favorite', { exact: true })).toBeAttached();
  expect(await focused(page)).toEqual(['Two', 'More actions for Two']);
});

test('when the save leaves the list, focus goes to the one that took its place', async ({ page }) => {
  quickButtons();
  for (const t of ['One', 'Two', 'Three']) await card(page, t).getByRole('button', { name: `Add ${t} to favorites` }).click();
  await page.locator('.chip', { hasText: 'Favorites' }).click();
  await expect(page.locator('#folderTitle')).toHaveText('Favorites');
  await card(page, 'Two').getByRole('button', { name: 'Remove Two from favorites' }).focus();
  await page.keyboard.press('Enter');
  await expect(card(page, 'Two')).toHaveCount(0);
  await expect.poll(() => focused(page)).toEqual(['Three', 'Remove Three from favorites']);
});

test('a mouse click leaves no focus behind on the card', async ({ page }) => {
  quickButtons();
  await card(page, 'Two').getByRole('button', { name: 'Mark Two as done' }).click();
  await expect(card(page, 'Two')).toHaveClass(/is-done/);
  await expect(card(page, 'Two').locator(':focus')).toHaveCount(0);
});
