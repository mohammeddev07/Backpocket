import { inboxId, moveLinks, reorderFolder } from '../actions';
import { APP_CONFIG } from '../config';
import { COLORS } from '../data/migrate';
import { store } from '../data/store';
import { childrenOf, descendantIds } from '../data/tree';
import type { Folder, Link } from '../data/types';
import { platformIconSvg } from '../platform';
import { isRevisitCandidate } from '../search/filters';
import { byId, plural, svgIcon } from './dom';
import { openFolderModal } from './folderDialogs';
import { libraryLayout, setLibraryLayout, wideScreen } from './libraryLayout';
import { addRenderHook } from './list';
import { openMenu } from './menu';
import { replay } from './motion';
import { folderMenuItems } from './nav';
import { showToast } from './toast';
import { go, view } from './view';

// Library chrome around the link list: the view chips (All, Inbox, Revisit,
// Favorites), the folder card grid, and the list/grid layout toggle.

function renderChips(): void {
  const row = byId('viewChips');
  const inbox = inboxId();
  const inInbox = view.mode === 'folder' && view.folderId === inbox;
  // Inside a user folder the crumb leads back instead.
  row.hidden = (view.mode === 'folder' && !inInbox) || view.mode === 'queue';
  if (row.hidden) return;
  const links = store.liveLinks();
  const now = Date.now();
  const chips = [
    { label: 'All', n: links.length, active: view.mode === 'all', onClick: () => go('all') },
    { label: 'Inbox', n: links.filter((l) => l.folderId === inbox).length, active: inInbox, onClick: () => go('folder', inbox) },
    { label: 'Revisit', n: links.filter((l) => isRevisitCandidate(l, now, APP_CONFIG.revisitMinAgeDays)).length, active: view.mode === 'revisit', onClick: () => go('revisit') },
    { label: 'Favorites', n: links.filter((l) => l.favorite).length, active: view.mode === 'favorites', onClick: () => go('favorites') },
  ];
  row.replaceChildren(...chips.map((c) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip' + (c.active ? ' active' : '');
    if (c.active) b.setAttribute('aria-current', 'page');
    const count = document.createElement('span');
    count.className = 'chip-count';
    count.textContent = String(c.n);
    b.append(c.label + ' ', count);
    b.onclick = c.onClick;
    return b;
  }));
}

function folderCard(folder: Folder, count: number, subCount: number, idx: number, sampleLinks: Link[]): HTMLLIElement {
  const li = document.createElement('li');
  li.className = 'folder-card'
    + (view.navAnimating ? ' is-entering' : '')
    + (view.justSavedFolderId === folder.id ? ' is-just-saved' : '');
  li.dataset.folderId = folder.id;
  li.style.setProperty('--folder-color', folder.color || COLORS[0]);
  if (view.navAnimating) li.style.setProperty('--i', String(Math.min(idx, 6)));

  li.draggable = true;
  li.addEventListener('dragstart', (e) => {
    view.dragging = { kind: 'folder', id: folder.id };
    e.dataTransfer?.setData('text/plain', folder.name);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
    li.classList.add('is-dragging');
  });
  li.addEventListener('dragend', () => {
    view.dragging = null;
    li.classList.remove('is-dragging');
  });
  const clearDrop = () => li.classList.remove('is-drop', 'is-drop-before', 'is-drop-after');
  li.addEventListener('dragover', (e) => {
    const d = view.dragging;
    if (!d) return;
    if (d.kind === 'link') {
      const link = store.link(d.id);
      if (!link || link.folderId === folder.id) return;
      e.preventDefault();
      clearDrop();
      li.classList.add('is-drop');
    } else if (d.kind === 'folder' && d.id !== folder.id) {
      e.preventDefault();
      const rect = li.getBoundingClientRect();
      const after = e.clientX > rect.left + rect.width / 2;
      clearDrop();
      li.classList.add(after ? 'is-drop-after' : 'is-drop-before');
    }
  });
  li.addEventListener('dragleave', clearDrop);
  li.addEventListener('drop', (e) => {
    const d = view.dragging;
    const after = li.classList.contains('is-drop-after');
    clearDrop();
    if (!d) return;
    e.preventDefault();
    view.dragging = null;
    if (d.kind === 'link') {
      const link = store.link(d.id);
      if (!link || link.folderId === folder.id) return;
      const prevFolderId = link.folderId;
      view.justSavedFolderId = folder.id;
      setTimeout(() => { if (view.justSavedFolderId === folder.id) view.justSavedFolderId = null; }, 1000);
      moveLinks([link.id], folder.id);
      showToast('Moved to ' + folder.name, true, () => moveLinks([link.id], prevFolderId));
    } else if (d.kind === 'folder' && d.id !== folder.id) {
      reorderFolder(d.id, folder.id, after ? 'after' : 'before');
    }
  });

  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'folder-card-btn';
  open.style.setProperty('--folder-color', folder.color || COLORS[0]);
  const name = document.createElement('span');
  name.className = 'folder-card-name';
  name.textContent = folder.name;
  const n = document.createElement('span');
  n.className = 'folder-card-count';
  n.textContent = plural(count, 'save') + (subCount > 0 ? ' · ' + plural(subCount, 'subfolder') : '');
  const metaRow = document.createElement('span');
  metaRow.className = 'folder-card-meta';
  metaRow.appendChild(n);
  if (sampleLinks.length) {
    const stack = document.createElement('span');
    stack.className = 'avatar-stack';
    stack.setAttribute('aria-hidden', 'true');
    sampleLinks.slice(0, 3).forEach((l, si) => {
      const face = document.createElement('span');
      face.className = 'avatar-stack-item';
      face.style.setProperty('--si', String(si));
      face.innerHTML = platformIconSvg(l.platform);
      stack.appendChild(face);
    });
    metaRow.appendChild(stack);
  }
  open.append(svgIcon('folder'), name, metaRow);
  open.onclick = () => go('folder', folder.id);

  const kebab = document.createElement('button');
  kebab.type = 'button';
  kebab.className = 'folder-card-kebab';
  kebab.setAttribute('aria-label', 'Folder actions for ' + folder.name);
  kebab.setAttribute('aria-haspopup', 'menu');
  kebab.setAttribute('aria-expanded', 'false');
  kebab.appendChild(svgIcon('dots'));
  kebab.onclick = () => openMenu(kebab, folderMenuItems(folder));
  li.append(open, kebab);
  return li;
}

