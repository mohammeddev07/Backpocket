import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page } from '@playwright/test';
import { existingUser, saveSheet, stored, tab, test, type Save } from './app';

// What must not change. Generated inputs went through the released app and the results are in
// golden/. The seed is fixed, so every run repeats the same inputs. A difference is a behaviour
// change: fix the code, or if the change is wanted, record again with RECORD=1 and review the diff.

const NOW = Date.UTC(2026, 11, 23, 12); // a Wednesday, so "last week" always means the same days
const DAY = 86_400_000;

function recorded<T>(name: string, today: T): T {
  const file = join(import.meta.dirname, 'golden', name);
  if (process.env.RECORD) writeFileSync(file, JSON.stringify(today, null, 1) + '\n');
  if (!existsSync(file)) throw new Error(`golden/${name} is missing. Restore it from git; don't record it from changed code.`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** Small seeded random generator (mulberry32). */
function dice(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)], chance: (p: number) => next() < p };
}

test.beforeEach(({ page }) => page.clock.setFixedTime(NOW));

// Covers finding the link in what an app shares, spotting duplicates, platform, title and caption.
test('60 generated shares fill in and save exactly as today', async ({ page, context, site }) => {
  const d = dice(1);
  const link = () => {
    const id = d.pick(['dQw4w9WgXcQ', 'C8abcDEF12_', '7301234567890123456']);
    const base = d.pick([
      `https://www.youtube.com/watch?v=${id}`, `https://youtu.be/${id}`, `https://m.youtube.com/shorts/${id}`,
      `https://www.instagram.com/reel/${id}/`, `https://www.tiktok.com/@cook/video/${id}`, `https://vm.tiktok.com/${id}/`,
      `https://twitter.com/dev/status/${id}`, `https://x.com/dev/status/${id}`, `https://www.facebook.com/watch/?v=${id}`,
      `HTTPS://Example.COM/a-quiet-place/`, 'https://example.com/a-quiet-place?b=2&a=1', 'https://en.wikipedia.org/wiki/Pocket_(clothing)',
      'https://example.com/caf\u00e9/\u6599\u7406', 'http://example.com:8080/x#part-2',
    ]);
    const extra = d.pick(['', '', 'utm_source=ig&utm_medium=social', 'igsh=abc123', 'si=XyZ', 's=20&t=abc', 'fbclid=1']);
    return extra ? base.replace(/(#.*)?$/, (hash) => (base.includes('?') ? '&' : '?') + extra + hash) : base;
  };
  const share = (): Record<string, string> => {
    const l = link();
    return d.pick<() => Record<string, string>>([
      () => ({ text: l }), () => ({ url: l }), () => ({ title: 'Lemon & orzo \u{1F34B}', url: l }), () => ({ title: l, text: l }),
      () => ({ text: `Check this out: ${l}.` }), () => ({ text: `So good (${l}), save it!`, title: 'From a friend' }),
      () => ({ text: `First ${l}\nthen ${link()}` }), () => ({ url: `Caption 100% + ${l}` }), () => ({ text: 'no link here', title: 'Oops' }),
      () => ({ text: 'javascript:alert(1)' }),
    ])();
  };
  await existingUser(page, site, [], NOW);

  const seen: unknown[] = [];
  for (let i = 0; i < 60; i++) {
    const shared = share();
    await page.goto(site.url + '?' + new URLSearchParams(shared));
    const sheet = saveSheet(page);
    await expect(sheet).toBeVisible();
    const linkField = sheet.getByLabel('Link', { exact: true });
    await expect(linkField.or(sheet.getByRole('alert')).first()).toBeVisible();
    const filled = { link: await linkField.inputValue(), title: await sheet.getByLabel('Title').inputValue() };
    const save = sheet.getByRole('button', { name: 'Save to Backpocket' });
    await save.click();
    // One of three things happens: saved, "already saved", or no link found.
    const already = sheet.getByText(/Already saved in/);
    const error = sheet.getByRole('alert').filter({ hasText: /\S/ });
    await expect.poll(async () => !(await sheet.isVisible()) || (await already.isVisible()) || (await error.count()) > 0).toBe(true);
    const result = !(await sheet.isVisible()) ? 'saved' : (await already.isVisible()) ? 'already saved' : 'no link';
    seen.push({ shared, ...filled, result });
  }
  const now = { seen, stored: await stored(context, site) };
  expect(now).toEqual(recorded('shares.json', now));
});

// Covers matching, "last week" and "tiktok" style words, folder and tag matches, and sort order.
test('80 generated searches show the same saves in the same order as today', async ({ page, site }) => {
  const d = dice(2);
  const words = ['Pasta', 'pasta night', 'Caf\u00e9', 'Postgres', 'Zebra', 'apple pie', '10 tips', '9 tips', '\u6599\u7406', "Don't panic"];
  const sites = [['Link', 'https://example.com/'], ['YouTube', 'https://www.youtube.com/watch?v='], ['TikTok', 'https://www.tiktok.com/@a/video/']];
  const saves: Save[] = Array.from({ length: 40 }, (_, i) => ({
    ...(([platform, url]) => ({ platform, url: url + i }))(d.pick(sites)),
    title: `${d.pick(words)} ${i}`, folder: d.pick(['Inbox', 'Work', 'Recipes']), tags: d.chance(0.5) ? [d.pick(['quick', 'sql'])] : [],
    note: d.chance(0.3) ? d.pick(['with sesame oil', 'read before Monday']) : undefined, done: d.chance(0.3),
    createdAt: NOW - Math.floor(i * 1.7 * DAY) - i,
  }));
  const queries = Array.from({ length: 80 }, () => ({
    sort: d.pick(['newest', 'oldest', 'title', 'platform']),
    query: [d.pick(['', ...words, 'pas', 'CAFE', '#quick', 'sql', 'work', 'recipes', 'sesame', 'nothing-has-this']),
      d.chance(0.4) ? d.pick(['yesterday', 'last week', 'this month', 'past 10 days', 'tiktok', 'youtube']) : ''].join(' ').trim(),
  }));
  await existingUser(page, site, saves, NOW);
  await page.setViewportSize({ width: 1440, height: 9000 }); // everything fits, so drawing only visible rows is fine
  await page.goto(site.url);
  await tab(page, 'Library').click();
  const results = () => page.getByRole('main').getByRole('listitem').getByRole('link').allInnerTexts();
  await expect.poll(results).toHaveLength(40);

  const show = async ({ sort, query }: (typeof queries)[number]) => {
    await page.getByRole('combobox', { name: 'Sort' }).selectOption(sort);
    await page.getByRole('searchbox', { name: 'Search' }).fill(query);
  };
  const now: Array<{ sort: string; query: string; shown: string[] }> = [];
  if (process.env.RECORD) for (const q of queries) { await show(q); await page.waitForTimeout(100); now.push({ ...q, shown: await results() }); }
  const want = recorded('searches.json', now);
  expect(want.map(({ sort, query }) => ({ sort, query }))).toEqual(queries);
  for (const q of want) {
    await show(q);
    await expect.poll(results, `"${q.query}" sorted by ${q.sort}`).toEqual(q.shown);
  }
});

// Covers the three file types people may be holding: today's backup, one from the first version,
// and a browser's bookmarks. Includes broken rows, deleted rows and things that aren't web links.
test('Generated backups and bookmark files import exactly as today', async ({ page, context, site }) => {
  const d = dice(3);
  const names = ['Work', 'Recipes <3', 'Caf\u00e9 & bar', '\u6599\u7406', 'Work'];
  const title = () => d.pick(['Plain', 'Tom & "Jerry"', '<b>bold</b>', '\u{1F34B} orzo', '']);
  const url = (i: number) => d.pick([`https://example.com/p/${i}`, `https://youtu.be/v${i}?si=x`, 'https://example.com/same?utm_source=a', 'javascript:void(0)', `http://example.com/caf\u00e9?q=a b&i=${i}`]);
  const time = (i: number) => NOW - i * DAY;

  const backup = {
    app: 'backpocket', schemaVersion: 2, exportedAt: new Date(NOW).toISOString(), plans: [],
    folders: [{ id: 'in', name: 'Inbox', parentId: null, isSystem: true }, ...names.map((name, i) => ({
      id: 'f' + i, name, parentId: i > 2 ? 'f' + (i - 2) : null, position: i, createdAt: time(i), deletedAt: i === 2 ? NOW : null,
    }))],
    links: Array.from({ length: 40 }, (_, i) => ({
      id: 'l' + i, url: url(i), title: title() || null, folderId: d.pick(['in', 'f0', 'f1', 'f2', 'f3', 'f4', 'gone']),
      ...(d.chance(0.8) ? { createdAt: time(i), tags: ['t' + (i % 3)], note: d.pick([null, 'line one\nline two']), status: d.pick(['done', 'unread']), favorite: d.chance(0.3), sharedText: d.pick([null, 'caption']) } : {}),
      deletedAt: d.chance(0.1) ? NOW : null,
    })),
  };
  const first = {
    schemaVersion: 1,
    folders: [{ id: 'root', name: 'All saves', parentId: null }, ...names.map((name, i) => ({ id: 'f' + i, name, parentId: i > 2 ? 'f' + (i - 2) : 'root' }))],
    links: Array.from({ length: 20 }, (_, i) => ({ id: 'l' + i, url: url(i), note: title(), folderId: d.pick(['root', 'f0', 'f3', 'f4']), tags: d.pick([null, ['old']]), savedAt: d.pick([time(i), undefined]) })),
  };
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const bookmark = (i: number) => `<DT><A HREF="${esc(url(i))}" ADD_DATE="${d.pick([time(i) / 1000, time(i), 0, ''])}">${esc(title())}</A>\n`;
  const html = '<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<DL><p>\n' + names.map((n, i) =>
    `<DT><H3>${esc(n)}</H3>\n<DL><p>\n${bookmark(i)}${bookmark(i + 10)}<DT><H3>Inner</H3>\n<DL><p>\n${bookmark(i + 20)}</DL><p>\n</DL><p>\n`).join('') + bookmark(30) + '</DL><p>\n';

  await existingUser(page, site, [{ url: 'https://example.com/same', title: 'Already here' }, { url: 'https://example.com/work', title: 'At work', folder: 'Work' }], NOW);
  await page.goto(site.url);
  const now: Record<string, unknown> = {};
  for (const [name, content] of [['backup.json', JSON.stringify(backup)], ['first-version.json', JSON.stringify(first)], ['bookmarks.html', html]]) {
    await merge(page, name, content);
    now['after ' + name] = await stored(context, site);
  }
  expect(now).toEqual(recorded('imports.json', now));
});

async function merge(page: Page, name: string, content: string): Promise<void> {
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Backup & import' }).click();
  await page.getByLabel('Import a file').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(content) });
  await page.getByRole('button', { name: 'Merge' }).click();
  await expect(page.getByText(/Merged \d+ links/).first()).toBeVisible();
}
