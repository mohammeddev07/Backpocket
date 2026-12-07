import { backfillThumbnails } from '../actions';
import { THEME_KEY } from '../data/migrate';
import { store } from '../data/store';
import { byId, svgIcon } from './dom';
import { closeModal, onModalClose, openModal } from './modal';
import { renderMain, renderNav } from './view';

type ThemePref = 'system' | 'light' | 'dark';

const prefersDark = () => window.matchMedia('(prefers-color-scheme: dark)');

function resolveTheme(pref: ThemePref): 'light' | 'dark' {
  if (pref === 'light' || pref === 'dark') return pref;
  return prefersDark().matches ? 'dark' : 'light';
}

function currentThemePref(): ThemePref {
  return store.settings.theme ?? 'system';
}

/** Builds a keyboard-accessible segmented radiogroup with optional icons. */
function renderSegmented<T extends string>(
  el: HTMLElement,
  options: Array<{ value: T; label: string; icon?: string }>,
  active: T,
  onPick: (v: T) => void,
): void {
  el.replaceChildren();
  options.forEach((opt, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'radio');
    const selected = opt.value === active;
    b.setAttribute('aria-checked', String(selected));
    b.tabIndex = selected ? 0 : -1;
    if (opt.icon) b.appendChild(svgIcon(opt.icon));
    b.appendChild(document.createTextNode(opt.label));
    b.onclick = () => onPick(opt.value);
    b.onkeydown = (e) => {
      const next = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? options[(i + 1) % options.length]
        : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? options[(i - 1 + options.length) % options.length] : null;
      if (!next) return;
      e.preventDefault();
      onPick(next.value);
      setTimeout(() => el.querySelector<HTMLElement>('[aria-checked="true"]')?.focus());
    };
    el.appendChild(b);
  });
}

// ---- Theme ----
export function applyTheme(theme: 'light' | 'dark'): void {
  document.documentElement.setAttribute('data-theme', theme);
  // Browser/status-bar colour follows the in-app theme, not just the OS one.
  document.querySelectorAll('meta[name="theme-color"]').forEach((m) => m.setAttribute('content', theme === 'dark' ? '#090a0c' : '#f6f5f3'));
}

function renderThemePicker(): void {
  const seg = byId('themeSeg');
  renderSegmented<ThemePref>(
    seg,
    [
      { value: 'system', label: 'System' },
      { value: 'light', label: 'Light', icon: 'sun' },
      { value: 'dark', label: 'Dark', icon: 'moon' },
    ],
    currentThemePref(),
    (pref) => {
      const saved: 'light' | 'dark' | null = pref === 'system' ? null : pref;
      store.setSettings({ theme: saved });
      // Mirror to localStorage: the inline <head> script reads it before first paint.
      try {
        if (saved) localStorage.setItem(THEME_KEY, saved);
        else localStorage.removeItem(THEME_KEY);
      } catch { /* ignore */ }
      const next = resolveTheme(pref);
      const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const doc = document as Document & { startViewTransition?: (cb: () => void) => void };
      if (doc.startViewTransition && !reduceMotion) doc.startViewTransition(() => applyTheme(next));
      else applyTheme(next);
      renderThemePicker();
    },
  );
}

function renderLayoutPicker(): void {
  renderSegmented<'list' | 'grid'>(
    byId('layoutSeg'),
    [
      { value: 'list', label: 'List', icon: 'list' },
      { value: 'grid', label: 'Grid', icon: 'grid' },
    ],
    store.settings.libraryLayout,
    (libraryLayout) => {
      if (store.settings.libraryLayout === libraryLayout) return;
      store.setSettings({ libraryLayout });
      renderLayoutPicker();
    },
  );
}

function renderStats(): void {
  const links = store.liveLinks();
  const folders = store.liveFolders().filter((f) => !f.isSystem);
  const done = links.filter((l) => l.status === 'done').length;
  byId('statLinks').textContent = String(links.length);
  byId('statFolders').textContent = String(folders.length);
  byId('statDone').textContent = String(done);
}

