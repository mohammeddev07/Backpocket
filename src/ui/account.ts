import { accessToken, currentUser, initAuth, oauthCallbackInfo, onAuthChange, signInWithGoogle, signOut, type AuthUser } from '../cloud/auth';
import { byokKeyChanged, setAccountLink } from '../ai/access';
import { clearByokStorage } from '../ai/byok';
import { functionUrl } from '../cloud/supabase';
import { CLOUD_CONFIGURED, SUPABASE_ANON_KEY } from '../config';
import { countLive, hasGuestData, mergeGuestIntoAccount, type MergeOutcome } from '../data/accountMerge';
import { AccountMovedError, SavedMeanwhileError } from '../data/localStore';
import { freshInboxSnapshot } from '../data/migrate';
import { store } from '../data/store';
import {
  adoptAccount, fetchAccount, installSyncTriggers, linkedUserId, onSyncState, retrySync, setSyncState,
  startSync, stopSync, syncState, unlinkAccount, type AccountData, type SyncState,
} from '../data/sync';
import { isIos, isStandalone } from '../platform';
import { confirmDialog } from './confirmDialog';
import { byId, plural, svgIcon } from './dom';
import { relativeTime } from './format';
import { runButtonProgress } from './interactions';
import { closeModal, onModalClose, openModal } from './modal';
import { showToast } from './toast';
import { go, view } from './view';

// Account: Google sign-in, first-sign-in upload of guest data, sign out,
// account deletion, and the sync status line at the top of Settings.

type AccountListener = (u: AuthUser | null) => void;
const accountListeners: AccountListener[] = [];
/** Other features (AI) react to the signed-in account. */
export function onAccountChange(fn: AccountListener): void { accountListeners.push(fn); }

const connectedListeners: Array<(u: AuthUser) => void> = [];
/** Runs each time this device's saves have been connected to the signed-in account. */
export function onAccountConnected(fn: (u: AuthUser) => void): void { connectedListeners.push(fn); }
function connectedTo(u: AuthUser): void {
  if (currentUser()?.id !== u.id) return; // connectAccount goes on with who is signed in now
  setAccountLink(u.id);
  setTimeout(() => connectedListeners.forEach((fn) => fn(u)), 250);
}

function initials(u: AuthUser): string {
  const src = u.name || u.email || '?';
  return src.split(/[\s@.]+/).filter(Boolean).slice(0, 2).map((p) => p[0]!.toUpperCase()).join('');
}

/** Google profile photo, falling back to initials if it can't load (offline, revoked). */
function fillAvatar(el: HTMLElement, u: AuthUser): void {
  const text = initials(u);
  el.textContent = text;
  if (!u.avatarUrl) return;
  const img = document.createElement('img');
  img.alt = '';
  img.referrerPolicy = 'no-referrer'; // Google's photo host can refuse requests that carry a referrer
  // Only swap if nothing re-rendered the avatar meanwhile (e.g. signed out while loading).
  img.onload = () => { if (el.textContent === text) el.replaceChildren(img); };
  img.src = u.avatarUrl;
}

// ---- Status line ("Synced · 2 min ago") ----
function renderStatus(s: SyncState = syncState()): void {
  const el = byId('storageNote');
  el.replaceChildren();
  const text = (t: string) => el.appendChild(document.createTextNode(t));
  const action = (label: string, fn: () => void) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'text-btn inline';
    b.textContent = label;
    b.onclick = fn;
    el.append(b);
  };
  el.dataset.status = s.status;
  byId('storageDot').dataset.status = s.status;
  switch (s.status) {
    case 'local': text('Stored on this browser'); break;
    case 'signed-out': text('Signed out · changes stay on this device'); break;
    case 'pending-link':
      text(s.message || 'Your local saves aren\'t in your account yet');
      action('Upload', uploadSaves);
      break;
    case 'syncing': text(s.message || 'Syncing…'); break;
    case 'synced': text('Synced · ' + (s.lastSyncedAt ? relativeTime(s.lastSyncedAt) : 'just now')); break;
    case 'offline': text('Offline - changes will sync'); break;
    case 'error': text((s.refused && s.message) || 'Sync paused'); action('Retry', retrySync); break;
  }
  if (s.message && s.status === 'error' && !s.refused) el.title = s.message; else el.removeAttribute('title');
}

