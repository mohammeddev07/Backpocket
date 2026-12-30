import { inboxId } from '../actions';
import { COLORS } from '../data/migrate';
import { store } from '../data/store';
import { flattenTree, pathLabel } from '../data/tree';
import type { Link } from '../data/types';
import { displayTitle } from '../data/urlMeta';
import { domainOf } from '../platform';
import { openBackupModal } from './backupModal';
import { byId, svgIcon } from './dom';
import { openFolderModal } from './folderDialogs';
import { libraryLayout, setLibraryLayout } from './libraryLayout';
import { openLink } from './list';
import { closeModal, openModal } from './modal';
import { openSaveSheet } from './saveBox';
import { openSettings, toggleTheme } from './settings';
import { go } from './view';

// Quick Jump command palette (Cmd+K / Ctrl+K): jump to any view, folder,
// recent/matching link, or common action in a couple of keystrokes.

interface CommandEntry {
  id: string;
  group: string;
  title: string;
  sub?: string;
  kbd?: string;
  icon?: string;
  dotColor?: string;
  keywords: string;
  run: () => void;
}

/** Per save, so a keystroke doesn't parse every URL again. A changed save is a new object. */
const linkTexts = new WeakMap<Link, { title: string; text: string }>();
function linkText(l: Link): { title: string; text: string } {
  let known = linkTexts.get(l);
  if (!known) {
    const title = displayTitle(l);
    known = { title, text: [title, l.note || '', l.url, l.platform, ...l.tags].join(' ') };
    linkTexts.set(l, known);
  }
  return known;
}

let entries: CommandEntry[] = [];
let activeIdx = 0;

function isMac(): boolean {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
}

function toggleThemeQuick(): void {
  toggleTheme();
}

function buildEntries(rawQuery: string): CommandEntry[] {
  const q = rawQuery.trim().toLowerCase();
  const terms = q.split(/\s+/).filter(Boolean);
  const matches = (hay: string) => terms.every((t) => hay.toLowerCase().includes(t));

  const folders = store.liveFolders();
  const links = store.liveLinks();
  const inbox = inboxId();
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  const isGrid = libraryLayout() === 'grid';

  const core: CommandEntry[] = [
    { id: 'v-queue', group: 'Jump to', title: 'Daily Queue', sub: 'Today\'s five picks', icon: 'queue', keywords: 'daily queue home today streak', run: () => go('queue') },
    { id: 'v-inbox', group: 'Jump to', title: 'Inbox', sub: 'Unsorted saves', icon: 'inbox', keywords: 'inbox unsorted', run: () => go('folder', inbox) },
    { id: 'v-lib', group: 'Jump to', title: 'Library', sub: 'All folders and saves', icon: 'folder', keywords: 'library all saves bookmarks', run: () => go('all') },
    { id: 'v-rev', group: 'Jump to', title: 'Revisit', sub: 'Forgotten unopened links', icon: 'clock', keywords: 'revisit old forgotten unopened', run: () => go('revisit') },
    { id: 'v-fav', group: 'Jump to', title: 'Favorites', sub: 'Starred links', icon: 'star', keywords: 'favorites starred', run: () => go('favorites') },
  ];

  const actions: CommandEntry[] = [
    { id: 'a-save', group: 'Actions', title: 'Save a link', kbd: 'N', icon: 'plus', keywords: 'save add new link url bookmark', run: () => openSaveSheet() },
    { id: 'a-folder', group: 'Actions', title: 'New folder', icon: 'folder', keywords: 'create new folder subfolder', run: () => openFolderModal() },
    {
      id: 'a-layout', group: 'Actions',
      title: isGrid ? 'Switch to list view' : 'Switch to grid view',
      icon: isGrid ? 'list' : 'grid',
      keywords: 'layout grid list view cards rows',
      run: () => setLibraryLayout(isGrid ? 'list' : 'grid'),
    },
    {
      id: 'a-theme', group: 'Actions',
      title: isDark ? 'Switch to light theme' : 'Switch to dark theme',
      icon: isDark ? 'sun' : 'moon',
      keywords: 'theme dark light mode appearance',
      run: toggleThemeQuick,
    },
    { id: 'a-backup', group: 'Actions', title: 'Backup & import', icon: 'upload', keywords: 'backup export import json html bookmarks', run: () => openBackupModal() },
    { id: 'a-settings', group: 'Actions', title: 'Open Settings', icon: 'user', keywords: 'settings preferences account sync ai reminders privacy', run: () => openSettings() },
  ];

  const folderEntries: CommandEntry[] = flattenTree(folders)
    .filter(({ folder }) => !folder.isSystem)
    .map(({ folder }) => {
      const fullPath = pathLabel(folders, folder.id);
      return {
        id: 'f-' + folder.id,
        group: 'Folders',
        title: folder.name,
        sub: folder.parentId ? fullPath : 'Folder',
        dotColor: folder.color || COLORS[0],
        keywords: 'folder ' + fullPath,
        run: () => go('folder', folder.id),
      };
    });

  const paths = new Map(folders.map((f) => [f.id, pathLabel(folders, f.id)]));
  const linkPool = [...links].sort((a, b) => b.createdAt - a.createdAt);
  const linkEntries: CommandEntry[] = [];
  for (const l of linkPool) {
    const { title, text } = linkText(l);
    const folderPath = paths.get(l.folderId) ?? '';
    const hay = text + ' ' + folderPath;
    if (terms.length && !matches(hay)) continue;
    linkEntries.push({
      id: 'l-' + l.id,
      group: 'Saved links',
      title,
      sub: folderPath + ' · ' + domainOf(l.url),
      icon: 'external',
      keywords: hay,
      run: () => openLink(l),
    });
    if (linkEntries.length >= (terms.length ? 12 : 4)) break;
  }

  if (!terms.length) {
    return [...core, ...folderEntries.slice(0, 8), ...actions, ...linkEntries];
  }
  return [
    ...folderEntries.filter((e) => matches(e.title + ' ' + e.keywords)),
    ...core.filter((e) => matches(e.title + ' ' + e.keywords)),
    ...actions.filter((e) => matches(e.title + ' ' + e.keywords)),
    ...linkEntries,
  ];
}

