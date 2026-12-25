import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ ready: true, own: true, allowed: true, keyError: null as string | null }));
const access = vi.hoisted(() => ({ refresh: vi.fn(async () => {}), invalid: vi.fn() }));
const byokCall = vi.hoisted(() => vi.fn());
const user = { id: 'ann', email: null, name: null, avatarUrl: null };
const session = vi.hoisted(() => ({ user: null as unknown, onToken: () => {} }));

vi.mock('../config', () => ({ SUPABASE_ANON_KEY: 'anon' }));
vi.mock('../cloud/auth', () => ({ accessToken: async () => { session.onToken(); return 'token'; }, currentUser: () => session.user }));
vi.mock('../cloud/supabase', () => ({ functionUrl: () => 'https://example.test/ai' }));
vi.mock('./access', () => ({
  aiReady: () => state.ready, ownKeyReady: () => state.own, ownKeyAllowed: () => state.allowed, byokErrorReason: () => state.keyError,
  markByokInvalid: access.invalid, refreshAiAccess: access.refresh,
}));
vi.mock('./byok', () => ({ byokCall }));

const { AiError, aiCall } = await import('./client');
const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);
const reply = (status: number, body: unknown) => fetchMock.mockResolvedValue(new Response(JSON.stringify(body), { status }));
const search = () => aiCall('search', { q: 'noodles', filters: {} as never });
const plan = () => aiCall('plan', { input: {} as never });

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(session, { user, onToken: () => {} });
  Object.assign(state, { ready: true, own: true, allowed: true, keyError: null });
});

describe('aiCall', () => {
  it('sends nothing at all without permission', async () => {
    Object.assign(state, { ready: false, own: false, allowed: false, keyError: 'Key revoked' });
    for (const action of ['classify', 'search', 'embed', 'recap', 'plan', 'nudge'] as const) {
      await expect(aiCall(action, {} as never)).rejects.toMatchObject({ code: 'unavailable' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(byokCall).not.toHaveBeenCalled();
  });

  it('sorts, searches and recaps on the server even with an own key', async () => {
    reply(200, { hits: [] });
    await expect(search()).resolves.toEqual({ hits: [] });
    expect(byokCall).not.toHaveBeenCalled();
  });

  it('sends nothing if permission or the account changes while getting ready', async () => {
    session.onToken = () => { state.ready = false; };
    await expect(search()).rejects.toMatchObject({ code: 'unavailable' });
    state.ready = true;
    session.onToken = () => { session.user = { ...user, id: 'bob' }; };
    await expect(search()).rejects.toMatchObject({ code: 'unavailable' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses the own key for plans and nudges, never the server', async () => {
    byokCall.mockResolvedValue({ plan: {} });
    await plan();
    expect(byokCall).toHaveBeenCalledWith('plan', { input: {} });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('before the agreement, plans run on the own key and nothing goes to the server', async () => {
    state.ready = false;
    byokCall.mockResolvedValue({ plan: {} });
    await plan();
    expect(byokCall).toHaveBeenCalledTimes(1);
    await expect(search()).rejects.toMatchObject({ code: 'unavailable' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('marks a key Google rejects, and says so on the next try', async () => {
    byokCall.mockRejectedValue(new AiError('bad_key', 'Key revoked'));
    await expect(plan()).rejects.toMatchObject({ code: 'bad_key' });
    expect(access.invalid).toHaveBeenCalledWith('Key revoked');
    Object.assign(state, { own: false, keyError: 'Key revoked' });
    await expect(plan()).rejects.toMatchObject({ code: 'bad_key', message: 'Key revoked' });
  });

  it('tells a limit apart, with whose it is and when it resets', async () => {
    reply(429, { code: 'limit', scope: 'service', resets_at: '2026-12-26T00:00:00Z' });
    await expect(search()).rejects.toMatchObject({ code: 'limit', limit: { scope: 'service', resetAt: '2026-12-26T00:00:00Z' } });
    reply(429, { message: 'Slow down.', retry_after_seconds: 12 });
    await expect(search()).rejects.toMatchObject({ code: 'rate_limited', retryAfter: 12 });
  });

  it('checks the choice again when the server says it isn\'t agreed', async () => {
    reply(403, { code: 'not_agreed' });
    await expect(search()).rejects.toMatchObject({ code: 'not_agreed' });
    expect(access.refresh).toHaveBeenCalledWith(user);
    access.refresh.mockClear();
    reply(403, { code: 'not_allowlisted' });
    await expect(search()).rejects.toMatchObject({ code: 'not_allowlisted' });
    expect(access.refresh).not.toHaveBeenCalled();
  });
});