// ---- Settings: account card and Account section ----
const LOCAL_NOTICE = 'Backpocket has no copy of your saves. Clearing site data or uninstalling deletes them, so keep a backup.';
function renderAccount(u: AuthUser | null): void {
  const btn = byId('accountBtn');
  btn.hidden = !CLOUD_CONFIGURED;
  const avatar = byId('accountAvatar');
  for (const id of ['meAvatar', 'sideAvatar']) {
    const a = byId(id);
    if (u) fillAvatar(a, u); else a.replaceChildren(svgIcon('user'));
  }
  byId('meBtn').setAttribute('aria-label', u ? 'Settings, signed in as ' + (u.email || u.name) : 'Settings');
  if (u) {
    fillAvatar(avatar, u);
    byId('accountName').textContent = u.name || u.email || 'Signed in';
    byId('accountSub').textContent = u.email && u.name ? u.email : 'Account & sync';
    btn.setAttribute('aria-label', 'Account: ' + (u.email || u.name || 'signed in'));
  } else {
    avatar.innerHTML = '<svg class="icon"><use href="#i-cloud"/></svg>';
    byId('accountName').textContent = 'Sign in to sync';
    byId('accountSub').textContent = 'Use your saves on every device';
    btn.removeAttribute('aria-label');
  }

  const section = byId('settingsAccount');
  section.hidden = !u;
  const actions = byId('settingsAccountActions');
  actions.replaceChildren();
  const add = (label: string, fn: () => void, cls = 'row-btn') => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = label;
    b.onclick = fn;
    actions.appendChild(b);
  };
  // Settings "your data" notice: only claim local-only storage when it's true.
  byId('dataNoticeIcon').replaceChildren(svgIcon(u ? 'cloud' : 'device'));
  byId('dataNoticeTitle').textContent = u ? 'Where your data lives' : 'Stored on this device';
  byId('dataNoticeText').textContent = u
    ? 'In this browser, and synced to your Backpocket account so they show up on your other devices. Remove either copy under Account.'
    : LOCAL_NOTICE;
  if (u) {
    add('Sign out', () => void doSignOut(false));
    add('Sign out and remove from this device', () => void doSignOut(true));
    add('Delete my account and cloud data', () => void deleteAccount(), 'row-btn danger');
  }
}

// ---- Sign in ----
export function openSignIn(message?: string): void {
  const hint = byId('iosAuthHint');
  // iOS home-screen apps can hand the OAuth redirect to Safari, whose storage
  // is separate from the app's, so warn before starting.
  if (isIos() && isStandalone()) {
    hint.textContent = 'On iPhone, Google sign-in may finish in Safari instead of this app. If that happens, close Safari, come back here and tap Continue with Google again. If it keeps happening, use Backpocket in Safari and sign in there.';
    hint.hidden = false;
  } else hint.hidden = true;
  const err = byId('accountError');
  err.hidden = !message;
  err.textContent = message || '';
  byId<HTMLButtonElement>('googleSignInBtn').disabled = false;
  openModal(byId('accountModal'));
}

function explainCallbackProblem(): void {
  const cb = oauthCallbackInfo();
  if (!cb.isCallback || !cb.error) return;
  if (cb.wrongBrowser) {
    openSignIn(isIos() && !isStandalone()
      ? 'You started signing in from the Backpocket home-screen app, but it finished here in Safari - on iPhone the two keep separate storage. Go back to the home-screen app and tap Continue with Google again, or tap it below to sign in here in Safari instead.'
      : 'Sign-in finished in a different browser window than the one that started it. Try again from here.');
  } else {
    openSignIn('Sign-in didn\'t complete: ' + cb.error);
  }
}

