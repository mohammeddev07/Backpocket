import './styles/app.css';
import { backfillThumbnails } from './actions';
import { openLocalDb } from './data/localStore';
import { emptyOldVectors, migrateFromV1, upgradeLocalDb } from './data/migrate';
import { storageErrorMessage, store } from './data/store';
import { consumeSharePayload, firstSharedUrl } from './share/extractSharedUrl';
import { initAi } from './ai';
import { initAccount } from './ui/account';
import { initBackupModal } from './ui/backupModal';
import { initCommandPalette } from './ui/commandPalette';
import { initConfirmDialog } from './ui/confirmDialog';
import { byId } from './ui/dom';
import { initFiltersSheet } from './ui/filtersSheet';
import { initFolderDialogs } from './ui/folderDialogs';
import { initFolderPicker } from './ui/folderPicker';
import { initKeyboardInset } from './ui/keyboardInset';
import { initLinkEditor } from './ui/linkEditor';
import { initLibrary } from './ui/library';
import { initList } from './ui/list';
import { initVelocityTiltButtons } from './ui/interactions';
import { initMagneticButtons } from './ui/magnetic';
import { initQueue } from './ui/queue';
import { setupModalA11y } from './ui/modal';
import { confetti, replay } from './ui/motion';
import { applySharedPayload, initSaveBox, openSaveSheet, resetSaveTarget } from './ui/saveBox';
import { initIosHelp } from './ui/iosHelp';
import { initRecap } from './ui/recap';
import { initReminders, maybeNudge } from './ui/reminders';
import { initInstall, initSettings, initTheme } from './ui/settings';
import { startHistory } from './ui/history';
import { initNav } from './ui/nav';
import { showToast } from './ui/toast';
import { go, onNavigate, renderAll, scheduleRender, view } from './ui/view';

const MODALS = ['folderModal', 'pickerModal', 'filtersSheet', 'linkModal', 'backupModal', 'settingsModal', 'accountModal', 'uploadModal', 'byokModal', 'aiConsentModal', 'saveSheet', 'confirmModal', 'cmdModal'];

async function boot(): Promise<void> {
  // Read the share params first, so they're cleared from the address bar
  // even if something below is slow.
  const shared = consumeSharePayload(window);

  let ls: Storage | null = null;
  try { ls = window.localStorage; } catch { ls = null; }

  const db = await openLocalDb();
  let warning: string | undefined;
  if (!db.persistent) warning = "Browser storage is unavailable (private browsing?) - changes won't be saved this session.";
  try {
    const result = await migrateFromV1(ls, db);
    if (result.warning) warning = result.warning;
    await upgradeLocalDb(db);
  } catch (e) {
    warning = "Couldn't load your saved data - " + storageErrorMessage(e);
  }
  void emptyOldVectors(db).catch(() => {});
  await store.init(db);
  store.onPersistError = (e) => showToast("Couldn't save - " + storageErrorMessage(e), false);
  store.subscribe(scheduleRender);

  // Ask the browser not to evict our IndexedDB under storage pressure.
  if (db.persistent && navigator.storage?.persist) navigator.storage.persist().catch(() => {});

  initTheme();
  initMagneticButtons();
  initVelocityTiltButtons();
  initFolderPicker();
  initNav();
  initFolderDialogs();
  initFiltersSheet();
  initLinkEditor();
  initList();
  initLibrary();
  initQueue();
  initSaveBox();
  initKeyboardInset();
  initSettings();
  initBackupModal();
  initConfirmDialog();
  initCommandPalette();
  initReminders();
  initRecap();
  initInstall();
  initIosHelp(!!shared);
  MODALS.forEach((id) => setupModalA11y(byId(id)));
  onNavigate(resetSaveTarget);
  initDesktopShortcuts();
  initLogoEgg();
  document.getElementById('overviewSaveBtn')?.addEventListener('click', () => openSaveSheet());

  startHistory();
  renderAll();
  if (shared) applySharedPayload(shared);
  if (warning) showToast(warning, false, undefined, 6000);
  setTimeout(() => void backfillThumbnails(), 1500);
  // After any share/warning toast has had its moment.
  setTimeout(() => void maybeNudge(), shared || warning ? 7000 : 2500);
  // AI + account + sync load after the first render: guests never wait on them.
  initAi();
  void initAccount();
}

// Web affordances: "/" jumps to search, "n" starts a new save, and pasting a
// link anywhere outside a text field opens it in the Save sheet. All stand down
// while a dialog is open.
function initDesktopShortcuts(): void {
  const typing = (t: EventTarget | null) =>
    t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement ||
    (t instanceof HTMLElement && t.isContentEditable);
  const dialogOpen = () => !!document.querySelector('.modal-backdrop.show');

  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target) || dialogOpen()) return;
    if (e.key === 'Escape' && view.selectMode && !document.querySelector('.dropdown-menu:not(.is-closing)')) {
      e.preventDefault();
      view.selectMode = false;
      view.selectedIds.clear();
      renderAll();
      return;
    }
    if (e.key === 'n') { e.preventDefault(); openSaveSheet(); return; }
    if (e.key !== '/') return;
    const search = byId<HTMLInputElement>('searchInput');
    if (search.offsetParent === null) {
      if (view.mode !== 'queue') return;
      e.preventDefault();
      go('all');
      search.focus();
      search.select();
      return;
    }
    e.preventDefault();
    search.focus();
    search.select();
  });

  document.addEventListener('paste', (e) => {
    if (typing(e.target) || dialogOpen()) return;
    const url = firstSharedUrl([e.clipboardData?.getData('text')]);
    if (!url) return;
    e.preventDefault();
    openSaveSheet(url);
  });
}

// A hidden hello: the logo gives a little squash when tapped, and five quick
// taps shake some confetti out of the pocket.
function initLogoEgg(): void {
  let taps = 0;
  let timer = 0;
  for (const mark of document.querySelectorAll('.appbar .brand-mark, .tabbar-brand .brand-mark')) {
    mark.addEventListener('click', () => {
      replay(mark, 'is-catching');
      clearTimeout(timer);
      timer = window.setTimeout(() => { taps = 0; }, 700);
      if (++taps < 5) return;
      taps = 0;
      confetti(mark);
      showToast('You found the secret pocket. Nothing in here but lint.', true);
    });
  }
}

// The opening animation fades itself out (CSS); drop the node once it has.
const splash = document.getElementById('splash');
splash?.addEventListener('animationend', (e) => { if (e.target === splash) splash.remove(); });

const booted = boot();

// Registers the offline app-shell worker. Only in production builds (Vite's
// dev server has no sw.js) and only in secure contexts, where it's available.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  // Not on the window's load event: a font or thumbnail that never answers holds that up.
  void booted.finally(() => {
    navigator.serviceWorker.register(import.meta.env.BASE_URL + 'sw.js').catch(() => {});
  });
}