function newFolderCard(parentId: string | null): HTMLLIElement {
  const li = document.createElement('li');
  li.className = 'folder-card is-new';
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'folder-card-btn';
  b.append(svgIcon('plus'), document.createTextNode(parentId ? 'New subfolder' : 'New folder'));
  b.onclick = () => openFolderModal(undefined, { parentId });
  li.appendChild(b);
  return li;
}

function renderFolders(): void {
  const section = byId('folderSection');
  const linksHeading = byId('linksSectionTitle');
  const inUserFolder = view.mode === 'folder' && !store.folder(view.folderId)?.isSystem;
  const parentId = inUserFolder ? view.folderId : null;
  const browsing = !view.query.trim() && !view.related && !view.selectMode && !byId('listToolbar').hidden;
  const folders = store.liveFolders();
  const kids = childrenOf(folders, parentId).filter((f) => !f.isSystem);
  // Library always offers "New folder"; a folder only shows its grid when it has subfolders.
  section.hidden = !browsing || !(view.mode === 'all' || (inUserFolder && kids.length));
  const hasLinks = !!byId('linksList').querySelector('.link-item, .link-waiting');
  linksHeading.hidden = section.hidden || !hasLinks;
  if (section.hidden) return;
  byId('folderSectionTitle').textContent = inUserFolder ? 'Folders' : 'My folders';

  const linksByFolder = new Map<string, Link[]>();
  for (const l of store.liveLinks()) {
    const arr = linksByFolder.get(l.folderId);
    if (arr) arr.push(l); else linksByFolder.set(l.folderId, [l]);
  }
  const collectLinks = (id: string): Link[] => [id, ...descendantIds(folders, id)].flatMap((x) => linksByFolder.get(x) || []);
  const sampleFor = (id: string): Link[] => {
    const all = collectLinks(id);
    const seen = new Set<string>();
    const picked: Link[] = [];
    for (const l of all) {
      if (seen.has(l.platform)) continue;
      seen.add(l.platform);
      picked.push(l);
      if (picked.length === 3) break;
    }
    return picked.length ? picked : all.slice(0, 3);
  };
  const subCountOf = (id: string) => childrenOf(folders, id).filter((c) => !c.isSystem).length;
  byId('folderGrid').replaceChildren(
    ...kids.map((f, i) => folderCard(f, collectLinks(f.id).length, subCountOf(f.id), i, sampleFor(f.id))),
    newFolderCard(parentId),
  );
}

function renderLayoutToggle(): void {
  const grid = libraryLayout() === 'grid';
  const btn = byId('layoutToggleBtn');
  btn.setAttribute('aria-pressed', String(grid));
  const label = grid ? 'Switch to list view' : 'Switch to grid view';
  btn.setAttribute('aria-label', label);
  btn.title = label;
  btn.replaceChildren(svgIcon(grid ? 'list' : 'grid'));
  // Plan and Daily Queue replace the list with their own layout.
  byId('linksList').classList.toggle('is-grid', grid && !byId('listToolbar').hidden);
}

export function initLibrary(): void {
  addRenderHook(() => { renderChips(); renderFolders(); renderLayoutToggle(); });
  wideScreen().addEventListener('change', renderLayoutToggle);
  byId('layoutToggleBtn').onclick = () => {
    setLibraryLayout(libraryLayout() === 'grid' ? 'list' : 'grid');
    replay(byId('linksList'), 'is-layout-switching');
  };
}
