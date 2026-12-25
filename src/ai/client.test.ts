import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

const { AiError, ownKeyCall, serverCall } = await import('./client');
const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);
const reply = (status: number, body: unknown) => fetchMock.mockResolvedValue(new Response(JSON.stringify(body), { status }));
const search = () => serverCall('search', { q: 'noodles', filters: {} as never });
const plan = () => ownKeyCall('plan', { input: {} as never });

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(session, { user, onToken: () => {} });
  Object.assign(state, { ready: true, own: true, allowed: true, keyError: null });
});

describe('AI calls', () => {
  it('sends nothing at all without permission', async () => {
    Object.assign(state, { ready: false, own: false, allowed: false, keyError: 'Key revoked' });
    for (const action of ['sort', 'search', 'recap'] as const) {
      await expect(serverCall(action, {} as never)).rejects.toMatchObject({ code: 'unavailable' });
    }
    for (const action of ['classify', 'recap', 'plan', 'nudge'] as const) {
      await expect(ownKeyCall(action, {} as never)).rejects.toMatchObject({ code: 'unavailable' });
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

  describe('retries', () => {
    const run = async (call: Promise<unknown>) => { const r = call.catch((e) => e); await vi.runAllTimersAsync(); return r; };
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('twice after a network error or a 5xx', async () => {
      fetchMock.mockRejectedValueOnce(new TypeError('network')).mockResolvedValueOnce(new Response('', { status: 502 }));
      fetchMock.mockResolvedValueOnce(new Response('{"hits":[]}'));
      expect(await run(search())).toEqual({ hits: [] });
      fetchMock.mockReset().mockImplementation(async () => new Response('{}', { status: 500 }));
      expect(await run(search())).toMatchObject({ code: 'failed' });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('never once the request may have been handled: a timeout, or a late failure', async () => {
      const late = (fail: () => Promise<Response>) => async () => { await new Promise((r) => setTimeout(r, 20_000)); return fail(); };
      const sort = () => serverCall('sort', { ids: ['a'] });
      const cases: [() => Promise<Response>, string][] = [
        [async () => { throw new DOMException('', 'AbortError'); }, 'timeout'],
        [async () => new Response('{}', { status: 504 }), 'timeout'],
        [late(async () => { throw new TypeError('connection lost'); }), 'timeout'],
        [late(async () => new Response('{}', { status: 500 })), 'failed'],
      ];
      for (const [answer, code] of cases) {
        fetchMock.mockReset().mockImplementation(answer);
        expect(await run(sort())).toMatchObject({ code });
        expect(fetchMock).toHaveBeenCalledTimes(1);
      }
    });

    it('gives up on an answer that stops halfway, without asking again', async () => {
      for (const quickly of [false, true]) {
        fetchMock.mockReset().mockImplementation(async (_url, init: RequestInit) => new Response(new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('{"hits":'));
            if (quickly) c.error(new TypeError('connection lost'));
            else init.signal!.addEventListener('abort', () => c.error(new DOMException('', 'AbortError')));
          },
        })));
        expect(await run(search())).toMatchObject({ code: 'timeout' });
        expect(fetchMock).toHaveBeenCalledTimes(1);
      }
    });

    it('never when the server says AI is busy, since each try is a call to Cloudflare', async () => {
      reply(503, { code: 'busy', message: 'Try again in a few minutes.' });
      expect(await run(serverCall('recap', {}))).toMatchObject({ code: 'failed', message: 'Try again in a few minutes.' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('never after our server failed by itself, since the AI call may already be counted', async () => {
      reply(500, { code: 'internal', message: 'Something went wrong.' });
      expect(await run(search())).toMatchObject({ code: 'failed', message: 'Something went wrong.' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('never after a limit or a refusal', async () => {
      for (const [status, body] of [[429, { code: 'limit', scope: 'you', resets_at: '2026-12-26T00:00:00Z' }], [429, {}], [403, {}], [400, {}]] as const) {
        fetchMock.mockReset();
        reply(status, body);
        await run(search());
        expect(fetchMock).toHaveBeenCalledTimes(1);
      }
    });

    it('not once the account changed', async () => {
      fetchMock.mockImplementation(async () => { session.user = { ...user, id: 'bob' }; throw new TypeError('network'); });
      expect(await run(search())).toMatchObject({ code: 'unavailable' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });
});
