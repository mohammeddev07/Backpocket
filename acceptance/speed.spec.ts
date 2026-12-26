import { expect } from '@playwright/test';
import { card, choose, existingUser, numberedSaves, save, tab, test } from './app';

// 2,000 saves is a fifth of what an account may hold. 4x slower than this computer is roughly
// a mid-range phone. 200 ms is the web.dev limit for an interaction to feel responsive.
test('With 2,000 saves, every tap and key press responds within 200 ms', async ({ page, site }) => {
  await existingUser(page, site, numberedSaves(2000));
  await page.goto(site.url);
  await expect(tab(page, 'Library')).toBeVisible();
  await page.waitForTimeout(2500); // the opening animation
  await (await page.context().newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await page.evaluate(() => {
    const w = window as unknown as { slowest: number };
    w.slowest = 0;
    new PerformanceObserver((list) => list.getEntries().forEach((e) => { w.slowest = Math.max(w.slowest, e.duration); }))
      .observe({ type: 'event', durationThreshold: 16 } as PerformanceObserverInit);
  });
  const slowest = async () => {
    await page.waitForTimeout(1000); // late work counts too
    return page.evaluate(() => { const w = window as unknown as { slowest: number }; const s = w.slowest; w.slowest = 0; return s; });
  };

  await tab(page, 'Library').click();
  await expect(save(page, 'Save number 0')).toBeVisible();
  expect.soft(await slowest(), 'opening the Library (ms)').toBeLessThanOrEqual(200);

  await choose(page, 'Save number 0', 'Mark as done');
  await expect(card(page, 'Save number 0').getByText('Done', { exact: true })).toBeVisible();
  expect.soft(await slowest(), 'marking a save done (ms)').toBeLessThanOrEqual(200);

  await page.getByRole('searchbox', { name: 'Search' }).click();
  await page.keyboard.type('number 1999', { delay: 100 });
  await expect(save(page, 'Save number 1999')).toBeVisible({ timeout: 1000 }); // no hiding behind a long delay
  await expect(save(page, 'Save number 0')).toBeHidden();
  expect.soft(await slowest(), 'typing in search (ms)').toBeLessThanOrEqual(200);
});
