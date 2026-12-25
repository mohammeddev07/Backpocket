import { currentUser, type AuthUser } from '../cloud/auth';
import { getSupabase, hasStoredSession } from '../cloud/supabase';
import { CLOUD_CONFIGURED } from '../config';
import { store } from '../data/store';
import { AI_CHOICES_PREFIX, BYOK_KEY, hasByokKey, setByokHealth } from './byok';

// Who may use AI. Two separate questions:
//  - aiReady: Backpocket's own AI. Needs an account that agreed (a user_ai
//    row) and hasn't switched AI off.
//  - ownKeyReady: the person's saved Gemini key, for plans and nudges. Adding
//    a key is its own choice, so this needs an account and a key Google
//    accepts, but not the agreement. Switching AI off stops it too, and so
//    does an "AI off" from before accounts had a switch.
// Both also need the saves on this device to be the account's own. After an
// account switch, or while guest saves wait to be uploaded, they are someone
// else's or nobody's, and no agreement covers them.
// Not knowing the answer never counts as a yes.

//  unavailable - this build has no accounts
//  guest       - not signed in
//  checking    - signed in, but the choice or whose saves these are isn't known
//                yet. aiProblem says if waiting won't help.
//  not-agreed  - never said yes
//  off / on    - agreed, with the account's AI switch off or on
export type AiMode = 'unavailable' | 'guest' | 'checking' | 'not-agreed' | 'off' | 'on';

interface AiChoices { enabled: boolean; weeklySort: boolean }
interface ChoicesRow { ai_enabled: boolean; weekly_sort: boolean }
const COLUMNS = 'ai_enabled,weekly_sort';
const fromRow = (r: ChoicesRow): AiChoices => ({ enabled: r.ai_enabled, weeklySort: r.weekly_sort });

/** undefined until the saved session has been read. */
let userId: string | null | undefined = hasStoredSession() ? undefined : null;
/** undefined: not known. null: the server says there is no agreement. */
let choices: AiChoices | null | undefined;
let checkFailed = false;
/** The current account's choice was looked up at least once. */
let checked = false;
type LinkState = 'linked' | 'declined' | 'failed';
/** What came of connecting an account to the saves here. null: not decided. */
let link: { uid: string; state: LinkState } | null = null;
let keyError: string | null = null;
let checkSeq = 0;
let saving = 0;

const listeners = new Set<(m: AiMode) => void>();
const notify = () => listeners.forEach((fn) => fn(aiMode()));

// Features that pick between AI and non-AI paths at startup wait for the first
// access check to resolve.
let settle!: () => void;
const settled = new Promise<void>((resolve) => { settle = resolve; });
if (!CLOUD_CONFIGURED) settle();
function settleIfDecided(): void {
  if (userId && checked && link?.uid === userId) settle();
}

/**
 * Resolves once the account's choice was looked up and its saves were linked,
 * or linking was declined or failed. While the upload question stays open it
 * gives up after 10 s, with AI not ready.
 */
export function aiSettled(): Promise<void> {
  return Promise.race([settled, new Promise<void>((resolve) => setTimeout(resolve, 10_000))]);
}

export function aiMode(): AiMode {
  if (!CLOUD_CONFIGURED) return 'unavailable';
  if (userId === null) return 'guest';
  // The session changes a moment before the app hears about it.
  if (userId === undefined || currentUser()?.id !== userId) return 'checking';
  if (link?.uid !== userId || link.state !== 'linked' || choices === undefined) return 'checking';
  if (!choices) return 'not-agreed';
  return choices.enabled ? 'on' : 'off';
}

/** Signed in, agreed and switched on. */
export function aiReady(): boolean { return aiMode() === 'on'; }
/** The account may use an own Gemini key, whether or not there is one. */
export function ownKeyAllowed(): boolean { const m = aiMode(); return m === 'on' || m === 'not-agreed'; }
/** The person's own Gemini key can be used now. Says nothing about the agreement: that's aiReady. */
export function ownKeyReady(): boolean { return ownKeyAllowed() && !ownKeyPaused() && hasByokKey() && !keyError; }
/** AI was switched off on this device before the account had a switch, and there has been no new yes since. */
export function ownKeyPaused(): boolean { return aiMode() === 'not-agreed' && !store.settings.aiEnabled; }
/** A new yes to using the saved key. */
export function allowOwnKey(): void {
  if (!store.settings.aiEnabled) store.setSettings({ aiEnabled: true });
  notify();
}
/** Why the mode stays 'checking', if waiting won't help. */
export function aiProblem(): 'needs-upload' | 'not-connected' | 'unanswered' | null {
  if (aiMode() !== 'checking' || !userId) return null;
  if (link?.uid === userId && link.state === 'declined') return 'needs-upload';
  if (link?.uid === userId && link.state === 'failed') return 'not-connected';
  return checkFailed ? 'unanswered' : null;
}

/** Says whose saves this device holds now, or how connecting them ended. */
export function setAccountLink(uid: string | null, state: LinkState = 'linked'): void {
  link = uid ? { uid, state } : null;
  notify();
  settleIfDecided();
}
export function byokErrorReason(): string | null { return keyError; }

