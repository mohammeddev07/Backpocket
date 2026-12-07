import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

// End-to-end checks for BYOK-first AI setup, diagnostics, deterministic NL search,
// free manual folder checklists, and Plan -> Daily Queue focus.

const DAY = 86_400_000;

async function seed(page: Page): Promise<void> {
  await page.goto('./');
  await page.locator('.queue').waitFor();
  await page.evaluate(async (DAY) => {
    const now = Date.now();
    const folder = (id: string, name: string, color: string, isSystem = false) =>
      ({ id, parentId: null, name, color, isSystem, position: 0, createdAt: now, updatedAt: now, deletedAt: null });
    const folders = [
      folder('inbox', 'Inbox', '#c9cdd6', true),
      folder('f-cook', 'Recipes', '#10B981'),
    ];
    const links = [
      {
        id: 'l-1', folderId: 'f-cook', url: 'https://instagram.com/reel/abc',
        platform: 'Instagram', title: 'Crispy chili oil noodles', titleSource: 'user',
        note: null, sharedText: null, thumbnailUrl: null,
        tags: ['noodles'], status: 'unread', openedAt: null, aiMeta: null,
        createdAt: now - 2 * DAY, updatedAt: now, deletedAt: null,
      },
      {
        id: 'l-2', folderId: 'f-cook', url: 'https://www.youtube.com/watch?v=xyz',
        platform: 'YouTube', title: 'Knife skills 101', titleSource: 'user',
        note: null, sharedText: null, thumbnailUrl: null,
        tags: ['basics'], status: 'unread', openedAt: null, aiMeta: null,
        createdAt: now - 15 * DAY, updatedAt: now, deletedAt: null,
      },
    ];
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const q = indexedDB.open('backpocket');
      q.onsuccess = () => res(q.result);
      q.onerror = () => rej(q.error);
    });
    const tx = db.transaction(['folders', 'links', 'plans', 'meta'], 'readwrite');
    for (const s of ['folders', 'links', 'plans'] as const) tx.objectStore(s).clear();
    folders.forEach((f) => tx.objectStore('folders').put(f));
    links.forEach((l) => tx.objectStore('links').put(l));
    tx.objectStore('meta').delete('queue');
    tx.objectStore('meta').delete('queueStreak');
    tx.objectStore('meta').delete('queueActivePlan');
    await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
    db.close();
  }, DAY);
  await page.reload();
  await page.locator('.queue').waitFor();
}

test('guest BYOK onboarding, live key diagnostics, and zero calls to shared AI function', async ({ page }, info) => {
  let sharedAiCalls = 0;
  await page.route('**/functions/v1/ai', async (route) => {
    sharedAiCalls++;
    await route.abort();
  });

  await page.route('https://generativelanguage.googleapis.com/v1beta/models/*', async (route) => {
    const key = route.request().headers()['x-goog-api-key'];
    if (key === 'AIzaSyBADKEY00000000000000000000') {
      await route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ error: { status: 'INVALID_ARGUMENT', message: 'API_KEY_INVALID' } }),
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ name: 'models/ok' }) });
  });

  await seed(page);
  await page.locator(info.project.name === 'mobile' ? '#meBtn' : '#tabSettings').click();
  await expect(page.locator('#settingsModal')).toHaveClass(/show/);
  await expect(page.locator('#aiStatusTitle')).toHaveText('AI is off · Free local tools active');

  await page.getByRole('button', { name: 'Connect free Gemini key' }).click();
  await expect(page.locator('#byokModal')).toHaveClass(/show/);

  // Invalid key gives clear diagnostic message
  await page.locator('#byokInput').fill('AIzaSyBADKEY00000000000000000000');
  await page.locator('#byokSaveBtn').click();
  await expect(page.locator('#byokError')).toContainText('Google rejected this key');

  // Valid key verifies and turns BYOK on
  await page.locator('#byokInput').fill('AIzaSyGOODKEY0000000000000000000');
  await page.locator('#byokSaveBtn').click();
  await expect(page.locator('#byokModal')).not.toHaveClass(/show/);
  await expect(page.locator('#aiStatusTitle')).toHaveText('Connected · Your Gemini key');

  // Test connection reports verified status
  await page.getByRole('button', { name: 'Test connection' }).click();
  await expect(page.locator('#aiTestResult')).toContainText('Connected in');
  expect(sharedAiCalls).toBe(0);
});

test('deterministic NL search and free manual checklist pinned to Daily Queue', async ({ page }) => {
  await seed(page);
  await page.locator('#tabLibrary').click();

  // Natural-language local search without AI
  await page.locator('#searchInput').fill('ig past 5 days');
  await expect(page.locator('.link-item')).toHaveCount(1);
  await expect(page.locator('.link-item').first()).toContainText('Crispy chili oil noodles');
  await page.locator('#searchClearBtn').click();

  // Open Recipes folder -> Plan tab -> create free checklist -> focus in Daily Queue
  await page.locator('.folder-card-btn', { hasText: 'Recipes' }).click();
  await page.getByRole('tab', { name: 'Plan' }).click();
  await page.getByRole('button', { name: 'Start free checklist' }).click();
  await expect(page.locator('#planTitle')).toHaveText('Recipes checklist');

  await page.getByRole('button', { name: 'Focus in Daily Queue' }).click();
  await page.locator('#tabQueue').click();
  await expect(page.locator('.queue-focus .queue-why')).toContainText('Recipes checklist · Step 1 of 2');
});

for (const scheme of ['dark', 'light'] as const) {
  test(`axe: BYOK modal and Settings AI section have zero serious/critical issues (${scheme})`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: scheme });
    await seed(page);
    await page.locator(info.project.name === 'mobile' ? '#meBtn' : '#tabSettings').click();
    await expect(page.locator('#settingsModal')).toHaveClass(/show/);
    await page.getByRole('button', { name: 'Connect free Gemini key' }).click();
    await expect(page.locator('#byokModal')).toHaveClass(/show/);
    await page.waitForTimeout(250);
    const violations = (await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze())
      .violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => v.id + ': ' + v.nodes.map((n) => n.target.join(' ')).join(', '));
    expect(violations).toEqual([]);
  });
}