export function initTheme(): void {
  applyTheme(resolveTheme(currentThemePref()));
  renderThemePicker();
  prefersDark().addEventListener('change', () => {
    if (store.settings.theme === null) applyTheme(resolveTheme('system'));
  });
}

// ---- Settings page ----
// A full-screen page with its own history entry, so the phone's back gesture
// (and the browser's Back) closes it like any other screen.
let pushedEntry = false;
export function openSettings(): void {
  const page = byId('settingsModal');
  if (page.classList.contains('show')) return;
  renderStats();
  renderThemePicker();
  renderLayoutPicker();
  openModal(page);
  history.pushState({ bpSettings: true }, '');
  pushedEntry = true;
  renderNav();
}

export function initSettings(): void {
  const settingsModal = byId('settingsModal');
  byId('meBtn').onclick = openSettings;
  byId('tabSettings').onclick = openSettings;
  byId('closeSettingsBtn').onclick = () => closeModal(settingsModal);
  // A reload while Settings was open keeps that entry's state; it's not ours any more.
  if (history.state?.bpSettings) history.replaceState(null, '');
  onModalClose(settingsModal, () => {
    renderNav();
    if (pushedEntry) { pushedEntry = false; history.back(); }
  });
  window.addEventListener('popstate', () => { pushedEntry = false; closeModal(settingsModal); });
  // Rows that open another dialog (Backup & import) step out of Settings first.
  settingsModal.addEventListener('click', (e) => {
    if ((e.target as Element).closest('[data-leaves-settings]')) closeModal(settingsModal);
  }, true);

  // Privacy: local-icons-only toggle.
  const toggle = byId<HTMLInputElement>('faviconPrivacyToggle');
  toggle.checked = store.settings.localIconsOnly;
  toggle.addEventListener('change', () => {
    store.setSettings({ localIconsOnly: toggle.checked });
    renderMain();
    if (!toggle.checked) void backfillThumbnails();
  });

  renderStats();
  renderLayoutPicker();
  store.subscribe(() => {
    if (!settingsModal.classList.contains('show')) return;
    renderStats();
    renderLayoutPicker();
  });
}

// ---- Install ----
// Android lists Backpocket in the share sheet only when Chrome installs it as
// a real app (WebAPK). "Add to home screen → Create shortcut" and Brave's
// home-screen shortcuts never register the share target, so offer Chrome's
// install flow directly, and tell Brave-on-Android users where to install.
interface BeforeInstallPromptEvent extends Event { prompt(): Promise<void>; userChoice: Promise<unknown> }

export function initInstall(): void {
  const installBtn = byId('installBtn');
  const installHint = byId('installHint');
  let deferredInstall: BeforeInstallPromptEvent | null = null;
  const braveOnAndroid = !!(navigator as Navigator & { brave?: unknown }).brave && /Android/i.test(navigator.userAgent);
  window.addEventListener('beforeinstallprompt', (e) => {
    if (braveOnAndroid) return; // its install is a shortcut - the hint below explains instead
    e.preventDefault();
    deferredInstall = e as BeforeInstallPromptEvent;
    installBtn.hidden = false;
  });
  installBtn.onclick = async () => {
    if (!deferredInstall) return;
    void deferredInstall.prompt();
    await deferredInstall.userChoice;
    deferredInstall = null;
    installBtn.hidden = true;
  };
  window.addEventListener('appinstalled', () => { deferredInstall = null; installBtn.hidden = true; });
  if (braveOnAndroid && !window.matchMedia('(display-mode: standalone)').matches) {
    installHint.textContent = 'To share links into Backpocket from other apps, open this page in Chrome and install it from there. Brave on Android can only add a home-screen shortcut, which Android doesn\'t list in the share menu.';
    installHint.hidden = false;
  }
}
