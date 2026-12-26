import { expect, type Page } from '@playwright/test';
import { existingUser, numberedSaves, save, saveSheet, stored, tab, test, type Site } from './app';

const SHARED = '?text=' + encodeURIComponent('Watch this https://example.com/shared');

/** Someone who has used the app before, so it is ready to work offline. */
async function returningUser(page: Page, site: Site): Promise<void> {
  await existingUser(page, site, numberedSaves(5));
  await page.goto(site.url);
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => {}));
  await page.goto(site.url);
  await expect(tab(page, 'Library')).toBeVisible();
  await page.waitForTimeout(1000); // let it finish storing files
}

// Otherwise a page that is still waiting holds up the end of the test.
test.afterEach(({ site }) => site.stop());

for (const connection of ['switched off', 'connected but dead']) {
  test(`Sharing a link with the network ${connection} still saves it within 5 seconds`, async ({ page, context, site }) => {
    await returningUser(page, site);
    if (connection === 'switched off') site.stop(); else site.network = 'stalled';

    const shared = await context.newPage();
    shared.goto(site.url + SHARED).catch(() => {}); // may never finish; what counts is what shows up
    await expect(saveSheet(shared)).toBeVisible({ timeout: 5000 });
    await saveSheet(shared).getByRole('button', { name: 'Save to Backpocket' }).click();
    await expect(shared.getByText('Saved to Inbox').first()).toBeVisible();
    await shared.waitForTimeout(100);
    await shared.close(); // straight back to the other app

    const [saved] = (await stored(context, site)).filter((s) => s.url === 'https://example.com/shared');
    expect(saved).toMatchObject({ folder: 'Inbox', caption: 'Watch this https://example.com/shared' });
  });
}

// The usual cure for a dead connection is to open the stored copy first. Then this is what breaks:
// it was a real bug once, and people installed an app without the share option (see src/sw.ts).
test('A new release shows up the next time the app is opened', async ({ page, context, site }) => {
  await returningUser(page, site);
  site.releaseTitle = 'Backpocket, next release';
  const next = await context.newPage();
  await next.goto(site.url);
  await expect(next).toHaveTitle('Backpocket, next release');
});

test('A first visit works within 5 seconds when Google Fonts never answers', async ({ page, context, site }) => {
  await context.route(/fonts\.(googleapis|gstatic)\.com/, () => {}); // held open, never answered
  await existingUser(page, site, numberedSaves(3));
  page.goto(site.url).catch(() => {});
  await tab(page, 'Library').click({ timeout: 5000 });
  await expect(save(page, 'Save number 1')).toBeVisible();
});
