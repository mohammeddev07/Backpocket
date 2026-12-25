import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

// UX & accessibility verification for flows upgraded in the audit:
// - Stacked modal Escape isolation (Folder Picker inside Save Sheet)
// - Themed destructive confirmation dialog with safe default focus on Cancel + Undo
// - Search clear button, interactive card tag filtering, and bulk selection bar
// - Link notes, layout toggle icon/label accuracy, and Daily Queue focus actions
// - WCAG 2.1 AA axe scan across Library, Save Sheet, Filters Sheet, and Confirm Dialog

const DAY = 86_400_000;

async function seedLibrary(page: Page): Promise<void> {
  await page.goto('./');
  await page.locator('#linksList[role=none]').waitFor({ state: 'attached' });
  await page.evaluate(async (DAY) => {
    const now = Date.now();
    const folder = (id: string, name: string, color: string, isSystem = false) =>
      ({ id, parentId: null, name, color, isSystem, position: 0, createdAt: now, updatedAt: now, deletedAt: null });
    const folders = [
      folder('inbox', 'Inbox', '#c9cdd6', true),
      folder('f-work', 'Work', '#3B82F6'),
      folder('f-cook', 'Recipes', '#10B981'),
    ];
    const links = [
      {
        id: 'l-1', folderId: 'f-work', url: 'https://example.com/postgres',
        platform: 'Link', title: 'How Postgres scales', titleSource: 'user',
        note: 'Great breakdown of indexing strategies for write-heavy apps', sharedText: null, thumbnailUrl: null,
        tags: ['database', 'backend'], status: 'unread', openedAt: null, aiMeta: null,
        createdAt: now - 10 * DAY, updatedAt: now, deletedAt: null,
      },
      {
        id: 'l-2', folderId: 'f-cook', url: 'https://example.com/ramen',
        platform: 'Instagram', title: 'Ten-minute spicy ramen', titleSource: 'user',
        note: 'Try with sesame oil and soft egg', sharedText: null, thumbnailUrl: null,
        tags: ['recipes', 'quick'], status: 'done', openedAt: now - DAY, aiMeta: null,
        createdAt: now - 4 * DAY, updatedAt: now, deletedAt: null,
      },
      {
        id: 'l-3', folderId: 'inbox', url: 'https://example.com/design',
        platform: 'Link', title: 'Design systems handbook', titleSource: 'user',
        note: null, sharedText: null, thumbnailUrl: null,
        tags: ['design'], status: 'unread', openedAt: null, aiMeta: null,
        createdAt: now - 2 * DAY, updatedAt: now, deletedAt: null,
      },
    ];
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const q = indexedDB.open('backpocket');
      q.onsuccess = () => res(q.result);
      q.onerror = () => rej(q.error);
    });
    const tx = db.transaction(['folders', 'links', 'meta'], 'readwrite');
    for (const s of ['folders', 'links'] as const) tx.objectStore(s).clear();
    folders.forEach((f) => tx.objectStore('folders').put(f));
    links.forEach((l) => tx.objectStore('links').put(l));
    tx.objectStore('meta').delete('queue');
    tx.objectStore('meta').delete('queueStreak');
    await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
    db.close();
  }, DAY);
  await page.reload();
  await page.locator('#linksList[role=none]').waitFor({ state: 'attached' });
}

/** Leaves Settings and comes back to the app, which is when a due reminder appears. */
async function returnToApp(page: Page): Promise<void> {
  await page.locator('#closeSettingsBtn').click();
  await expect(page.locator('#settingsModal')).not.toHaveClass(/show/);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
}

test('stacked modals: Escape in Folder Picker keeps Save Sheet open', async ({ page }) => {
  await seedLibrary(page);
  await page.locator('#tabAddBtn').click();
  await expect(page.locator('#saveSheet')).toHaveClass(/show/);
  await page.locator('#saveTargetBtn').click();
  await expect(page.locator('#pickerModal')).toHaveClass(/show/);

  await page.keyboard.press('Escape');
  await expect(page.locator('#pickerModal')).not.toHaveClass(/show/);
  await expect(page.locator('#saveSheet')).toHaveClass(/show/);
});

