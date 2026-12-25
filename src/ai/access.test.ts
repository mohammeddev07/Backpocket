import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '../cloud/auth';

// A stand-in for the user_ai table. Like the real one it refuses a second row
// for the same person (23505).
interface Row { ai_enabled: boolean; weekly_sort: boolean }
const server = vi.hoisted(() => ({
  rows: new Map<string, { ai_enabled: boolean; weekly_sort: boolean }>(),
  down: false,
  gate: null as Promise<void> | null,
  writes: [] as Array<{ kind: 'insert' | 'update'; values: Record<string, unknown> }>,
}));
const config = vi.hoisted(() => ({ CLOUD_CONFIGURED: true }));
const session = vi.hoisted(() => ({ stored: false }));

const local = vi.hoisted(() => ({ aiEnabled: true }));

vi.mock('../config', () => config);
vi.mock('../data/store', () => ({ store: { settings: local, setSettings: (p: object) => { Object.assign(local, p); } } }));
vi.mock('../cloud/supabase', () => {
  const reply = async (work: () => { data: unknown; error: unknown }) => {
    await server.gate;
    return server.down ? { data: null, error: { message: 'Failed to fetch' } } : work();
  };
  return {
    hasStoredSession: () => session.stored,
    getSupabase: async () => ({
      from: () => ({
        select: () => ({ eq: (_c: string, id: string) => ({
          maybeSingle: () => reply(() => ({ data: server.rows.get(id) ?? null, error: null })),
        }) }),
        insert: (values: { user_id: string; ai_enabled: boolean; weekly_sort: boolean }) => ({ select: () => ({ single: () => reply(() => {
          server.writes.push({ kind: 'insert', values });
          if (server.rows.has(values.user_id)) return { data: null, error: { code: '23505' } };
          const row = { ai_enabled: values.ai_enabled, weekly_sort: values.weekly_sort };
          server.rows.set(values.user_id, row);
          return { data: row, error: null };
        }) }) }),
        update: (values: Partial<Row>) => ({ eq: (_c: string, id: string) => ({ select: () => ({ maybeSingle: () => reply(() => {
          server.writes.push({ kind: 'update', values });
          const row = server.rows.get(id);
          if (!row) return { data: null, error: null };
          server.rows.set(id, { ...row, ...values });
          return { data: server.rows.get(id), error: null };
        }) }) }) }),
      }),
    }),
  };
});

const KEY = 'AIzaSyA123456789012345678901234';
const person = (id: string): AuthUser => ({ id, email: id + '@example.com', name: id, avatarUrl: null });
const ann = person('ann');
const bob = person('bob');

/** A fresh copy of the module, as after reloading the page. */
async function load() {
  vi.resetModules();
  return { ...(await import('./access')), ...(await import('./byok')) };
}

beforeEach(() => {
  localStorage.clear();
  server.rows.clear();
  server.writes.length = 0;
  server.down = false;
  server.gate = null;
  config.CLOUD_CONFIGURED = true;
  session.stored = false;
  local.aiEnabled = true;
});

