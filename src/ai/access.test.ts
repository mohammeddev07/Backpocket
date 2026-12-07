import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setByokKey } from './byok';

vi.mock('../config', () => ({ CLOUD_CONFIGURED: true, SHARED_AI_ENABLED: true }));
vi.mock('./client', () => ({
  serverCall: vi.fn(async () => ({ ok: true, model: 'test' })),
  AiError: class extends Error { constructor(public code: string, m: string) { super(m); } },
}));

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});

describe('ai access state machine (BYOK-first)', () => {
  it('enables BYOK for guests when they have saved their own key', async () => {
    setByokKey('AIzaSyA123456789012345678901234');
    const access = await import('./access');
    await access.refreshAiAccess(null, true);
    expect(access.aiMode()).toBe('byok');
    expect(access.aiReady()).toBe(true);
  });

  it('prefers BYOK over the shared server allowlist without calling serverCall', async () => {
    setByokKey('AIzaSyA123456789012345678901234');
    const client = await import('./client');
    const access = await import('./access');
    await access.refreshAiAccess({ id: 'u1', email: 'a@b.com', name: 'A', avatarUrl: null }, true);
    expect(access.aiMode()).toBe('byok');
    expect(client.serverCall).not.toHaveBeenCalled();
  });

  it('transitions to byok-error on markByokInvalid and recovers on clearByokInvalid', async () => {
    setByokKey('AIzaSyA123456789012345678901234');
    const access = await import('./access');
    await access.refreshAiAccess(null, true);
    access.markByokInvalid('Key revoked');
    expect(access.aiMode()).toBe('byok-error');
    expect(access.aiReady()).toBe(false);
    expect(access.byokErrorReason()).toBe('Key revoked');
    access.clearByokInvalid();
    expect(access.aiMode()).toBe('byok');
    expect(access.aiReady()).toBe(true);
  });
});
