import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const access = vi.hoisted(() => ({ refreshAiAccess: vi.fn(async () => {}), onStorageChange: vi.fn() }));
const session = vi.hoisted(() => ({ user: { id: 'ann' } as unknown }));
vi.mock('./access', () => access);
vi.mock('../cloud/auth', () => ({ currentUser: () => session.user }));
const { recheckAccess } = await import('./recheck');

let stop: () => void;
let visible = 'visible';
Object.defineProperty(document, 'visibilityState', { get: () => visible });
const show = (v: string) => { visible = v; document.dispatchEvent(new Event('visibilitychange')); };

beforeEach(() => { vi.useFakeTimers(); access.refreshAiAccess.mockClear(); visible = 'visible'; stop = recheckAccess(); });
afterEach(() => { stop(); vi.useRealTimers(); });

it('a quick return is checked a little later, once', () => {
  vi.advanceTimersByTime(20_000);
  show('hidden'); show('visible'); show('hidden'); show('visible');
  expect(access.refreshAiAccess).not.toHaveBeenCalled();
  vi.advanceTimersByTime(40_000);
  expect(access.refreshAiAccess).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(300_000);
  expect(access.refreshAiAccess).toHaveBeenCalledTimes(1);
});

it('a later return is checked at once, and coming online always is', () => {
  vi.advanceTimersByTime(61_000);
  show('visible');
  expect(access.refreshAiAccess).toHaveBeenCalledTimes(1);
  window.dispatchEvent(new Event('online'));
  expect(access.refreshAiAccess).toHaveBeenCalledTimes(2);
});

it('passes on what another tab stored', () => {
  window.dispatchEvent(new StorageEvent('storage', { key: 'k' }));
  expect(access.onStorageChange).toHaveBeenCalledWith('k');
});
