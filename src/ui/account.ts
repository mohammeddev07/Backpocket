import { accessToken, currentUser, initAuth, oauthCallbackInfo, onAuthChange, signInWithGoogle, signOut, type AuthUser } from '../cloud/auth';
import { byokKeyChanged } from '../ai/access';
import { clearByokStorage } from '../ai/byok';
import { functionUrl } from '../cloud/supabase';
import { CLOUD_CONFIGURED, SUPABASE_ANON_KEY } from '../config';
import { countLive, hasGuestData, mergeGuestIntoAccount } from '../data/accountMerge';
import { freshInboxSnapshot } from '../data/migrate';
import { store } from '../data/store';
import {
  adoptAccount, fetchAccount, installSyncTriggers, linkedUserId, onSyncState, requestSync, setSyncState,
  startSync, stopSync, syncState, unlinkAccount, type SyncState,
} from '../data/sync';
import { isIos, isStandalone } from '../platform';
import { openBackupModal } from './backupModal';
import { confirmDialog } from './confirmDialog';
import { byId, plural, svgIcon } from './dom';
import { relativeTime } from './format';
import { runButtonProgress } from './interactions';
import { closeModal, onModalClose, openModal } from './modal';
import { showToast } from './toast';
import { go } from './view';

// Account: Google sign-in, first-sign-in upload of guest data, sign out,
// account deletion, and the sync status line at the top of Settings.

type AccountListener = (u: AuthUser | null) => void;
const accountListeners: AccountListener[] = [];
/** Other features (AI) react to the signed-in account. */
export function onAccountChange(fn: AccountListener): void { accountListeners.push(fn); }

const freshSignInListeners: Array<(u: AuthUser) => void> = [];
let freshSignInHandled = false;
/** Runs once right after a Google OAuth redirect finishes connecting the account. */
export function onFreshSignIn(fn: (u: AuthUser) => void): void { freshSignInListeners.push(fn); }
function notifyFreshSignIn(u: AuthUser): void {
  if (freshSignInHandled) return;
  const cb = oauthCallbackInfo();
  if (!cb.isCallback || cb.error) return;
  freshSignInHandled = true;
  setTimeout(() => freshSignInListeners.forEach((fn) => fn(u)), 250);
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
    el.append(' · ', b);
  };
  el.dataset.status = s.status;
  byId('storageDot').dataset.status = s.status;
  switch (s.status) {
    case 'local': text('Stored on this browser'); break;
    case 'signed-out': text('Signed out · changes stay on this device'); break;
    case 'pending-link':
      text(s.message || 'Your local saves aren\'t in your account yet');
      action('Upload', () => { const u = currentUser(); if (u) void connectAccount(u, true); });
      break;
    case 'syncing': text(s.message || 'Syncing…'); break;
    case 'synced': text('Synced · ' + (s.lastSyncedAt ? relativeTime(s.lastSyncedAt) : 'just now')); break;
    case 'offline': text('Offline - changes will sync'); break;
    case 'error': text('Sync paused'); action('Retry', () => requestSync(0)); break;
  }
  if (s.message && s.status === 'error') el.title = s.message; else el.removeAttribute('title');
}