describe('AI mode', () => {
  it('is unavailable without cloud features, and settles at once', async () => {
    config.CLOUD_CONFIGURED = false;
    const a = await load();
    await a.aiSettled();
    expect(a.aiMode()).toBe('unavailable');
    expect(a.aiReady()).toBe(false);
  });

  it('is checking, not guest, while a saved session is still being read', async () => {
    session.stored = true;
    const a = await load();
    expect(a.aiMode()).toBe('checking');
    await a.refreshAiAccess(null);
    expect(a.aiMode()).toBe('guest');
  });

  it.each([
    ['not-agreed', null],
    ['on', { ai_enabled: true, weekly_sort: true }],
    ['off', { ai_enabled: false, weekly_sort: true }],
  ] as const)('is %s when the row is %o', async (mode, row) => {
    if (row) server.rows.set('ann', row);
    const a = await load();
    const check = a.refreshAiAccess(ann);
    expect(a.aiMode()).toBe('checking');
    expect(a.aiReady()).toBe(false);
    await check;
    expect(a.aiMode()).toBe(mode);
    expect(a.aiReady()).toBe(mode === 'on');
  });

  it('knows the choice offline from an earlier visit', async () => {
    server.rows.set('ann', { ai_enabled: true, weekly_sort: false });
    await (await load()).refreshAiAccess(ann);
    server.down = true;
    const a = await load();
    await a.refreshAiAccess(ann);
    expect(a.aiMode()).toBe('on');
  });

  it('never counts an unknown answer as a yes', async () => {
    server.down = true;
    const a = await load();
    await a.refreshAiAccess(ann);
    expect(a.aiMode()).toBe('checking');
    expect(a.aiCheckFailed()).toBe(true);
    expect(a.aiReady()).toBe(false);
  });

  it('keeps one account\'s choice away from another on the same device', async () => {
    server.rows.set('ann', { ai_enabled: true, weekly_sort: true });
    const a = await load();
    await a.refreshAiAccess(ann);
    server.down = true;
    const check = a.refreshAiAccess(bob);
    expect(a.aiReady()).toBe(false);
    await check;
    expect(a.aiReady()).toBe(false);
    await a.refreshAiAccess(null);
    expect(a.aiMode()).toBe('guest');
  });

  it('ignores a late answer for someone who has signed out', async () => {
    server.rows.set('ann', { ai_enabled: true, weekly_sort: true });
    let open!: () => void;
    server.gate = new Promise((r) => { open = r; });
    const a = await load();
    const check = a.refreshAiAccess(ann);
    await a.refreshAiAccess(null);
    open();
    await check;
    expect(a.aiMode()).toBe('guest');
    expect(localStorage.length).toBe(0);
  });

  it('shows a choice made on another device after a refresh, and forgets a removed row', async () => {
    server.rows.set('ann', { ai_enabled: true, weekly_sort: true });
    const a = await load();
    await a.refreshAiAccess(ann);
    server.rows.set('ann', { ai_enabled: false, weekly_sort: true });
    await a.refreshAiAccess(ann);
    expect(a.aiMode()).toBe('off');
    server.rows.delete('ann');
    await a.refreshAiAccess(ann);
    expect(a.aiMode()).toBe('not-agreed');
    server.down = true;
    const reloaded = await load();
    await reloaded.refreshAiAccess(ann);
    expect(reloaded.aiMode()).toBe('checking');
  });

  it('settles after the first check, even when it fails', async () => {
    server.down = true;
    const a = await load();
    let settled = false;
    const wait = a.aiSettled().then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await a.refreshAiAccess(ann);
    await wait;
    expect(settled).toBe(true);
  });
});

describe('choices', () => {
  it('the first yes is an insert, and later changes are updates', async () => {
    const a = await load();
    await a.refreshAiAccess(ann);
    await a.setAiChoices({ enabled: true });
    expect(a.aiMode()).toBe('on');
    await a.setAiChoices({ weeklySort: false });
    expect(server.writes).toEqual([
      { kind: 'insert', values: { user_id: 'ann', ai_enabled: true, weekly_sort: true } },
      { kind: 'update', values: { weekly_sort: false } },
    ]);
  });

  it('agreeing twice, on two devices, updates and keeps the other choice', async () => {
    const a = await load();
    await a.refreshAiAccess(ann);
    server.rows.set('ann', { ai_enabled: false, weekly_sort: false });
    await a.setAiChoices({ enabled: true });
    expect(a.aiMode()).toBe('on');
    expect(server.rows.get('ann')).toEqual({ ai_enabled: true, weekly_sort: false });
  });

  it('only a yes can create the row', async () => {
    const a = await load();
    await a.refreshAiAccess(ann);
    await expect(a.setAiChoices({ enabled: false })).rejects.toThrow();
    await expect(a.setAiChoices({ weeklySort: true })).rejects.toThrow();
    await a.refreshAiAccess(null);
    await expect(a.setAiChoices({ enabled: true })).rejects.toThrow();
    expect(server.rows.size).toBe(0);
  });

  it('turning AI off counts at once; turning it on waits for the server', async () => {
    server.rows.set('ann', { ai_enabled: true, weekly_sort: true });
    const a = await load();
    await a.refreshAiAccess(ann);
    let open!: () => void;
    server.gate = new Promise((r) => { open = r; });
    const off = a.setAiChoices({ enabled: false });
    expect(a.aiMode()).toBe('off');
    open();
    await off;
    server.gate = new Promise((r) => { open = r; });
    const on = a.setAiChoices({ enabled: true });
    expect(a.aiMode()).toBe('off');
    open();
    await on;
    expect(a.aiMode()).toBe('on');
  });

  it('puts a choice back when it can\'t be saved', async () => {
    server.rows.set('ann', { ai_enabled: true, weekly_sort: true });
    const a = await load();
    await a.refreshAiAccess(ann);
    server.down = true;
    await expect(a.setAiChoices({ enabled: false })).rejects.toThrow();
    expect(a.aiMode()).toBe('on');
  });

  it('a check that started before a change can\'t undo it', async () => {
    server.rows.set('ann', { ai_enabled: true, weekly_sort: true });
    const a = await load();
    await a.refreshAiAccess(ann);
    // Read the old row now, but answer only after the change is saved.
    let open!: () => void;
    const stale = server.rows.get('ann')!;
    server.gate = new Promise((r) => { open = r; });
    const check = a.refreshAiAccess(ann);
    await Promise.resolve();
    const change = a.setAiChoices({ enabled: false });
    open();
    await Promise.all([check, change]);
    expect(stale.ai_enabled).toBe(true);
    expect(a.aiMode()).toBe('off');
  });

  it('a save that finishes after an account switch doesn\'t touch the new account', async () => {
    const a = await load();
    await a.refreshAiAccess(ann);
    let open!: () => void;
    server.gate = new Promise((r) => { open = r; });
    const yes = a.setAiChoices({ enabled: true });
    const next = a.refreshAiAccess(bob);
    open();
    await Promise.all([yes.catch(() => {}), next]);
    expect(a.aiMode()).toBe('not-agreed');
  });
});