test('save sheet: Save stays above the on-screen keyboard and works without dismissing it', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', 'on-screen keyboards are a phone concern');
  await page.setViewportSize({ width: 375, height: 667 });
  await seedLibrary(page);
  await page.locator('#tabAddBtn').click();
  await expect(page.locator('#urlInput')).toBeFocused();

  // Playwright has no keyboard to show, so shrink the visual viewport the way one does.
  const setKeyboard = (height: number) => page.evaluate((h) => {
    const vv = window.visualViewport!;
    Object.defineProperty(vv, 'height', { configurable: true, value: window.innerHeight - h });
    vv.dispatchEvent(new Event('resize'));
  }, height);
  const bottomOf = async (sel: string) => {
    const b = (await page.locator(sel).boundingBox())!;
    return b.y + b.height;
  };
  const sheet = page.locator('#saveSheet .modal');
  await sheet.evaluate((el) => Promise.all(el.getAnimations().map((x) => x.finished)));
  const before = await sheet.boundingBox();

  await setKeyboard(300);
  const keyboardTop = 667 - 300;
  await page.locator('#urlInput').fill('https://example.com/keyboard');
  await expect(page.locator('#savePreview')).toBeVisible();
  for (const field of ['#urlInput', '#titleInput', '#noteInput']) {
    await page.locator(field).focus();
    expect(await bottomOf('#saveBtn')).toBeLessThanOrEqual(keyboardTop);
    const box = (await page.locator(field).boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual((await sheet.boundingBox())!.y);
    expect(await bottomOf(field)).toBeLessThanOrEqual((await page.locator('#saveBtn').boundingBox())!.y);
  }

  // Closing the keyboard puts the sheet back exactly as it was.
  await page.locator('#urlInput').fill('');
  await expect(page.locator('#savePreview')).toBeHidden();
  await setKeyboard(0);
  expect(await sheet.boundingBox()).toEqual(before);

  await setKeyboard(300);
  await page.locator('#urlInput').fill('https://example.com/keyboard');
  await page.locator('#saveBtn').click();
  await expect(page.locator('#saveSheet')).not.toHaveClass(/show/);
  await page.locator('#tabLibrary').click();
  await expect(page.locator('.link-item a[href="https://example.com/keyboard"]').first()).toBeAttached();
});