function renderPalette(): void {
  const input = byId<HTMLInputElement>('cmdInput');
  const list = byId('cmdList');
  const empty = byId('cmdEmpty');
  entries = buildEntries(input.value);
  activeIdx = Math.min(activeIdx, Math.max(0, entries.length - 1));
  list.replaceChildren();

  if (!entries.length) {
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    list.hidden = true;
    empty.hidden = false;
    return;
  }

  input.setAttribute('aria-expanded', 'true');
  list.hidden = false;
  empty.hidden = true;

  let currentGroup = '';
  let sectionEl: HTMLDivElement | null = null;
  entries.forEach((entry, idx) => {
    if (entry.group !== currentGroup || !sectionEl) {
      currentGroup = entry.group;
      sectionEl = document.createElement('div');
      sectionEl.className = 'cmd-section';
      sectionEl.setAttribute('role', 'group');
      sectionEl.setAttribute('aria-label', currentGroup);
      const head = document.createElement('div');
      head.className = 'cmd-group';
      head.setAttribute('aria-hidden', 'true');
      head.textContent = currentGroup;
      sectionEl.appendChild(head);
      list.appendChild(sectionEl);
    }
    const item = document.createElement('div');
    const optId = 'cmd-opt-' + entry.id;
    item.id = optId;
    item.className = 'cmd-item';
    item.setAttribute('role', 'option');
    const selected = idx === activeIdx;
    item.setAttribute('aria-selected', String(selected));
    if (selected) input.setAttribute('aria-activedescendant', optId);

    if (entry.dotColor) {
      const dot = document.createElement('span');
      dot.className = 'dot cmd-dot';
      dot.style.setProperty('--c', entry.dotColor);
      item.appendChild(dot);
    } else if (entry.icon) {
      const ic = document.createElement('span');
      ic.className = 'cmd-icon';
      ic.appendChild(svgIcon(entry.icon));
      item.appendChild(ic);
    }

    const text = document.createElement('span');
    text.className = 'cmd-text';
    const t = document.createElement('span');
    t.className = 'cmd-title';
    t.textContent = entry.title;
    text.appendChild(t);
    if (entry.sub) {
      const s = document.createElement('span');
      s.className = 'cmd-sub';
      s.textContent = entry.sub;
      text.appendChild(s);
    }
    item.appendChild(text);

    if (entry.kbd) {
      const k = document.createElement('kbd');
      k.className = 'cmd-kbd';
      k.textContent = entry.kbd;
      item.appendChild(k);
    }

    item.onmouseenter = () => {
      if (activeIdx === idx) return;
      activeIdx = idx;
      syncActiveOption(false);
    };
    item.onmousedown = (e) => e.preventDefault();
    item.onclick = () => executeEntry(idx);
    sectionEl.appendChild(item);
  });
}

function syncActiveOption(scroll = true): void {
  const input = byId<HTMLInputElement>('cmdInput');
  const options = Array.from(byId('cmdList').querySelectorAll<HTMLElement>('.cmd-item'));
  options.forEach((el, i) => {
    const sel = i === activeIdx;
    el.setAttribute('aria-selected', String(sel));
    if (sel) {
      input.setAttribute('aria-activedescendant', el.id);
      if (scroll) el.scrollIntoView({ block: 'nearest' });
    }
  });
}

function executeEntry(idx: number): void {
  const entry = entries[idx];
  if (!entry) return;
  closeModal(byId('cmdModal'));
  // Close Settings if jumping elsewhere from inside it.
  if (entry.id !== 'a-settings' && byId('settingsModal').classList.contains('show')) {
    closeModal(byId('settingsModal'));
  }
  entry.run();
}

export function openCommandPalette(): void {
  const modal = byId('cmdModal');
  const input = byId<HTMLInputElement>('cmdInput');
  input.value = '';
  activeIdx = 0;
  renderPalette();
  openModal(modal);
  setTimeout(() => input.focus(), 40);
}

export function initCommandPalette(): void {
  const modal = byId('cmdModal');
  const input = byId<HTMLInputElement>('cmdInput');
  const mac = isMac();
  const kbdHint = document.getElementById('sideCmdKbd');
  if (kbdHint) kbdHint.dataset.key = mac ? '⌘K' : 'Ctrl K';
  const settingsKbd = document.getElementById('settingsCmdKbd');
  if (settingsKbd && !mac) settingsKbd.innerHTML = '<kbd>Ctrl</kbd> <kbd>K</kbd>';

  document.getElementById('tabCommand')?.addEventListener('click', openCommandPalette);

  input.addEventListener('input', () => {
    activeIdx = 0;
    renderPalette();
  });

  input.addEventListener('keydown', (e) => {
    if (!entries.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      activeIdx = (activeIdx + 1) % entries.length;
      syncActiveOption();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      activeIdx = (activeIdx - 1 + entries.length) % entries.length;
      syncActiveOption();
    } else if (e.key === 'Home') {
      e.preventDefault();
      activeIdx = 0;
      syncActiveOption();
    } else if (e.key === 'End') {
      e.preventDefault();
      activeIdx = entries.length - 1;
      syncActiveOption();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      executeEntry(activeIdx);
    }
  });

  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (modal.classList.contains('show')) closeModal(modal);
      else openCommandPalette();
    }
  });
}