// ---- Settings: account card and Account section ----
const LOCAL_NOTICE = 'Backpocket doesn\'t keep a copy of your saves. Everything is stored locally in this browser on this device, so clearing site data or uninstalling removes it. Use Backup & import to keep a copy.';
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
  section.hidden = !CLOUD_CONFIGURED;
  const desc = byId('settingsAccountDesc');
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
  byId('dataNoticeTitle').textContent = u ? 'Where your data lives' : 'Your data stays on your device';
  byId('dataNoticeText').textContent = u
    ? 'Your saves are kept in this browser and, because you\'re signed in, synced to your Backpocket account so they show up on your other devices. You can sign out and remove them from this device, or delete your account and its cloud copy, below.'
    : LOCAL_NOTICE;
  if (u) {
    desc.textContent = 'Signed in as ' + (u.email || u.name) + '. Your saves sync across devices.';
    add('Sign out', () => void doSignOut(false));
    add('Sign out and remove from this device', () => void doSignOut(true));
    add('Export (.json)', () => { closeModal(byId('settingsModal')); openBackupModal(); });
    add('Delete my account and cloud data', () => void deleteAccount(), 'row-btn danger');
  } else {
    desc.textContent = 'You\'re using Backpocket without an account. Sign in to sync across devices.';
    add('Continue with Google', () => { closeModal(byId('settingsModal')); openSignIn(); }, 'row-btn accent');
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

let connecting = false;
/** Links this device's data with the signed-in account (runs on every sign-in). */
async function connectAccount(u: AuthUser, forcePrompt = false): Promise<void> {
  if (connecting) return;
  connecting = true;
  try {
    const linked = await linkedUserId();
    if (linked === u.id && !forcePrompt) { startSync(u.id); notifyFreshSignIn(u); return; }

    setSyncState({ status: 'syncing', message: 'Connecting your account…' });
    const account = await fetchAccount();
    const local = store.snapshot();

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
        if (!ok) {
          await signOut();
          return;
        }
      }
      await adoptAccount(u.id, account);
      go('all');
      showToast('Signed in as ' + (u.email || 'your account'), true);
      notifyFreshSignIn(u);
      return;
    }

    if (hasGuestData(local)) {
      const merge = mergeGuestIntoAccount(local, account.snapshot, u.id);
      const ok = await askUpload(countLive(local), merge.addedLinks, merge.skippedDuplicates);
      if (!ok) { stopSync('pending-link'); return; }
      const btn = byId<HTMLButtonElement>('uploadConfirmBtn');
      try {
        await runButtonProgress(btn, () => adoptAccount(u.id, account, merge), {
          workingLabel: 'Uploading…',
          doneLabel: 'Uploaded',
        });
        closeModal(byId('uploadModal'));
        go('all');
        showToast('Uploaded ' + plural(merge.addedLinks, 'link') +
          (merge.skippedDuplicates ? ' (' + merge.skippedDuplicates + ' already there)' : ''), true);
        notifyFreshSignIn(u);
      } catch (e) {
        const err = byId('uploadError');
        err.textContent = 'Upload failed - nothing was changed on this device. ' + ((e as Error)?.message || '');
        err.hidden = false;
        stopSync('pending-link', 'Upload failed - your saves are still on this device');
      }
      return;
    }

    await adoptAccount(u.id, account);
    go('all');
    notifyFreshSignIn(u);
  } catch (e) {
    setSyncState({ status: 'error', message: (e as Error)?.message });
  } finally {
    connecting = false;
  }
}

let handledUserId: string | null | undefined;
async function onUser(u: AuthUser | null): Promise<void> {
  const id = u?.id ?? null;
  if (id === handledUserId) return;
  handledUserId = id;
  renderAccount(u);
  accountListeners.forEach((fn) => fn(u));
  if (!u) {
    stopSync((await linkedUserId()) ? 'signed-out' : 'local');
    return;
  }
  await connectAccount(u);
}

// ---- Sign out / delete ----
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
  if (removeLocal) {
    clearByokStorage();
    byokKeyChanged(null);
    await store.db.vectorsClear().catch(() => {});
    await unlinkAccount();
    await store.replaceAll(freshInboxSnapshot());
    go('all');
    stopSync('local');
  }
  closeModal(byId('settingsModal'));
  showToast(removeLocal ? 'Signed out and removed from this device' : 'Signed out', true);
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
  await unlinkAccount();
  if (!keep) {
    clearByokStorage();
    byokKeyChanged(null);
    await store.db.vectorsClear().catch(() => {});
    await store.replaceAll(freshInboxSnapshot());
  }
  await signOut().catch(() => {});
  closeModal(byId('settingsModal'));
  go('all');
  stopSync('local');
  showToast('Account deleted', true);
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
  // A device already linked to an account keeps queueing edits even while
  // signed out, so they upload on the next sign-in.
  if (await linkedUserId()) { store.trackOutbox = true; setSyncState({ status: 'signed-out' }); }

  try {
    const u = await initAuth();
    onAuthChange((next) => void onUser(next));
    explainCallbackProblem();
    await onUser(u);
  } catch (e) {
    setSyncState({ status: 'error', message: (e as Error)?.message });
  }
}
