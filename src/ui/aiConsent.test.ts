import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '../cloud/auth';

const ann: AuthUser = { id: 'ann', email: 'ann@example.com', name: 'Ann', avatarUrl: null };
const bob: AuthUser = { ...ann, id: 'bob' };
const db = vi.hoisted(() => ({ rows: new Map<string, unknown>(), down: false }));
const session = vi.hoisted(() => ({ user: null as { id: string } | null }));
const toasts = vi.hoisted(() => [] as string[]);
const openSignIn = vi.hoisted(() => vi.fn());
const uploadSaves = vi.hoisted(() => vi.fn());
const connected = vi.hoisted(() => [] as Array<(u: unknown) => void>);

vi.mock('../config', async (original) => ({ ...(await original<object>()), CLOUD_CONFIGURED: true }));
vi.mock('../cloud/supabase', () => {
  const reply = async (data: () => unknown) => (db.down ? { data: null, error: { message: 'offline' } } : { data: data(), error: null });
  const save = (id: string, values: object) => { db.rows.set(id, { ...(db.rows.get(id) as object), ...values }); return db.rows.get(id); };
  return {
    hasStoredSession: () => false,
    getSupabase: async () => ({ from: () => ({
      select: () => ({ eq: (_: string, id: string) => ({ maybeSingle: () => reply(() => db.rows.get(id) ?? null) }) }),
      insert: ({ user_id, ...v }: { user_id: string }) => ({ select: () => ({ single: () => reply(() => save(user_id, v)) }) }),
      update: (v: object) => ({ eq: (_: string, id: string) => ({ select: () => ({ maybeSingle: () => reply(() => save(id, v)) }) }) }),
    }) }),
  };
});
vi.mock('../cloud/auth', () => ({ currentUser: () => session.user }));
vi.mock('./account', () => ({ openSignIn, uploadSaves, onAccountConnected: (fn: (u: unknown) => void) => connected.push(fn), onAccountChange: () => {} }));
vi.mock('./toast', () => ({ showToast: (m: string) => { toasts.push(m); } }));
vi.mock('./view', () => ({ renderMain: () => {}, renderNav: () => {}, view: {} }));

const { store } = await import('../data/store');
const { DEFAULT_SETTINGS } = await import('../data/types');
const { openLocalDb } = await import('../data/localStore');
const { refreshAiAccess, aiMode, byokKeyChanged, setAccountLink } = await import('../ai/access');
const { setByokKey } = await import('../ai/byok');
const { initAiUi, requireAi, requireOwnKey } = await import('./aiUi');
const { byId } = await import('./dom');
const { setupModalA11y } = await import('./modal');

const KEY = 'AIzaSyA123456789012345678901234';
const ON = { ai_enabled: true, weekly_sort: true };
const open = (id = 'aiConsentModal') => byId(id).classList.contains('show');
const toggle = () => byId<HTMLInputElement>('aiEnabledToggle');
const wait = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function signIn(u: AuthUser | null) {
  session.user = u;
  setAccountLink(u?.id ?? null);
  await refreshAiAccess(u);
  if (u) connected.forEach((fn) => fn(u));
  await wait(5);
}

beforeAll(async () => {
  document.body.innerHTML = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html').body.innerHTML;
  // jsdom has no layout; the focus trap skips elements without an offsetParent.
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { get() { return this.closest('[hidden]') ? null : document.body; } });
  window.matchMedia ??= (() => ({ matches: true, addEventListener() {} })) as never;
  await store.init(await openLocalDb('ai-consent-test'));
  initAiUi();
  ['aiConsentModal', 'settingsModal', 'byokModal', 'accountModal'].forEach((id) => setupModalA11y(byId(id)));
});

beforeEach(async () => {
  document.querySelectorAll('.modal-backdrop').forEach((m) => m.classList.remove('show', 'is-closing'));
  localStorage.clear();
  db.rows.clear();
  db.down = false;
  toasts.length = 0;
  openSignIn.mockClear();
  setByokKey(null);
  store.setSettings({ aiEnabled: true });
  byokKeyChanged();
  session.user = null;
  await refreshAiAccess(null);
  await wait();
});