/** Runs when the mode or the state of the own key changes. */
export function onAiModeChange(fn: (m: AiMode) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function readCache(uid: string): AiChoices | undefined {
  try {
    const c = JSON.parse(localStorage.getItem(AI_CHOICES_PREFIX + uid) || 'null') as Partial<AiChoices> | null;
    return typeof c?.enabled === 'boolean' && typeof c.weeklySort === 'boolean'
      ? { enabled: c.enabled, weeklySort: c.weeklySort } : undefined;
  } catch { return undefined; }
}

function setChoices(uid: string, next: AiChoices | null): void {
  choices = next;
  try {
    if (next) localStorage.setItem(AI_CHOICES_PREFIX + uid, JSON.stringify(next));
    else localStorage.removeItem(AI_CHOICES_PREFIX + uid);
  } catch { /* ignore */ }
}

/** Reads the account's choice again. Until it answers, the last known choice counts. */
export async function refreshAiAccess(user: AuthUser | null): Promise<void> {
  const uid = user?.id ?? null;
  const changed = uid !== userId;
  // A save in progress knows better than a read that may have missed it.
  if (!changed && saving) return;
  const mine = ++checkSeq;
  if (changed) {
    userId = uid;
    choices = uid ? readCache(uid) : undefined;
    checkFailed = false;
    checked = false;
    notify();
  }
  try {
    if (!uid || !CLOUD_CONFIGURED) return;
    let row: ChoicesRow | null = null;
    let failed = false;
    try {
      const sb = await getSupabase();
      const { data, error } = await sb.from('user_ai').select(COLUMNS).eq('user_id', uid).maybeSingle();
      if (error) failed = true;
      else row = data as ChoicesRow | null;
    } catch { failed = true; }
    if (mine !== checkSeq) return;
    checked = true;
    checkFailed = failed;
    if (!failed) setChoices(uid, row && fromRow(row));
    notify();
  } finally {
    if (uid) settleIfDecided();
    else settle();
  }
}

/** Another tab wrote to localStorage. */
export function onStorageChange(key: string): void {
  if (key === BYOK_KEY) { byokKeyChanged(); return; }
  if (!userId || key !== AI_CHOICES_PREFIX + userId || saving) return;
  choices = readCache(userId) ?? choices;
  notify();
  void refreshAiAccess(currentUser());
}

/**
 * Saves the account's AI choices. The first `enabled: true` is the agreement
 * and creates the row; nothing else can. Throws when the choice wasn't saved,
 * with the old one back in place.
 */
export async function setAiChoices(p: { enabled?: boolean; weeklySort?: boolean }): Promise<void> {
  const uid = userId;
  if (!uid) throw new Error('Sign in to use AI.');
  const before = choices;
  if (!before && !p.enabled) throw new Error('AI isn\'t turned on for this account.');

  checkSeq++; // a check already under way may have read the old choice
  saving++;
  if (before && p.enabled === false) {
    // Stop using AI right away; turning it on waits for the server.
    choices = { ...before, enabled: false };
    notify();
  }
  try {
    const row = await saveChoices(uid, p, !before);
    if (userId !== uid) return;
    checkFailed = false;
    setChoices(uid, fromRow(row));
    if (p.enabled && !store.settings.aiEnabled) store.setSettings({ aiEnabled: true });
  } catch (e) {
    if (userId === uid) choices = before;
    throw e;
  } finally {
    saving--;
    if (userId === uid) notify();
  }
}

async function saveChoices(uid: string, p: { enabled?: boolean; weeklySort?: boolean }, first: boolean): Promise<ChoicesRow> {
  const table = (await getSupabase()).from('user_ai');
  // Not an upsert: clients may not update user_id, so Postgres would refuse it.
  if (first) {
    const { data, error } = await table
      .insert({ user_id: uid, ai_enabled: true, weekly_sort: p.weeklySort ?? true }).select(COLUMNS).single();
    if (!error) return data as ChoicesRow;
    if (error.code !== '23505') throw error; // 23505: already agreed on another device
  }
  const patch: Partial<ChoicesRow> = {};
  if (p.enabled !== undefined) patch.ai_enabled = p.enabled;
  if (p.weeklySort !== undefined) patch.weekly_sort = p.weeklySort;
  const { data, error } = await table.update(patch).eq('user_id', uid).select(COLUMNS).maybeSingle();
  if (error) throw error;
  if (!data) throw new Error('Your AI choice is no longer there.');
  return data as ChoicesRow;
}

/** Google rejected the saved key mid-session: stop using it and offer a fix. */
export function markByokInvalid(reason: string): void {
  keyError = reason;
  setByokHealth({ ok: false, code: 'invalid_key', message: reason, checkedAt: Date.now() });
  notify();
}

/** The key passed a check again. */
export function clearByokInvalid(): void {
  keyError = null;
  notify();
}

/** After the person adds, updates or removes their own key. */
export function byokKeyChanged(): void {
  clearByokInvalid();
}
