import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join } from 'node:path';
import { test as base, type BrowserContext, type Page } from '@playwright/test';

// Everything the tests know about the app that isn't in the test itself. They find things by
// the names a person sees or hears, never by ids or classes, and read saves through the
// app's own "Download backup", never from its storage.

// ---- The site ----

const BUILD = join(import.meta.dirname, '.build');
const TYPES: Record<string, string> = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webmanifest': 'application/manifest+json',
};

/** Serves the build, and can fail the ways a real connection does. */
export class Site {
  /** 'stalled': connects, then never answers. A train tunnel or a hotel login page. */
  network: 'ok' | 'stalled' = 'ok';
  /** Set to publish a new release: its page has this as the title. */
  releaseTitle: string | null = null;
  url = '';
  private server: Server = createServer((req, res) => {
    if (this.network === 'stalled') return;
    const path = new URL(req.url!, 'http://site').pathname.replace(/^\/Backpocket\//, '/');
    const file = join(BUILD, path === '/' ? 'index.html' : path);
    if (path === '/blank') return void res.writeHead(200, { 'content-type': 'text/html' }).end();
    if (!existsSync(file)) return void res.writeHead(404).end();
    let body: string | Buffer = readFileSync(file);
    if (this.releaseTitle && (path === '/' || path === '/index.html')) {
      body = body.toString().replace(/<title>.*?<\/title>/, `<title>${this.releaseTitle}</title>`);
    }
    if (this.releaseTitle && path === '/sw.js') body = `${body}\n// ${this.releaseTitle}`;
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(body);
  });
  async start(): Promise<void> {
    await new Promise<void>((done) => this.server.listen(0, done));
    this.url = `http://localhost:${(this.server.address() as AddressInfo).port}/Backpocket/`;
  }
  /** Switches the server off: every request fails at once, like flight mode. */
  stop(): void { this.server.closeAllConnections(); this.server.close(); }
}

export const test = base.extend<{ site: Site }>({
  // Nothing outside this machine is ever contacted.
  context: async ({ context }, use) => {
    await context.route((url) => url.hostname !== 'localhost', (route) => route.abort());
    await use(context);
  },
  // Needs `context` only so that it stops first: a browser won't close while a request hangs.
  site: async ({ context: _ }, use) => {
    const site = new Site();
    await site.start();
    await use(site);
    site.stop();
  },
});

// ---- Someone who already uses Backpocket ----

export interface Save { url: string; title: string | null; folder?: string; note?: string; tags?: string[]; done?: boolean; createdAt?: number; platform?: string }

const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');

/**
 * Leaves the browser as today's released app leaves it, before the new one first opens. So
 * every test also checks that existing saves survive the change. Never update this format.
 */
export async function existingUser(page: Page, site: Site, saves: Save[], now = Date.now()): Promise<void> {
  const names = ['Inbox', ...new Set(saves.map((s) => s.folder ?? 'Inbox').filter((f) => f !== 'Inbox'))];
  const folders = names.map((name, i) => ({
    id: uuid(i + 1), parentId: null, name, color: '#3B82F6', isSystem: i === 0, position: i, createdAt: now, updatedAt: now, deletedAt: null,
  }));
  const links = saves.map((s, i) => ({
    id: uuid(1000 + i), folderId: uuid(names.indexOf(s.folder ?? 'Inbox') + 1), url: s.url, platform: s.platform ?? 'Link', title: s.title,
    titleSource: s.title ? 'user' : null, note: s.note ?? null, sharedText: null, thumbnailUrl: null, tags: s.tags ?? [],
    status: s.done ? 'done' : 'unread', openedAt: null, aiMeta: null, createdAt: s.createdAt ?? now - i * 60_000, updatedAt: now, deletedAt: null,
  }));
  await page.goto(site.url + 'blank');
  await page.evaluate(async ({ folders, links, now }) => {
    const db = await new Promise<IDBDatabase>((done, fail) => {
      const open = indexedDB.open('backpocket', 2);
      open.onupgradeneeded = () => {
        for (const s of ['folders', 'links', 'plans', 'vectors']) open.result.createObjectStore(s, { keyPath: 'id' });
        open.result.createObjectStore('outbox', { keyPath: 'key' });
        open.result.createObjectStore('meta');
      };
      open.onsuccess = () => done(open.result);
      open.onerror = () => fail(open.error);
    });
    const tx = db.transaction(['folders', 'links', 'meta'], 'readwrite');
    folders.forEach((f) => tx.objectStore('folders').put(f));
    links.forEach((l) => tx.objectStore('links').put(l));
    tx.objectStore('meta').put(now, 'v1MigratedAt');
    tx.objectStore('meta').put(3, 'schemaVersion');
    await new Promise((done) => { tx.oncomplete = done; });
    db.close();
  }, { folders, links, now });
}

/** `count` saves titled "Save number 0" (newest) and up, spread over Inbox, Work and Recipes. */
export const numberedSaves = (count: number): Save[] => Array.from({ length: count }, (_, i) => ({
  url: `https://example.com/post/${i}`, title: `Save number ${i}`, folder: ['Inbox', 'Work', 'Recipes'][i % 3], tags: ['tag' + (i % 9)],
}));

// ---- Finding things ----

export const tab = (page: Page, name: string) => page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name });
export const save = (page: Page, title: string) => page.getByRole('main').getByRole('link', { name: title, exact: true });
export const card = (page: Page, title: string) => page.getByRole('main').getByRole('listitem').filter({ has: page.getByRole('link', { name: title, exact: true }) });
export const saveSheet = (page: Page) => page.getByRole('dialog', { name: 'Save to Backpocket' });

/** Picks from a save's own menu, which every layout has. */
export async function choose(page: Page, title: string, item: string): Promise<void> {
  await page.getByRole('button', { name: 'More actions for ' + title, exact: true }).click();
  await page.getByRole('menuitem', { name: item }).click();
}

// ---- Reading what is really stored ----

interface BackupRow { id: string; name: string; parentId: string | null; isSystem: boolean }
export interface StoredSave { url: string; title: string | null; note: string | null; folder: string; tags: string[]; done: boolean; favorite: boolean; caption: string | null; platform: string; savedAt: string }

/** Everything the app has stored, from a fresh page's backup file. No ids, sorted by link. */
export async function stored(context: BrowserContext, site: Site): Promise<StoredSave[]> {
  const page = await context.newPage();
  await page.goto(site.url);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Backup & import' }).click();
  const [file] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download backup (.json)' }).click()]);
  const backup = JSON.parse(readFileSync(await file.path(), 'utf8'));
  await page.close();
  const folders = new Map<string, BackupRow>(backup.folders.map((f: BackupRow) => [f.id, f]));
  const path = (id: string | null): string => {
    const f = id ? folders.get(id) : undefined;
    if (!f) return id ? '(missing folder)' : '';
    return f.parentId ? path(f.parentId) + ' > ' + f.name : f.name;
  };
  const rows: StoredSave[] = backup.links.map((l: Record<string, any>) => ({
    url: l.url, title: l.title, note: l.note, folder: path(l.folderId), tags: l.tags, done: l.status === 'done',
    favorite: !!l.favorite, caption: l.sharedText, platform: l.platform, savedAt: new Date(l.createdAt).toISOString(),
  }));
  const key = (r: StoredSave) => JSON.stringify([r.url, r.folder, r.title, r.savedAt]);
  return rows.sort((a, b) => (key(a) < key(b) ? -1 : 1));
}