describe('the agreement sheet', () => {
  it('opens once after sign-in, and "Not now" is final until a feature is tapped', async () => {
    await signIn(ann);
    expect(open()).toBe(true);
    byId('aiConsentLaterBtn').click();
    expect(open()).toBe(false);
    expect(db.rows.size).toBe(0);

    await signIn(null);
    await signIn(ann);
    expect(open()).toBe(false);

    expect(requireAi()).toBe(false);
    expect(open()).toBe(true);
  });

  it('asks each account on a shared device', async () => {
    await signIn(ann);
    byId('aiConsentLaterBtn').click();
    await signIn(bob);
    expect(open()).toBe(true);
  });

  it('doesn\'t open over another dialog, and asks next time instead', async () => {
    byId('uploadModal').classList.add('show');
    await signIn(ann);
    expect(open()).toBe(false);
    byId('uploadModal').classList.remove('show');
    await signIn(ann);
    expect(open()).toBe(true);
  });

  it.each([['agreed', ON], ['switched it off', { ...ON, ai_enabled: false }]])('stays closed for someone who %s', async (_n, row) => {
    db.rows.set('ann', row);
    await signIn(ann);
    expect(open()).toBe(false);
  });

  it('stays closed when the answer is unknown', async () => {
    db.down = true;
    await signIn(ann);
    expect(open()).toBe(false);
    expect(requireAi()).toBe(false);
    expect(open()).toBe(false);
    expect(toasts).toHaveLength(1);
  });

  it('"Turn on AI" saves the agreement and closes', async () => {
    await signIn(ann);
    byId('aiConsentOkBtn').click();
    await vi.waitFor(() => expect(open()).toBe(false), 2000);
    expect(db.rows.get('ann')).toEqual(ON);
    expect(aiMode()).toBe('on');
    expect(requireAi()).toBe(true);
  });

  it('stays open and says so when saving fails', async () => {
    await signIn(ann);
    db.down = true;
    byId('aiConsentOkBtn').click();
    await vi.waitFor(() => expect(byId('aiConsentError').hidden).toBe(false));
    expect(open()).toBe(true);
    expect(aiMode()).toBe('not-agreed');
  });

  it('mentions Google only with a saved Gemini key', async () => {
    await signIn(ann);
    expect(byId('aiConsentKeyNote').hidden).toBe(true);
    byId('aiConsentLaterBtn').click();
    setByokKey(KEY);
    requireAi();
    expect(byId('aiConsentKeyNote').hidden).toBe(false);
  });

  it('Escape closes it, and focus moves in and back', async () => {
    await signIn(ann);
    byId('aiConsentLaterBtn').click();
    await wait();
    byId('askBtn').hidden = false;
    byId('askBtn').focus();
    requireAi();
    await wait(80);
    expect(byId('aiConsentModal').contains(document.activeElement)).toBe(true);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wait();
    expect(open()).toBe(false);
    expect(document.activeElement).toBe(byId('askBtn'));
  });

  it('closes when the account goes away', async () => {
    await signIn(ann);
    await refreshAiAccess(null);
    expect(open()).toBe(false);
  });
});

describe('asking after a slow start', () => {
  it('a failed check followed by a good one still asks, once', async () => {
    db.down = true;
    await signIn(ann);
    expect(open()).toBe(false);
    db.down = false;
    await refreshAiAccess(ann);
    expect(open()).toBe(true);
    byId('aiConsentLaterBtn').click();
    await refreshAiAccess(ann);
    expect(open()).toBe(false);
  });

  it('closes when the same account agrees in another tab', async () => {
    await signIn(ann);
    db.rows.set('ann', ON);
    await refreshAiAccess(ann);
    expect(open()).toBe(false);
  });
});

describe('saves that aren\'t in the account', () => {
  it('a tapped feature says to upload first, and so does Settings', async () => {
    db.rows.set('ann', ON);
    setByokKey(KEY);
    session.user = ann;
    await refreshAiAccess(ann);
    setAccountLink('ann', 'declined');
    expect(requireAi()).toBe(false);
    expect(requireOwnKey('make AI plans')).toBe(false);
    expect(toasts[0]).toBe('Upload the saves on this device to your account first, then you can use AI.');
    expect(byId('aiToggleRow').hidden).toBe(true);
    expect(byId('aiStatusTitle').textContent).toBe('Upload your saves to use AI');
    byId('aiActions').querySelector('button')!.click();
    expect(uploadSaves).toHaveBeenCalledTimes(1);
  });
});

describe('the gates', () => {
  it('send guests to sign in, even with a saved key', () => {
    setByokKey(KEY);
    expect(requireAi()).toBe(false);
    expect(requireOwnKey('make AI plans')).toBe(false);
    expect(openSignIn).toHaveBeenCalledTimes(2);
    expect(open('byokModal')).toBe(false);
  });

  it('let plans run on an own key after "Not now", and ask for one if there is none', async () => {
    await signIn(ann);
    byId('aiConsentLaterBtn').click();
    expect(requireOwnKey('make AI plans')).toBe(false);
    expect(open('byokModal')).toBe(true);
    expect(open()).toBe(false);
    setByokKey(KEY);
    byokKeyChanged();
    expect(requireOwnKey('make AI plans')).toBe(true);
    expect(requireAi()).toBe(false);
  });

  it('point to Settings when AI is off', async () => {
    db.rows.set('ann', { ...ON, ai_enabled: false });
    await signIn(ann);
    setByokKey(KEY);
    expect(requireAi()).toBe(false);
    expect(requireOwnKey('make AI plans')).toBe(false);
    expect(toasts).toEqual(['AI is turned off in Settings.', 'AI is turned off in Settings.']);
    expect(open('byokModal')).toBe(false);
  });
});

