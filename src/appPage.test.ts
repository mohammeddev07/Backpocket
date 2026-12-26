import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { appPage, PAGE_WAIT_MS, plainPage } from './appPage';

const page = (text: string) => new Response(text);
const after = <T>(ms: number, value: T) => new Promise<T>((r) => { setTimeout(() => r(value), ms); });
const never = new Promise<Response>(() => {});
const store = vi.fn();
/** What was served, and after how long. */
async function serve(network: Promise<Response>, cached?: string) {
  const start = Date.now();
  const served = appPage(network, async () => (cached ? page(cached) : undefined), store).then(async (r) => [await r.text(), Date.now() - start]);
  await vi.advanceTimersByTimeAsync(60_000);
  return served;
}

beforeEach(() => { vi.useFakeTimers(); store.mockClear(); });
afterEach(() => { vi.useRealTimers(); });

it('serves the newest page when the network answers in time', async () => {
  expect(await serve(after(PAGE_WAIT_MS - 1, page('new')), 'stored')).toEqual(['new', PAGE_WAIT_MS - 1]);
});

it('serves the stored page when the network is dead, slow or off', async () => {
  expect(await serve(never, 'stored')).toEqual(['stored', PAGE_WAIT_MS]);
  expect(await serve(after(PAGE_WAIT_MS + 5000, page('new')), 'stored')).toEqual(['stored', PAGE_WAIT_MS]);
  expect(await serve(Promise.reject(new TypeError('offline')), 'stored')).toEqual(['stored', 0]);
});

it('keeps waiting for a slow network when nothing is stored', async () => {
  expect(await serve(after(20_000, page('new')))).toEqual(['new', 20_000]);
});

it('fails when the network does and nothing is stored', async () => {
  const served = appPage(Promise.reject(new TypeError('offline')), async () => undefined, store);
  expect((await served).type).toBe('error');
});

// A new release's page needs its own scripts. Stored next to the old ones, it would open blank offline.
it('stores a page only when none is stored', async () => {
  await serve(after(5, page('new')), 'stored');
  expect(store).not.toHaveBeenCalled();
  await serve(after(5, page('new')));
  expect(store).toHaveBeenCalledTimes(1);
  await serve(after(5, new Response('broken', { status: 500 })));
  expect(store).toHaveBeenCalledTimes(1);
});

// Cloudflare Pages answers /index.html with a redirect to /. Browsers refuse such a stored answer for a page.
it('serves a stored page that came through a redirect as a plain one', async () => {
  const stored = new Response('stored', { headers: { 'content-type': 'text/html' } });
  Object.defineProperty(stored, 'redirected', { value: true });
  const served = plainPage(stored);
  expect(served.redirected).toBe(false);
  expect(served.headers.get('content-type')).toBe('text/html');
  expect(await served.text()).toBe('stored');
});