// ---- First sign-in / account switch ----
function askUpload(localCount: number, added: number, skipped: number): Promise<boolean> {
  byId('uploadTitle').textContent = 'Upload your ' + plural(localCount, 'save') + ' to your account?';
  byId('uploadText').textContent =
    'They\'ll be added to anything already in your account. ' +
    (skipped ? plural(skipped, 'link') + ' already there will be skipped, ' : 'Duplicates are skipped, ') +
    'and folders with the same name are combined' + (added ? ' (' + plural(added, 'new link') + ').' : '.') +
    ' Your copy on this device is kept until the upload finishes.';
  byId('uploadError').hidden = true;
  openModal(byId('uploadModal'));
  return new Promise((resolve) => {
    let settled = false;
    const done = (v: boolean) => { if (settled) return; settled = true; resolve(v); };
    byId('uploadConfirmBtn').onclick = () => done(true);
    byId('uploadLaterBtn').onclick = () => { done(false); closeModal(byId('uploadModal')); };
    onModalClose(byId('uploadModal'), () => done(false));
  });
}

/** Another tab changed whose saves this device holds, so what's in memory here is older. */
async function reloadSaves(): Promise<void> {
  stopSync('signed-out');
  setAccountLink(null);
  setSyncState({ status: 'syncing', message: 'Connecting your account…' });
  // Runs before the re-render, which stays in the current view.
  const leave = store.subscribe(() => { if (view.mode === 'folder' && !store.folder(view.folderId)) go('all'); });
  try { await store.reload(); } finally { leave(); }
}

/** This tab tried to write or sync the saves of an account this device no longer holds. */
async function accountMoved(lost: 'save' | 'change' | null): Promise<void> {
  if (lost === 'save') showToast('Not saved. The account on this device was changed in another tab, so this page was out of date. Please save it again.', false, undefined, 10_000);
  else if (lost) showToast('The account on this device was changed in another tab. Changes made here since then were not saved.', false, undefined, 6000);
  try {
    const linked = await linkedUserId();
    // Connecting checks for this itself, and store.owner is right again after the first of several refusals.
    if (connecting || linked === store.owner) return;
    const u = currentUser();
    if (u && u.id === linked) { await connectAccount(u); return; }
    // The sign-in or sign-out that goes with it reaches this tab by itself. Until
    // then `u` may be the last person, who must not be connected again.
    await reloadSaves();
    if (!connecting) stopSync(store.owner ? 'signed-out' : 'local');
  } catch (e) { store.onPersistError(e); }
}

let connecting = false;
/** Links this device's data with the signed-in account (runs on every sign-in). */
async function connectAccount(u: AuthUser, forcePrompt = false): Promise<void> {
  if (connecting) return;
  connecting = true;
  let overtaken = false;
  try { overtaken = await linkAccount(u, forcePrompt); } finally { connecting = false; }
  // While a question was open here, another tab may have signed out or
  // switched. That sign-in found this one still busy, so it starts now.
  const now = currentUser();
  if (now?.id !== u.id) stopSync(store.owner ? 'signed-out' : 'local');
  else if (!overtaken) return;
  if (now) await connectAccount(now);
}

/**
 * Uploads the saves on this device and mirrors the account. Another tab, or this one, may save while the
 * question is open and while the upload runs, so it reads them again and starts over until nothing was missed.
 */
async function uploadGuestSaves(userId: string, account: AccountData, overtaken: () => Promise<boolean>): Promise<MergeOutcome> {
  const ids = new Map<string, string>();
  const newId = (id: string) => ids.get(id) ?? ids.set(id, crypto.randomUUID()).get(id)!;
  for (;;) {
    await store.reload();
    if (await overtaken()) throw new AccountMovedError();
    const seen = store.snapshot(true);
    const merge = mergeGuestIntoAccount(seen, account.snapshot, userId, Date.now(), newId);
    try {
      await adoptAccount(userId, account, merge, seen);
      return merge;
    } catch (e) { if (!(e instanceof SavedMeanwhileError)) throw e; }
  }
}

