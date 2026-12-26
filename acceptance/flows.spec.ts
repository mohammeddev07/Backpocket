import { expect } from '@playwright/test';
import { card, choose, existingUser, numberedSaves, save, saveSheet, stored, tab, test } from './app';

test('Back returns to the same place in the Library instead of leaving the app', async ({ page, site }) => {
  await existingUser(page, site, numberedSaves(80));
  await page.goto(site.url);
  await tab(page, 'Library').click();
  const far = save(page, 'Save number 40');
  await expect(async () => {
    await page.mouse.wheel(0, 400);
    await expect(far).toBeInViewport({ timeout: 100 });
  }).toPass({ timeout: 15_000, intervals: [50] });

  await card(page, 'Save number 40').getByRole('button', { name: 'Go to folder Work' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Work');
  await page.goBack();

  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Library');
  await expect(far).toBeInViewport();
});

test('Back closes the Save sheet and keeps what was typed', async ({ page, site }) => {
  await existingUser(page, site, numberedSaves(3));
  await page.goto(site.url);
  await tab(page, 'Library').click();
  await tab(page, 'Save a link').click();
  await saveSheet(page).getByLabel('Link', { exact: true }).fill('https://example.com/half-typed');
  await page.goBack();
  await expect(saveSheet(page)).toBeHidden();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Library');

  await tab(page, 'Save a link').click();
  await expect(saveSheet(page).getByLabel('Link', { exact: true })).toHaveValue('https://example.com/half-typed');

  // Closing it with X must not leave a dead step behind that swallows the next Back.
  await saveSheet(page).getByRole('button', { name: 'Close' }).click();
  await page.goBack();
  await expect(tab(page, 'Daily Queue')).toHaveAttribute('aria-current', 'page');
});

test('Reloading a folder stays in it, while opening the app still starts on the Daily Queue', async ({ page, context, site }) => {
  await existingUser(page, site, numberedSaves(6));
  await page.goto(site.url);
  await tab(page, 'Library').click();
  await page.getByRole('main').getByRole('button', { name: /^Recipes/ }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Recipes');

  const opened = await context.newPage();
  await opened.goto(site.url);
  await expect(tab(opened, 'Daily Queue')).toHaveAttribute('aria-current', 'page');

  await page.reload();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Recipes');
});

test('Two open tabs never undo each other\'s changes', async ({ page: first, context, site }) => {
  await existingUser(first, site, numberedSaves(3));
  await first.goto(site.url);
  await tab(first, 'Library').click();
  const second = await context.newPage();
  await second.goto(site.url);
  await tab(second, 'Library').click();
  await expect(save(second, 'Save number 1')).toBeVisible();

  await choose(first, 'Save number 1', 'Edit…');
  const editor = first.getByRole('dialog', { name: 'Edit link' });
  await editor.getByLabel('Note').fill('Written in the first tab');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(first.getByText('Written in the first tab')).toBeVisible();

  await second.bringToFront();
  await choose(second, 'Save number 1', 'Add to favorites');
  await expect(card(second, 'Save number 1').getByText('Favorite', { exact: true })).toBeAttached();

  const row = (await stored(context, site)).find((s) => s.title === 'Save number 1');
  expect(row).toMatchObject({ note: 'Written in the first tab', favorite: true });
});

test('Marking a save done from the keyboard keeps your place in the list', async ({ page, site }) => {
  await existingUser(page, site, numberedSaves(20));
  await page.goto(site.url);
  await tab(page, 'Library').click();
  await page.getByRole('button', { name: 'More actions for Save number 10' }).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('menuitem', { name: 'Mark as done' }).focus();
  await page.keyboard.press('Enter');
  const saved = card(page, 'Save number 10');
  await expect(saved.getByText('Done', { exact: true })).toBeVisible();

  // Anywhere on that save is fine. Today it is thrown back to the top of the page.
  await expect(saved.locator(':focus')).toHaveCount(1);
});

// The usual cure for a slow list (speed.spec.ts) is to draw only the rows on screen. Then this is what breaks.
test('Select all reaches every match, not just the rows on screen', async ({ page, context, site }) => {
  await existingUser(page, site, numberedSaves(900));
  await page.goto(site.url);
  await tab(page, 'Library').click();
  await page.getByRole('searchbox', { name: 'Search' }).fill('#tag4');
  await expect(save(page, 'Save number 0')).toBeHidden();
  await page.getByRole('button', { name: 'Select links' }).click();
  await page.getByRole('button', { name: 'Select all' }).click();
  await page.getByRole('button', { name: 'Mark done', exact: true }).click();

  const done = (await stored(context, site)).filter((s) => s.done).map((s) => Number(s.url.split('/').pop()));
  const want = Array.from({ length: 900 }, (_, i) => i).filter((i) => i % 9 === 4);
  expect(done.sort((a, b) => a - b)).toEqual(want);
});
