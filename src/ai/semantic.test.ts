import { beforeEach, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ server: vi.fn(), limit: vi.fn(), extra: vi.fn(), toast: vi.fn() }));
const view = vi.hoisted(() => ({ query: 'noodles' }));
const state = vi.hoisted(() => ({ ready: true }));
vi.mock('./access', () => ({ aiReady: () => state.ready, onAiModeChange: () => {} }));
vi.mock('./client', () => ({
  AiError: class extends Error { constructor(public code: string, m: string, _r?: number, public limit?: object) { super(m); } },
  aiErrorMessage: () => 'slow down', serverCall: calls.server,
}));
vi.mock('./serverSort', () => ({ showLimit: calls.limit }));
vi.mock('../ui/list', () => ({ setExtraResults: calls.extra }));
vi.mock('../ui/toast', () => ({ showToast: calls.toast }));
vi.mock('../ui/view', () => ({ renderMain: () => {}, view }));
document.body.innerHTML = '<button id="askBtn"></button>';
const { AiError } = await import('./client');
const { askSemantic, clearSemanticCache } = await import('./semantic');
const LIMIT = { scope: 'service' as const, resetAt: '2026-12-26T00:00:00Z' };

beforeEach(() => { vi.clearAllMocks(); clearSemanticCache(); state.ready = true; });

it('adds the server\'s hits', async () => {
  calls.server.mockResolvedValue({ hits: [{ id: 'a', similarity: 0.9 }] });
  await askSemantic();
  expect(calls.extra).toHaveBeenCalledWith({ query: 'noodles', ids: ['a'] });
});

it('at the limit says so every time and leaves the keyword results', async () => {
  calls.server.mockRejectedValue(new AiError('limit', 'l', undefined, LIMIT));
  await askSemantic();
  await askSemantic();
  expect(calls.limit.mock.calls).toEqual([[{ ...LIMIT, saving: false }], [{ ...LIMIT, saving: false }]]);
  expect(calls.extra).not.toHaveBeenCalled();
});

it('stays quiet when the server is down, and sends nothing without permission', async () => {
  calls.server.mockRejectedValue(new AiError('failed', 'down'));
  await askSemantic();
  expect(calls.limit).not.toHaveBeenCalled();
  expect(calls.toast).not.toHaveBeenCalled();
  calls.server.mockClear();
  state.ready = false;
  await askSemantic();
  expect(calls.server).not.toHaveBeenCalled();
});