/** Returns true if the account or the saves here changed meanwhile, and it stopped without acting. */
async function linkAccount(u: AuthUser, forcePrompt: boolean): Promise<boolean> {
  let linked = store.owner;
  const overtaken = async () => (await linkedUserId()) !== linked || currentUser()?.id !== u.id;
  try {
    if (await linkedUserId() !== linked) await reloadSaves();
    linked = store.owner;
    if (await overtaken()) return true;
    if (linked === u.id && !forcePrompt) {
      startSync(u.id);
      connectedTo(u);
      return false;
    }

    setSyncState({ status: 'syncing', message: 'Connecting your account…' });
    const account = await fetchAccount();
    if (await overtaken()) return true;
    if (!linked) {
      // Other tabs don't tell this one what a guest saves in them.
      await store.reload();
      if (await overtaken()) return true;
    }
    const seen = store.snapshot(true);

    if (linked && linked !== u.id) {
      // This device mirrors a different account. Its data lives in that
      // account's cloud; only unsynced edits would be lost.
      const pending = (await store.db.outboxAll()).length;
      if (pending) {
        const ok = await confirmDialog({
          title: 'Switch accounts?',
          message: 'This device has ' + plural(pending, 'unsynced change') + ' from another account. Switching to ' + (u.email || 'this account') + ' will discard those changes.',
          detail: 'You can use Backup & import to save a copy first.',
          confirmLabel: 'Switch account',
          danger: true,
        });
        if (await overtaken()) return true;
        if (!ok) {
          await signOut();
          return false;
        }
      }
      await adoptAccount(u.id, account);
      go('all');
      showToast('Signed in as ' + (u.email || 'your account'), true);
      connectedTo(u);
      return false;
    }

    if (hasGuestData(seen)) {
      const expected = mergeGuestIntoAccount(seen, account.snapshot, u.id);
      const ok = await askUpload(countLive(seen), expected.addedLinks, expected.skippedDuplicates);
      if (await overtaken()) { closeModal(byId('uploadModal')); return true; }
      if (!ok) { stopSync('pending-link'); setAccountLink(u.id, 'declined'); return false; }
      const btn = byId<HTMLButtonElement>('uploadConfirmBtn');
      try {
        const merge = await runButtonProgress(btn, () => uploadGuestSaves(u.id, account, overtaken), {
          workingLabel: 'Uploading…',
          doneLabel: 'Uploaded',
        });
        closeModal(byId('uploadModal'));
        go('all');
        showToast('Uploaded ' + plural(merge.addedLinks, 'link') +
          (merge.skippedDuplicates ? ' (' + merge.skippedDuplicates + ' already there)' : ''), true);
        connectedTo(u);
      } catch (e) {
        if (await overtaken()) { closeModal(byId('uploadModal')); return true; }
        const err = byId('uploadError');
        err.textContent = 'Upload failed - nothing was changed on this device. ' + ((e as Error)?.message || '');
        err.hidden = false;
        stopSync('pending-link', 'Upload failed - your saves are still on this device');
        setAccountLink(u.id, 'declined');
      }
      return false;
    }

    await adoptAccount(u.id, account, undefined, seen);
    go('all');
    connectedTo(u);
  } catch (e) {
    // The first saves on this device, just made in another tab: now there is something to ask about.
    if (e instanceof SavedMeanwhileError) return linkAccount(u, forcePrompt);
    if (await overtaken().catch(() => false)) return true;
    setSyncState({ status: 'error', message: (e as Error)?.message });
    setAccountLink(u.id, 'failed');
  }
  return false;
}

/** Asks again to upload the saves on this device, after an earlier "Not now". */
export function uploadSaves(): void {
  const u = currentUser();
  if (u) void connectAccount(u, true);
}

let handledUserId: string | null | undefined;
async function onUser(u: AuthUser | null): Promise<void> {
  const id = u?.id ?? null;
  if (id === handledUserId) return;
  handledUserId = id;
  renderAccount(u);
  setAccountLink(null);
  accountListeners.forEach((fn) => fn(u));
  stopSync(store.owner ? 'signed-out' : 'local'); // it would go on for the last person
  if (u) await connectAccount(u);
}

// ---- Sign out / delete ----
/** Returns false if that failed: the saves are then still here, and still the account's. */
async function forgetAccount(removeSaves: boolean): Promise<boolean> {
  setAccountLink(null);
  if (removeSaves) {
    clearByokStorage();
    byokKeyChanged();
    await store.db.vectorsClear().catch(() => {});
  }
  try {
    await unlinkAccount(removeSaves ? freshInboxSnapshot() : undefined);
    return true;
  } catch { return false; }
}
const NOT_REMOVED = 'your saves could not be removed and are still on this device. To remove them, clear Backpocket\'s site data in your browser settings.';