describe('Settings', () => {
  it('the switch opens the sheet before there is an agreement, and stays off', async () => {
    await signIn(ann);
    byId('aiConsentLaterBtn').click();
    toggle().click();
    expect(open()).toBe(true);
    expect(toggle().checked).toBe(false);
    expect(db.rows.size).toBe(0);
  });

  it('the switch saves, and goes back with a message when saving fails', async () => {
    db.rows.set('ann', ON);
    await signIn(ann);
    expect(toggle().checked).toBe(true);
    toggle().click();
    await vi.waitFor(() => expect(db.rows.get('ann')).toMatchObject({ ai_enabled: false }));
    await wait();
    expect(toggle().checked).toBe(false);

    db.down = true;
    toggle().click();
    await vi.waitFor(() => expect(toasts).toHaveLength(1));
    expect(toggle().checked).toBe(false);
    expect(aiMode()).toBe('off');
  });

  it('a guest sees sign in and no switch; a kept key can still be removed', async () => {
    expect(byId('aiToggleRow').hidden).toBe(true);
    expect(byId('aiStatusTitle').textContent).toBe('Sign in to use AI');
    expect(byId('aiKeySection').hidden).toBe(true);
    setByokKey(KEY);
    byokKeyChanged();
    expect(byId('aiKeySection').hidden).toBe(false);
    expect([...byId('aiKeyActions').children].map((b) => b.textContent)).toEqual(['Remove key']);
  });

  it('says what a key covers before the agreement, with AI on and with AI off', async () => {
    setByokKey(KEY);
    await signIn(ann);
    expect(byId('aiStatusTitle').textContent).toBe('AI sorting and search are off');
    expect(byId('aiKeyText').textContent).toBe('Used for plans and playful reminders. Turn on AI above to also sort with it when you reach the daily limit.');
    db.rows.set('ann', ON);
    await refreshAiAccess(ann);
    expect(byId('aiKeyText').textContent).toBe('For plans, playful reminders, and sorting when you reach the daily limit.');
    db.rows.set('ann', { ...ON, ai_enabled: false });
    await refreshAiAccess(ann);
    expect(byId('aiKeyText').textContent).toContain('Used only while AI is on.');
  });

  it('a key is on for someone who never touched the old AI switch', async () => {
    expect(DEFAULT_SETTINGS.aiEnabled).toBe(true);
    setByokKey(KEY);
    await signIn(ann);
    expect(requireOwnKey('make AI plans')).toBe(true);
  });

  it('a key stays off after an earlier "AI off", says so, and can be used again with one tap', async () => {
    setByokKey(KEY);
    store.setSettings({ aiEnabled: false });
    await signIn(ann);
    byId('aiConsentLaterBtn').click();
    expect(byId('aiKeyText').textContent).toBe('Saved on this device but switched off, because you turned AI off earlier. You can use it for plans and playful reminders without turning on AI above.');
    expect(requireOwnKey('make AI plans')).toBe(false);
    expect(open('byokModal')).toBe(true);
    expect(byId('byokTitle').textContent).toBe('Use your Gemini key again?');
    byId('byokCancelBtn').click();
    const use = [...byId('aiKeyActions').querySelectorAll('button')].find((b) => b.textContent === 'Use this key')!;
    use.click();
    expect(requireOwnKey('make AI plans')).toBe(true);
    expect(byId('aiKeyText').textContent).toContain('Used for plans and playful reminders.');
  });

  it('saving a key again also switches it back on', async () => {
    setByokKey(KEY);
    store.setSettings({ aiEnabled: false });
    await signIn(ann);
    byId('aiConsentLaterBtn').click();
    requireOwnKey('make AI plans');
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 200 }));
    byId('byokSaveBtn').click();
    await vi.waitFor(() => expect(open('byokModal')).toBe(false), 2000);
    vi.unstubAllGlobals();
    expect(store.settings.aiEnabled).toBe(true);
    expect(requireOwnKey('make AI plans')).toBe(true);
  });

  it('says what is sent, including example titles and the recap', () => {
    const text = byId('aiConsentText').textContent!;
    expect(text).toContain('plus your folder names and a few titles from each');
    expect(text).toContain('weekly recap');
    expect(text).toContain('including ones already saved');
    expect(text).toContain('what you search for');
    expect(text).toContain('titles, platforms, folders and which links you opened');
  });

  it('has no dashes in the AI copy', () => {
    for (const id of ['settingsAi', 'aiConsentModal', 'byokModal']) expect(byId(id).textContent).not.toMatch(/[–—]/);
  });
});