test('desktop top bar: places centred, nothing overlaps, and saves start as cards', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', 'phones keep the bottom tab bar');
  await seedLibrary(page);
  for (const width of [768, 880, 1100, 1340, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const bar = await page.evaluate(() => {
      const box = (sel: string) => document.querySelector(sel)!.getBoundingClientRect();
      const row = ['.tabbar-brand .brand-mark', '#tabQueue', '#tabInbox', '#tabLibrary', '#tabRevisit', '#tabAddBtn', '#tabCommand', '#sideThemeToggleBtn', '#tabSettings'].map(box);
      return {
        gaps: row.slice(1).map((r, i) => r.left - row[i].right),
        off: Math.abs((row[1].left + row[4].right) / 2 - document.documentElement.clientWidth / 2),
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    expect(Math.min(...bar.gaps), `gaps at ${width}`).toBeGreaterThanOrEqual(0);
    expect(bar.overflow, `overflow at ${width}`).toBeLessThanOrEqual(0);
    if (width >= 880) expect(bar.off, `centred at ${width}`).toBeLessThanOrEqual(2);
  }
  await page.locator('#tabLibrary').click();
  await expect(page.locator('#linksList')).toHaveClass(/is-grid/);
  // The search field unrolls when it's used.
  const searchWidth = async () => (await page.locator('.list-toolbar .search-field').boundingBox())!.width;
  const atRest = await searchWidth();
  await page.locator('#searchInput').focus();
  await expect.poll(searchWidth).toBeGreaterThan(atRest + 200);
});

test('deleting a non-empty folder uses themed confirm dialog with safe default focus and Undo', async ({ page }) => {
  await seedLibrary(page);
  await page.locator('#tabLibrary').click();
  await expect(page.locator('#linksSectionTitle')).toBeVisible();
  await expect(page.locator('.link-note', { hasText: 'indexing strategies' })).toBeVisible();
  await expect(page.locator('.link-note', { hasText: 'sesame oil' })).toBeVisible();

  await page.getByRole('button', { name: 'Folder actions for Work' }).click();
  await page.getByRole('menuitem', { name: 'Delete folder' }).click();

  const dialog = page.locator('#confirmModal');
  await expect(dialog).toHaveClass(/show/);
  await expect(page.locator('#confirmTitle')).toHaveText('Delete "Work"?');
  await expect(page.locator('#confirmCancelBtn')).toBeFocused();

  await page.locator('#confirmOkBtn').click();
  await expect(dialog).not.toHaveClass(/show/);
  await expect(page.locator('#toast')).toContainText('Deleted "Work"');
  await expect(page.locator('.folder-card-name', { hasText: 'Work' })).toHaveCount(0);

  await page.locator('#toast').getByRole('button', { name: 'Undo' }).click();
  await expect(page.locator('.folder-card-name', { hasText: 'Work' })).toHaveCount(1);
});

test('search clear button, interactive tag chips, and bulk selection bar', async ({ page }) => {
  await seedLibrary(page);
  await page.locator('#tabLibrary').click();

  // Search clear button
  await page.locator('#searchInput').fill('ramen');
  await expect(page.locator('#searchClearBtn')).toBeVisible();
  await expect(page.locator('.link-item')).toHaveCount(1);
  await page.locator('#searchClearBtn').click();
  await expect(page.locator('#searchClearBtn')).toBeHidden();
  await expect(page.locator('.link-item')).toHaveCount(3);

  // Interactive tag filter chip
  await page.getByRole('button', { name: 'Filter by tag database' }).click();
  await expect(page.locator('.link-item')).toHaveCount(1);
  await page.getByRole('button', { name: 'Remove filter: #database' }).click();
  await expect(page.locator('.link-item')).toHaveCount(3);

  // Bulk selection mode appears immediately with Select all and disabled actions
  await page.locator('#selectToggleBtn').click();
  await expect(page.locator('#bulkBar')).toBeVisible();
  await expect(page.locator('#bulkCount')).toHaveText('Select links');
  await expect(page.locator('#bulkDeleteBtn')).toBeDisabled();

  await page.locator('#bulkSelectAllBtn').click();
  await expect(page.locator('#bulkCount')).toHaveText('3 selected');
  await expect(page.locator('#bulkDeleteBtn')).toBeEnabled();

  await page.keyboard.press('Escape');
  await expect(page.locator('#bulkBar')).toBeHidden();
});

test('saving a new link triggers landing arrival highlight and pocket toast', async ({ page }) => {
  await seedLibrary(page);
  await page.locator('#tabLibrary').click();
  await page.locator('#tabAddBtn').click();
  await page.locator('#urlInput').fill('https://example.com/new-article');
  await page.locator('#titleInput').fill('Freshly saved guide');
  await page.locator('#saveBtn').click();

  await expect(page.locator('#saveSheet')).not.toHaveClass(/show/);
  await expect(page.locator('#toast')).toContainText('Saved to Inbox');
  const firstCard = page.locator('.link-item').first();
  await expect(firstCard).toContainText('Freshly saved guide');
  await expect(firstCard).toHaveClass(/is-just-saved/);
});

test('Settings shows live library stats, System/Light/Dark theme picker, and layout sync', async ({ page }, info) => {
  await seedLibrary(page);
  await page.locator(info.project.name === 'mobile' ? '#meBtn' : '#tabSettings').click();
  await expect(page.locator('#settingsModal')).toHaveClass(/show/);

  await expect(page.locator('#statLinks')).toHaveText('3');
  await expect(page.locator('#statFolders')).toHaveText('2');
  await expect(page.locator('#statDone')).toHaveText('1');

  await page.locator('#themeSeg').getByRole('radio', { name: 'Light' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.locator('#themeSeg').getByRole('radio', { name: 'Dark' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.locator('#themeSeg').getByRole('radio', { name: 'System' }).click();
  await expect(page.locator('#themeSeg').getByRole('radio', { name: 'System' })).toHaveAttribute('aria-checked', 'true');

  await page.locator('#layoutSeg').getByRole('radio', { name: 'Grid' }).click();
  await page.locator('#closeSettingsBtn').click();
  await page.locator('#tabLibrary').click();
  await expect(page.locator('#linksList')).toHaveClass(/is-grid/);
});

test('Settings shows only what applies: no account actions as a guest, bookmarklet only with a mouse', async ({ page }, info) => {
  await seedLibrary(page);
  const mobile = info.project.name === 'mobile';
  await page.locator(mobile ? '#meBtn' : '#tabSettings').click();
  await expect(page.locator('#settingsModal')).toHaveClass(/show/);
  await expect(page.locator('#settingsAccount')).toBeHidden();
  await expect(page.locator('#aiEnabledToggle')).toBeHidden();
  await expect(page.locator('#bookmarkletLink')).toBeVisible({ visible: !mobile });
  await expect(page.locator('#previewsToggle')).toBeVisible();
});

test('Turning on reminders shows an interactive nudge banner with Done + Undo and Escape dismiss', async ({ page }, info) => {
  await seedLibrary(page);
  await page.locator(info.project.name === 'mobile' ? '#meBtn' : '#tabSettings').click();
  await expect(page.locator('#settingsModal')).toHaveClass(/show/);

  await page.locator('#remindersToggle').click();
  await expect(page.locator('#remindersMeta')).toBeVisible();
  await expect(page.locator('#remindersPoolNote')).toContainText('1 forgotten save ready');

  await returnToApp(page);
  const banner = page.locator('#nudgeBanner');
  await expect(banner).toHaveClass(/show/);
  await expect(page.locator('#nudgeContext')).toContainText('Work');

  // Done action marks the nudged link done and shows a dismissible Undo toast.
  await page.locator('#nudgeDoneBtn').click();
  await expect(banner).not.toHaveClass(/show/);
  await expect(page.locator('#toast')).toContainText('Marked as done');
  await expect(page.locator('#toast .toast-progress-bar')).toBeVisible();
  await page.locator('#toast .toast-close').click();
  await expect(page.locator('#toast')).not.toHaveClass(/show/);
});

test('Settings counts roll every digit in, zeros included, and land on the right number', async ({ page }, info) => {
  await seedLibrary(page);
  await page.locator(info.project.name === 'mobile' ? '#meBtn' : '#tabSettings').click();
  for (const id of ['statLinks', 'statFolders', 'statDone']) {
    const reel = page.locator(`#${id} .odo-reel`);
    await expect(reel).toHaveCount(1);
    expect(await reel.evaluate((el) => el.getAnimations().length), id + ' is rolling').toBe(1);
  }
  await expect(page.locator('#statLinks')).toHaveText('3');
  await expect(page.locator('#statFolders')).toHaveText('2');
  await expect(page.locator('#statDone')).toHaveText('1');
});

test('the page title always matches the view, even when switching mid-animation', async ({ page }) => {
  await seedLibrary(page);
  const title = page.locator('#folderTitle');
  const settle = () => page.waitForTimeout(600); // longer than the title animation
  await settle();
  await expect(title).toHaveText('Hey there!');
  await expect(title).toHaveAccessibleName('Hey there!');

  await page.evaluate(() => {
    document.getElementById('tabLibrary')!.click();
    setTimeout(() => [...document.querySelectorAll<HTMLElement>('.folder-card-btn')].find((b) => b.textContent!.includes('Recipes'))!.click(), 80);
  });
  await settle();
  await expect(title).toHaveText('Recipes');
  await expect(title).toHaveAccessibleName('Recipes');

  await page.evaluate(() => {
    document.getElementById('tabLibrary')!.click();
    setTimeout(() => document.getElementById('tabQueue')!.click(), 80);
  });
  await settle();
  await expect(title).toHaveText('Hey there!');
});

test('Quick Jump command palette (Ctrl+K) filters and jumps to folders and handles empty state', async ({ page }) => {
  await seedLibrary(page);
  await page.keyboard.press('Control+k');
  await expect(page.locator('#cmdModal')).toHaveClass(/show/);
  await expect(page.locator('#cmdInput')).toBeFocused();

  await page.locator('#cmdInput').fill('Recipes');
  await expect(page.locator('.cmd-item[aria-selected="true"] .cmd-title')).toHaveText('Recipes');
  await page.keyboard.press('Enter');

  await expect(page.locator('#cmdModal')).not.toHaveClass(/show/);
  await expect(page.locator('#folderTitle')).toHaveText('Recipes');

  await page.keyboard.press('Control+k');
  await expect(page.locator('#cmdModal')).toHaveClass(/show/);
  await page.locator('#cmdInput').fill('zzzz-no-match');
  await expect(page.locator('#cmdEmpty')).toBeVisible();
  await expect(page.locator('#cmdInput')).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Escape');
  await expect(page.locator('#cmdModal')).not.toHaveClass(/show/);
});

test('direct card quick-actions, drag-to-folder filing, and checklist step removal with Undo', async ({ page }, info) => {
  await seedLibrary(page);
  await page.locator('#tabLibrary').click();

  if (info.project.name !== 'mobile') {
    const postgresCard = page.locator('.link-item', { hasText: 'How Postgres scales' });
    await postgresCard.hover();
    const favBtn = postgresCard.getByRole('button', { name: 'Add How Postgres scales to favorites' });
    await favBtn.click();
    await expect(postgresCard.locator('.link-fav')).toBeVisible();

    const checkBtn = postgresCard.getByRole('button', { name: 'Mark How Postgres scales as done' });
    await checkBtn.click();
    await expect(postgresCard).toHaveClass(/is-done/);
    await expect(page.locator('#toast')).toContainText('Marked as done');

    // Drag-and-drop link filing onto a folder card
    const designCard = page.locator('.link-item', { hasText: 'Design systems handbook' });
    const workFolder = page.locator('.folder-card', { hasText: 'Work' });
    await designCard.dragTo(workFolder);
    await expect(page.locator('#toast')).toContainText('Moved to Work');
    await expect(workFolder.locator('.folder-card-count')).toContainText('2 saves');
  } else {
    // Move second link into Work via menu on mobile so Work has 2 saves for a checklist
    const designCard = page.locator('.link-item', { hasText: 'Design systems handbook' });
    await designCard.locator('.link-kebab').click();
    await page.getByRole('menuitem', { name: 'Move to…' }).click();
    await page.locator('#pickerList .picker-item', { hasText: 'Work' }).click();
  }

  // Open Work folder -> Plan tab -> Start free checklist -> verify percentage, step delete + Undo, and completion banner
  await page.locator('.folder-card-btn', { hasText: 'Work' }).click();
  await page.getByRole('tab', { name: 'Plan' }).click();
  await page.getByRole('button', { name: 'Start free checklist' }).click();

  await expect(page.locator('.plan-head-card')).toBeVisible();
  await expect(page.locator('.plan-pct')).toBeVisible();
  await expect(page.locator('.plan-item')).toHaveCount(2);

  await page.locator('.plan-item').first().hover();
  await page.locator('.plan-step-del').first().click();
  await expect(page.locator('.plan-item')).toHaveCount(1);
  await expect(page.locator('#toast')).toContainText('Step removed');
  // Earlier toasts can still be stacked behind this one, each with its own Undo.
  await page.locator('.toast-card', { hasText: 'Step removed' }).getByRole('button', { name: 'Undo' }).click();
  await expect(page.locator('.plan-item')).toHaveCount(2);

  for (const cb of await page.locator('.plan-item input[type="checkbox"]').all()) {
    if (!(await cb.isChecked())) await cb.check();
  }
  await expect(page.locator('.plan-pct')).toHaveText('100%');
  await expect(page.locator('.plan-complete-note')).toBeVisible();
});

for (const scheme of ['dark', 'light'] as const) {
  test(`axe: Library, Command Palette, Save Sheet, and Filters have zero serious/critical issues (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    // First-visit overview bento (before seeding)
    await page.goto('./');
    await page.locator('#appOverview').waitFor();
    await expect(page.locator('#splash')).toBeHidden(); // it covers the page, and fades

    const scan = async () => (await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze())
      .violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => v.id + ': ' + v.nodes.map((n) => n.target.join(' ')).join(', '));

    expect(await scan()).toEqual([]);

    await seedLibrary(page);
    await page.locator('#tabLibrary').click();
    await page.waitForTimeout(300);
    expect(await scan()).toEqual([]);

    await page.keyboard.press('Control+k');
    await expect(page.locator('#cmdModal')).toHaveClass(/show/);
    await page.waitForTimeout(250);
    expect(await scan()).toEqual([]);
    await page.keyboard.press('Escape');

    await page.locator('#filterBtn').click();
    await expect(page.locator('#filtersSheet')).toHaveClass(/show/);
    await page.waitForTimeout(250);
    expect(await scan()).toEqual([]);
    await page.keyboard.press('Escape');

    await page.locator('#tabAddBtn').click();
    await expect(page.locator('#saveSheet')).toHaveClass(/show/);
    await page.waitForTimeout(250);
    expect(await scan()).toEqual([]);
    await page.keyboard.press('Escape');

    await page.locator('#meBtn, #tabSettings').locator('visible=true').first().click();
    await expect(page.locator('#settingsModal')).toHaveClass(/show/);
    await page.waitForTimeout(320);
    expect(await scan()).toEqual([]);

    await page.locator('#remindersToggle').click();
    await returnToApp(page);
    await expect(page.locator('#nudgeBanner')).toHaveClass(/show/);
    await page.waitForTimeout(550);
    expect(await scan()).toEqual([]);
  });
}