async function doSignOut(removeLocal: boolean): Promise<void> {
  if (removeLocal) {
    const pending = (await store.db.outboxAll()).length;
    const ok = await confirmDialog({
      title: 'Sign out and remove from this device?',
      message: pending
        ? plural(pending, 'change') + ' have not synced yet and will be lost if you remove local data.'
        : 'Your saves will be removed from this browser, while staying safely in your cloud account.',
      confirmLabel: 'Sign out & remove',
      danger: true,
    });
    if (!ok) return;
  }
  await signOut();
  let removed = true;
  if (removeLocal) {
    removed = await forgetAccount(true);
    go('all');
    stopSync(store.owner ? 'signed-out' : 'local');
  }
  closeModal(byId('settingsModal'));
  if (!removed) showToast('Signed out, but ' + NOT_REMOVED, false, undefined, 15_000);
  else showToast(removeLocal ? 'Signed out and removed from this device' : 'Signed out', true);
}

async function deleteAccount(): Promise<void> {
  const u = currentUser();
  if (!u) return;
  const firstOk = await confirmDialog({
    title: 'Delete your Backpocket account?',
    message: 'This permanently deletes your account and everything stored in the cloud.',
    detail: 'This cannot be undone.',
    confirmLabel: 'Continue',
    danger: true,
  });
  if (!firstOk) return;
  const finalOk = await confirmDialog({
    title: 'Final check',
    message: 'Permanently delete ' + (u.email || 'your account') + ' and all of its cloud data?',
    detail: 'After deletion, you can choose whether to keep a local copy on this device.',
    confirmLabel: 'Delete account permanently',
    danger: true,
  });
  if (!finalOk) return;
  try {
    const token = await accessToken();
    const res = await fetch(functionUrl('delete-account'), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, apikey: SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (!res.ok) throw new Error('the server said ' + res.status);
  } catch (e) {
    showToast('Couldn\'t delete the account - ' + ((e as Error)?.message || 'try again'), false, undefined, 6000);
    return;
  }
  const keep = await confirmDialog({
    title: 'Account deleted',
    message: 'Would you like to keep a local copy of your saves on this device without an account?',
    confirmLabel: 'Keep local copy',
    cancelLabel: 'Clear this device',
    danger: false,
  });
  const done = await forgetAccount(!keep);
  await signOut().catch(() => {});
  closeModal(byId('settingsModal'));
  go('all');
  stopSync(store.owner ? 'signed-out' : 'local');
  if (done) showToast('Account deleted', true);
  else {
    showToast('Your account was deleted, but ' + (keep
      ? 'this device could not finish keeping your saves. They are still here for now. Save a copy with Backup & import before you sign in again.'
      : NOT_REMOVED), false, undefined, 15_000);
  }
}

export async function initAccount(): Promise<void> {
  renderStatus();
  onSyncState(renderStatus);
  setInterval(() => { if (syncState().status === 'synced') renderStatus(); }, 30_000);
  renderAccount(null);
  if (!CLOUD_CONFIGURED) return;

  byId('accountBtn').onclick = () => {
    if (currentUser()) { byId('settingsAccount').scrollIntoView({ behavior: 'smooth', block: 'start' }); return; }
    closeModal(byId('settingsModal'));
    openSignIn();
  };
  byId('accountCloseBtn').onclick = () => closeModal(byId('accountModal'));
  byId('googleSignInBtn').onclick = async () => {
    const btn = byId<HTMLButtonElement>('googleSignInBtn');
    btn.disabled = true;
    try { await signInWithGoogle(); } catch (e) {
      btn.disabled = false;
      const err = byId('accountError');
      err.textContent = navigator.onLine ? 'Couldn\'t start sign-in: ' + ((e as Error)?.message || 'unknown error') : 'You\'re offline. Connect to the internet to sign in.';
      err.hidden = false;
    }
  };

  installSyncTriggers();
  store.onAccountMoved = (lost) => void accountMoved(lost);
  if (store.owner) setSyncState({ status: 'signed-out' });

  try {
    const u = await initAuth();
    onAuthChange((next) => void onUser(next));
    explainCallbackProblem();
    await onUser(u);
  } catch (e) {
    setSyncState({ status: 'error', message: (e as Error)?.message });
  }
}
