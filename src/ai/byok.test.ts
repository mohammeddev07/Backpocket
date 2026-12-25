import { beforeEach, describe, expect, it } from 'vitest';
import { clearByokStorage, getByokKey, setByokKey, testByokKey } from './byok';

const jsonRes = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  localStorage.clear();
});

describe('testByokKey diagnostics', () => {
  it('rejects obviously malformed keys without making network calls', async () => {
    let called = false;
    const res = await testByokKey('short', async () => { called = true; return jsonRes(200, {}); });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('format');
    expect(called).toBe(false);
  });

  it('returns ok with latency on 200', async () => {
    const res = await testByokKey('AIzaSyA123456789012345678901234', async () => jsonRes(200, { name: 'models/ok' }));
    expect(res.ok).toBe(true);
    expect(res.code).toBe('ok');
    expect(res.latencyMs).toBeGreaterThanOrEqual(1);
  });

  it('distinguishes invalid key, referrer restriction, model 404, and 429 quota', async () => {
    const key = 'AIzaSyA123456789012345678901234';
    const invalid = await testByokKey(key, async () => jsonRes(400, { error: { status: 'INVALID_ARGUMENT', message: 'API_KEY_INVALID' } }));
    expect(invalid.code).toBe('invalid_key');

    const ref = await testByokKey(key, async () => jsonRes(403, { error: { message: 'Requests from referer are blocked', details: [{ reason: 'API_KEY_HTTP_REFERRER_BLOCKED' }] } }));
    expect(ref.code).toBe('referrer_blocked');

    const missingModel = await testByokKey(key, async () => jsonRes(404, { error: { message: 'not found' } }));
    expect(missingModel.code).toBe('model_unavailable');

    const quota = await testByokKey(key, async () => jsonRes(429, { error: { message: 'quota' } }));
    expect(quota.code).toBe('rate_limited');
  });

  it('clearByokStorage wipes key, buckets, and cached AI choices', () => {
    setByokKey('AIzaSyA123456789012345678901234');
    localStorage.setItem('backpocket_byok_daily', '{"day":"2026-12-07","count":3}');
    localStorage.setItem('backpocket_ai_access:user-1', '{}'); // from older versions
    localStorage.setItem('backpocket_ai_choices:user-1', '{"enabled":true,"weeklySort":true}');
    localStorage.setItem('backpocket_ai_limit_shown:user-1', '2026-12-26');
    clearByokStorage();
    expect(localStorage.getItem('backpocket_ai_limit_shown:user-1')).toBeNull();
    expect(getByokKey()).toBeNull();
    expect(localStorage.getItem('backpocket_byok_daily')).toBeNull();
    expect(localStorage.getItem('backpocket_ai_access:user-1')).toBeNull();
    expect(localStorage.getItem('backpocket_ai_choices:user-1')).toBeNull();
  });
});