describe('your own Gemini key', () => {
  it('does nothing for a guest, but is kept', async () => {
    const a = await load();
    a.setByokKey(KEY);
    await a.refreshAiAccess(null);
    expect(a.aiMode()).toBe('guest');
    expect(a.aiReady()).toBe(false);
    expect(a.ownKeyReady()).toBe(false);
    expect(a.getByokKey()).toBe(KEY);
  });

  it('works once signed in, agreed or not, but not with AI off', async () => {
    const a = await load();
    a.setByokKey(KEY);
    await a.refreshAiAccess(ann);
    expect(a.aiMode()).toBe('not-agreed');
    expect(a.aiReady()).toBe(false);
    expect(a.ownKeyReady()).toBe(true);
    await a.setAiChoices({ enabled: true });
    expect(a.ownKeyReady()).toBe(true);
    await a.setAiChoices({ enabled: false });
    expect(a.ownKeyReady()).toBe(false);
  });

  it('waits while the choice is unknown, and in a build without accounts', async () => {
    server.down = true;
    const a = await load();
    a.setByokKey(KEY);
    await a.refreshAiAccess(ann);
    expect(a.aiMode()).toBe('checking');
    expect(a.ownKeyReady()).toBe(false);
    config.CLOUD_CONFIGURED = false;
    expect((await load()).ownKeyReady()).toBe(false);
  });

  it('stays off after an earlier "AI off" on this device, until AI is turned on', async () => {
    local.aiEnabled = false;
    const a = await load();
    a.setByokKey(KEY);
    await a.refreshAiAccess(ann);
    expect(a.ownKeyReady()).toBe(false);
    expect(a.ownKeyPaused()).toBe(true);
    server.down = true;
    await expect(a.setAiChoices({ enabled: true })).rejects.toThrow();
    expect(a.ownKeyReady()).toBe(false);
    server.down = false;
    await a.setAiChoices({ enabled: true });
    expect(a.ownKeyReady()).toBe(true);
    expect(local.aiEnabled).toBe(true);
  });

  it('a new yes to the key ends an earlier "AI off"', async () => {
    local.aiEnabled = false;
    const a = await load();
    a.setByokKey(KEY);
    await a.refreshAiAccess(ann);
    a.allowOwnKey();
    expect(a.ownKeyReady()).toBe(true);
    expect(a.ownKeyPaused()).toBe(false);
    expect(a.aiReady()).toBe(false);
  });

  it('a rejected key stops only the key, until it works again', async () => {
    server.rows.set('ann', { ai_enabled: true, weekly_sort: true });
    const a = await load();
    a.setByokKey(KEY);
    await a.refreshAiAccess(ann);
    const seen = vi.fn();
    a.onAiModeChange(seen);
    a.markByokInvalid('Key revoked');
    expect(a.ownKeyReady()).toBe(false);
    expect(a.aiReady()).toBe(true);
    expect(a.byokErrorReason()).toBe('Key revoked');
    expect(seen).toHaveBeenCalledTimes(1);
    a.clearByokInvalid();
    expect(a.ownKeyReady()).toBe(true);
    a.setByokKey(null);
    a.byokKeyChanged();
    expect(a.ownKeyReady()).toBe(false);
    expect(a.aiMode()).toBe('on');
  });
});
