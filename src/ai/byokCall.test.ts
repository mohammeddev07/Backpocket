import { beforeEach, expect, it, vi } from 'vitest';

// byokCall asks for permission itself, right before anything goes to Google.
const state = vi.hoisted(() => ({ ready: true, own: true, user: { id: 'ann' } }));
const generateJson = vi.hoisted(() => vi.fn(async () => { throw new Error('sent'); }));
vi.mock('../cloud/auth', () => ({ currentUser: () => state.user }));
vi.mock('../cloud/supabase', () => ({ getSupabase: vi.fn() }));
vi.mock('../data/store', () => ({ store: {} }));
vi.mock('./access', () => ({ aiReady: () => state.ready, ownKeyReady: () => state.own }));
vi.mock('./client', () => ({ AiError: class extends Error { constructor(public code: string, m: string) { super(m); } } }));
vi.mock('@shared/gemini.ts', async (original) => ({ ...(await original<object>()), generateJson }));
const { byokCall, setByokKey } = await import('./byok');

const nudge = () => byokCall('nudge', { input: { title: 't', platform: 'p', days: 1, folder: 'f', domain: 'd' } as never });
const recap = () => byokCall('recap', { input: { count: 0, links: [] } as never });

beforeEach(() => {
  localStorage.clear();
  setByokKey('AIzaSyA123456789012345678901234');
  Object.assign(state, { ready: true, own: true, user: { id: 'ann' } });
  generateJson.mockClear();
});

it('sends with permission', async () => {
  await expect(nudge()).rejects.toThrow('sent');
  await expect(recap()).rejects.toThrow('sent');
});

it('sends nothing when the key may not be used', async () => {
  state.own = false;
  await expect(nudge()).rejects.toMatchObject({ code: 'unavailable' });
  expect(generateJson).not.toHaveBeenCalled();
});

it('sorting and the recap need the agreement too; nudges don\'t', async () => {
  state.ready = false;
  await expect(recap()).rejects.toMatchObject({ code: 'unavailable' });
  expect(generateJson).not.toHaveBeenCalled();
  await expect(nudge()).rejects.toThrow('sent');
});

it('sends nothing if the account changed since the call was made', async () => {
  const call = nudge();
  state.user = { id: 'bob' };
  await expect(call).rejects.toMatchObject({ code: 'unavailable' });
  expect(generateJson).not.toHaveBeenCalled();
});
