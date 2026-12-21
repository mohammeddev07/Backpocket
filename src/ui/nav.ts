import { inboxId, moveFolderUpDown, moveLinks } from '../actions';
import { store } from '../data/store';
import { childrenOf } from '../data/tree';
import type { Folder } from '../data/types';
import { byId } from './dom';
import { confirmDeleteFolder, openFolderModal, openMoveFolder } from './folderDialogs';
import { setOdometerValue } from './interactions';
import { type MenuItem } from './menu';
import { closeModal } from './modal';
import { replay } from './motion';
import { showToast } from './toast';
import { go, setRenderer, view } from './view';

// App navigation: the tab bar (bottom on phones, sidebar on desktop). Also the
// folder menu shared by folder headers.

/** Extra folder-menu items registered by later features (e.g. "Make a plan"). */
const extraFolderItems: Array<(f: Folder) => MenuItem[]> = [];
export function addFolderMenuItems(fn: (f: Folder) => MenuItem[]): void { extraFolderItems.push(fn); }

export function folderMenuItems(folder: Folder): MenuItem[] {
  if (folder.isSystem) return extraFolderItems.flatMap((fn) => fn(folder));
  const siblings = childrenOf(store.liveFolders(), folder.parentId).filter((f) => !f.isSystem);
  const idx = siblings.findIndex((s) => s.id === folder.id);
  const items: MenuItem[] = [
    { label: 'Edit folder', onClick: () => openFolderModal(folder.id) },
    { label: 'New subfolder', onClick: () => openFolderModal(undefined, { parentId: folder.id }) },
  ];
  items.push(...extraFolderItems.flatMap((fn) => fn(folder)));
  if (idx > 0) items.push({ label: 'Move up', onClick: () => moveFolderUpDown(folder.id, -1) });
  if (idx < siblings.length - 1) items.push({ label: 'Move down', onClick: () => moveFolderUpDown(folder.id, 1) });
  items.push({ label: 'Move to…', onClick: () => openMoveFolder(folder.id) });
  items.push({ separator: true });
  items.push({ label: 'Delete folder', danger: true, onClick: () => confirmDeleteFolder(folder.id) });
  return items;
}

function renderTabbar(): void {
  const inbox = inboxId();
  const inInbox = view.mode === 'folder' && view.folderId === inbox;
  const active = byId('settingsModal').classList.contains('show') ? 'tabSettings'
    : inInbox ? 'tabInbox' : view.mode === 'revisit' ? 'tabRevisit' : view.mode === 'queue' ? 'tabQueue' : 'tabLibrary';
  for (const id of ['tabInbox', 'tabQueue', 'tabLibrary', 'tabRevisit', 'tabSettings']) {
    if (id === active) byId(id).setAttribute('aria-current', 'page');
    else byId(id).removeAttribute('aria-current');
  }
  const n = store.liveLinks().filter((l) => l.folderId === inbox).length;
  const badge = byId('tabInboxBadge');
  badge.hidden = !n;
  const label = n > 99 ? '99+' : String(n);
  if (badge.dataset.odoValue && badge.dataset.odoValue !== label) {
    // A brief bump says the count changed (restart the animation if it's mid-way).
    replay(badge, 'is-bump');
  }
  setOdometerValue(badge, label);
  // The name starts with what's on screen ("6 Inbox") so voice control users can say it.
  byId('tabInbox').setAttribute('aria-label', n ? label + ' Inbox ' + (n === 1 ? 'link' : 'links') : 'Inbox');
}

export function initNav(): void {
  setRenderer('nav', renderTabbar);
  const inboxBtn = byId('tabInbox');
  inboxBtn.onclick = () => go('folder', inboxId());
  byId('tabQueue').onclick = () => go('queue');
  byId('tabLibrary').onclick = () => go('all');
  byId('tabRevisit').onclick = () => go('revisit');

  // Allow dropping a dragged link card straight onto the Inbox tab.
  inboxBtn.addEventListener('dragover', (e) => {
    const d = view.dragging;
    if (!d || d.kind !== 'link') return;
    const link = store.link(d.id);
    if (!link || link.folderId === inboxId()) return;
    e.preventDefault();
    inboxBtn.classList.add('is-drop');
  });
  inboxBtn.addEventListener('dragleave', () => inboxBtn.classList.remove('is-drop'));
  inboxBtn.addEventListener('drop', (e) => {
    inboxBtn.classList.remove('is-drop');
    const d = view.dragging;
    if (!d || d.kind !== 'link') return;
    e.preventDefault();
    view.dragging = null;
    const link = store.link(d.id);
    const target = inboxId();
    if (!link || link.folderId === target) return;
    const prev = link.folderId;
    moveLinks([link.id], target);
    replay(inboxBtn, 'is-catching');
    showToast('Moved to Inbox', true, () => moveLinks([link.id], prev));
  });

  // On desktop the sidebar stays usable beside Settings: any other button steps out of it first.
  document.querySelector('.tabbar')!.addEventListener('click', (e) => {
    if (!(e.target as Element).closest('#tabSettings')) closeModal(byId('settingsModal'));
  }, true);
}
