import { deleteLinks, inboxId, markOpened, restoreLinks, setFavorite, setStatus } from '../actions';
import { APP_CONFIG } from '../config';
import { COLORS } from '../data/migrate';
import { store } from '../data/store';
import { pathLabel, pathOf } from '../data/tree';
import type { Folder, Link } from '../data/types';
import { displayTitle } from '../data/urlMeta';
import { isWebUrl } from '../data/urls';
import { domainOf, faviconFor, platformIconSvg } from '../platform';
import { describeParsedQuery, selectLinks, viewLinks, type ListQuery } from '../search/filters';
import { byId, plural, svgIcon } from './dom';
import { confirmDialog } from './confirmDialog';
import { renderActiveFilters, setResultCounter } from './filtersSheet';
import { openMoveLinks } from './folderDialogs';
import { relativeTime, fullDate } from './format';
import { aiMode, aiReady } from '../ai/access';
import { askSemantic } from '../ai/semantic';
import { aiLabel, requireAi } from './aiUi';
import { openLinkEditor, setEditorDeleteHandler } from './linkEditor';
import { LongList } from './longList';
import { openMenu, type MenuItem } from './menu';
import { cancelDecode, collapseAndRemove, computeVelocityTilt, decodeHeadline } from './interactions';
import { replay } from './motion';
import { folderMenuItems } from './nav';
import { showToast } from './toast';
import { clearFilters, go, renderMain, setRenderer, view } from './view';

const EMPTY_ILLUSTRATION = '<svg viewBox="0 0 52 52" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" width="100%" height="100%"><path d="M9 10a4 4 0 0 1 4-4h18a4 4 0 0 1 4 4v28a4 4 0 0 1-4 4h-9l-4.5 5-4.5-5H13a4 4 0 0 1-4-4z"/><g transform="translate(12,11)" stroke-width="1.7"><path d="M10 13a4.5 4.5 0 0 0 6.4.4l3-3a4.5 4.5 0 0 0-6.4-6.4l-1.6 1.6"/><path d="M14 11a4.5 4.5 0 0 0-6.4-.4l-3 3a4.5 4.5 0 0 0 6.4 6.4l1.6-1.6"/></g></svg>';
const NO_MATCH_ILLUSTRATION = '<svg viewBox="0 0 52 52" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" width="100%" height="100%"><circle cx="23" cy="23" r="13"/><path d="m32.5 32.5 8 8"/></svg>';

// ---- Extension points (AI suggestions, semantic search, plans) ----
type CardDecorator = (link: Link, main: HTMLElement) => void;
const cardDecorators: CardDecorator[] = [];
export function addCardDecorator(fn: CardDecorator): void { cardDecorators.push(fn); }

/** Extra card-menu items (e.g. "More like this"), shown before Delete. */
const linkMenuExtras: Array<(link: Link) => MenuItem[]> = [];
export function addLinkMenuItems(fn: (link: Link) => MenuItem[]): void { linkMenuExtras.push(fn); }

/** Runs after every list render (e.g. the weekly recap card). */
const renderHooks: Array<() => void> = [];
export function addRenderHook(fn: () => void): void { renderHooks.push(fn); }

type HeaderExtra = (container: HTMLElement) => void;
const headerExtras: HeaderExtra[] = [];
export function addHeaderExtra(fn: HeaderExtra): void { headerExtras.push(fn); }

/** Replaces the card list (a folder's Plan tab, the Daily Queue). Returns true if it rendered. */
type ListOverride = (listEl: HTMLElement) => boolean;
const listOverrides: ListOverride[] = [];
export function addListOverride(fn: ListOverride): void { listOverrides.push(fn); }

/** Extra ranked results (semantic search) merged ahead of keyword matches. */
let extraResults: { query: string; ids: string[] } | null = null;
export function setExtraResults(r: { query: string; ids: string[] } | null): void { extraResults = r; }

export function openLink(link: Link): void {
  if (!isWebUrl(link.url)) { showToast('Only web links can be opened, and this one isn\'t.', false); return; }
  window.open(link.url, '_blank', 'noopener,noreferrer');
  markOpened(link.id);
}

export function currentQuery(): ListQuery {
  return {
    mode: view.mode, folderId: view.folderId, query: view.query, filters: view.filters,
    shuffleSeed: view.shuffleSeed, now: Date.now(), revisitMinAgeDays: APP_CONFIG.revisitMinAgeDays,
  };
}

export function visibleLinks(): Link[] {
  if (view.related) return view.related.ids.map((id) => store.link(id)).filter((l): l is Link => !!l && !l.deletedAt);
  const links = store.liveLinks();
  const out = selectLinks(links, store.liveFolders(), currentQuery());
  if (extraResults && extraResults.query === view.query.trim()) {
    // Semantic hits first (in rank order), then any keyword matches not already shown.
    const base = viewLinks(links, currentQuery());
    const byId = new Map(base.map((l) => [l.id, l]));
    const sem = extraResults.ids.map((id) => byId.get(id)).filter((l): l is Link => !!l);
    const seen = new Set(sem.map((l) => l.id));
    return [...sem, ...out.filter((l) => !seen.has(l.id))];
  }
  return out;
}

function copyLinkUrl(link: Link): void {
  const done = () => showToast('Link copied', true);
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(link.url).then(done).catch(() => fallbackCopy(link.url, done));
  } else {
    fallbackCopy(link.url, done);
  }
}
export function fallbackCopy(text: string, done: () => void): void {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); done(); } catch { showToast('Copy failed', false); }
  ta.remove();
}

export function deleteLinksWithUndo(ids: string[]): void {
  const removed = deleteLinks(ids);
  if (!removed.length) return;
  exitSelectMode();
  renderMain();
  showToast(removed.length === 1 ? 'Deleted 1 link' : 'Deleted ' + removed.length + ' links', true, () => restoreLinks(removed));
}

function exitSelectMode(): void {
  view.selectMode = false;
  view.selectedIds.clear();
}

function allSelectedDone(): boolean {
  if (view.selectedIds.size === 0) return false;
  for (const id of view.selectedIds) {
    if (store.link(id)?.status !== 'done') return false;
  }
  return true;
}

function updateBulkBar(): void {
  const bar = byId('bulkBar');
  const show = view.selectMode && !byId('listToolbar').hidden;
  bar.hidden = !show;
  if (!show) return;
  const count = view.selectedIds.size;
  byId('bulkCount').textContent = count ? count + ' selected' : 'Select links';
  const visible = visibleLinks();
  const allSelected = visible.length > 0 && visible.every((l) => view.selectedIds.has(l.id));
  const selectAllBtn = byId<HTMLButtonElement>('bulkSelectAllBtn');
  selectAllBtn.hidden = visible.length === 0;
  selectAllBtn.textContent = allSelected ? 'Deselect all' : 'Select all';
  const none = count === 0;
  byId<HTMLButtonElement>('bulkMoveBtn').disabled = none;
  const doneBtn = byId<HTMLButtonElement>('bulkDoneBtn');
  doneBtn.disabled = none;
  doneBtn.textContent = allSelectedDone() ? 'Mark unread' : 'Mark done';
  byId<HTMLButtonElement>('bulkDeleteBtn').disabled = none;
}

export function linkMenu(link: Link, extraBeforeDelete: MenuItem[] = []): MenuItem[] {
  return [
    { label: 'Open', onClick: () => openLink(link) },
    { label: 'Edit…', onClick: () => openLinkEditor(link) },
    { label: link.status === 'done' ? 'Mark as unread' : 'Mark as done', onClick: () => {
      const next = link.status === 'done' ? 'unread' : 'done';
      if (next === 'done') {
        view.justDoneIds.add(link.id);
        setTimeout(() => view.justDoneIds.delete(link.id), 600);
      }
      setStatus([link.id], next);
    } },
    { label: link.favorite ? 'Remove from favorites' : 'Add to favorites', onClick: () => {
      if (!link.favorite) {
        view.justFavoritedId = link.id;
        setTimeout(() => { if (view.justFavoritedId === link.id) view.justFavoritedId = null; }, 600);
      }
      setFavorite([link.id], !link.favorite);
    } },
    { label: 'Copy link', onClick: () => copyLinkUrl(link) },
    { label: 'Move to…', onClick: () => void openMoveLinks([link.id]) },
    ...extraBeforeDelete,
    ...linkMenuExtras.flatMap((fn) => fn(link)),
    { separator: true },
    { label: 'Delete', danger: true, onClick: () => {
      const row = document.querySelector<HTMLElement>(`.link-item[data-link-id="${CSS.escape(link.id)}"]`);
      collapseAndRemove(row, () => deleteLinksWithUndo([link.id]));
    } },
  ];
}

/**
 * Local stand-in when there's no real thumbnail: a dark tile tinted with the
 * save's folder colour (--c) and the platform mark (or the site's favicon) in
 * the middle, so saves from one platform still look different by folder.
 * Drawn with CSS only - nothing is fetched or invented.
 */
export function fallbackTile(link: Link): HTMLElement {
  const tile = document.createElement('div');
  tile.className = 'link-visual tile';
  // The Inbox's colour is a neutral grey; its saves get the warm accent instead.
  const folder = store.liveFolders().find((f) => f.id === link.folderId);
  if (folder && !folder.isSystem) tile.style.setProperty('--c', folder.color);
  const badge = document.createElement('span');
  badge.className = 'tile-badge';
  // Privacy mode never contacts Google's favicon service; known platforms use
  // their own icon anyway (clearer than a favicon at this size).
  if (store.settings.localIconsOnly || link.platform !== 'Link') badge.innerHTML = platformIconSvg(link.platform);
  else badge.appendChild(faviconFor(link.id, link.url, link.platform));
  tile.appendChild(badge);
  return tile;
}

export function linkVisual(link: Link): HTMLElement {
  if (!link.thumbnailUrl || store.settings.localIconsOnly) return fallbackTile(link);
  const wrap = document.createElement('div');
  // YouTube's hqdefault is 4:3 with the video letterboxed inside; CSS crops the bars.
  wrap.className = 'link-visual' + (/\/\/i\.ytimg\.com\/.*\/hqdefault\./.test(link.thumbnailUrl) ? ' is-letterboxed' : '');
  const img = document.createElement('img');
  img.alt = '';
  img.draggable = false;
  img.loading = 'lazy';
  img.decoding = 'async';
  img.referrerPolicy = 'no-referrer';
  // CORS request so the service worker can cache it (see src/sw.ts).
  img.crossOrigin = 'anonymous';
  img.src = link.thumbnailUrl;
  // Never a broken-image icon: swap in the tile, same box.
  img.onerror = () => wrap.replaceWith(fallbackTile(link));
  wrap.appendChild(img);
  return wrap;
}

function toggleLinkDoneWithToast(link: Link): void {
  const next = link.status === 'done' ? 'unread' : 'done';
  const prev = link.status;
  if (next === 'done') {
    view.justDoneIds.add(link.id);
    setTimeout(() => view.justDoneIds.delete(link.id), 600);
  }
  setStatus([link.id], next);
  showToast(next === 'done' ? 'Marked as done' : 'Marked as unread', true, () => setStatus([link.id], prev));
}

function bindRowTouchSwipe(li: HTMLLIElement, link: Link): void {
  let x0 = 0, y0 = 0, dx = 0, lastX = 0, lastT = 0, smoothVx = 0, locked: 'x' | 'y' | null = null;
  li.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch' || view.selectMode || byId('linksList').classList.contains('is-grid')) return;
    if ((e.target as Element).closest('button')) return;
    x0 = lastX = e.clientX; y0 = e.clientY; lastT = e.timeStamp || performance.now();
    dx = 0; smoothVx = 0; locked = null;
  });
  li.addEventListener('pointermove', (e) => {
    if (!x0) return;
    const rawX = e.clientX - x0;
    const rawY = e.clientY - y0;
    if (!locked) {
      if (Math.abs(rawX) < 10 && Math.abs(rawY) < 10) return;
      locked = rawX > 10 && rawX > Math.abs(rawY) * 1.35 ? 'x' : 'y';
    }
    if (locked !== 'x') return;
    const now = e.timeStamp || performance.now();
    const dt = Math.max(8, now - lastT);
    smoothVx = smoothVx * 0.55 + ((e.clientX - lastX) / dt) * 0.45;
    lastX = e.clientX; lastT = now;
    dx = Math.max(0, Math.min(rawX, 140));
    li.classList.add('is-swiping');
    li.classList.toggle('is-swipe-armed', dx > Math.min(96, li.offsetWidth * 0.26));
    li.style.setProperty('--swipe-x', `${dx}px`);
    const tilt = computeVelocityTilt(smoothVx, 4.5);
    li.style.transform = `translateX(${dx}px) rotate(${tilt}deg)`;
  });
  const finish = () => {
    if (!x0) return;
    const armed = locked === 'x' && dx > Math.min(96, li.offsetWidth * 0.26);
    const moved = locked === 'x' && dx > 10;
    x0 = 0; y0 = 0; dx = 0; smoothVx = 0; locked = null;
    li.classList.remove('is-swiping', 'is-swipe-armed');
    li.style.removeProperty('--swipe-x');
    li.style.transform = '';
    if (moved) {
      li.addEventListener('click', (ev) => { ev.stopPropagation(); ev.preventDefault(); }, { capture: true, once: true });
    }
    if (armed) toggleLinkDoneWithToast(link);
  };
  li.addEventListener('pointerup', finish);
  li.addEventListener('pointercancel', () => { dx = 0; finish(); });
}

const HEART_PATH = 'M12 20.5s-7.5-4.7-9.2-9C1.6 8.3 3.6 5 7 5c2 0 3.7 1.1 5 2.8C13.3 6.1 15 5 17 5c3.4 0 5.4 3.3 4.2 6.5-1.7 4.3-9.2 9-9.2 9z';

/** Glass heart SVG with an internal clipped liquid wave that sloshes and settles when favorited. */
function liquidHeartIcon(clipId: string): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'icon heart-svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');

  const defs = document.createElementNS(ns, 'defs');
  const clip = document.createElementNS(ns, 'clipPath');
  clip.setAttribute('id', clipId);
  const clipPath = document.createElementNS(ns, 'path');
  clipPath.setAttribute('d', HEART_PATH);
  clip.appendChild(clipPath);
  defs.appendChild(clip);
  svg.appendChild(defs);

  const g = document.createElementNS(ns, 'g');
  g.setAttribute('clip-path', `url(#${clipId})`);
  const wave = document.createElementNS(ns, 'path');
  wave.setAttribute('class', 'heart-liquid');
  wave.setAttribute('d', 'M-24 10 Q-18 6 -12 10 T0 10 T12 10 T24 10 T36 10 T48 10 V30 H-24 Z');
  g.appendChild(wave);
  svg.appendChild(g);

  const shell = document.createElementNS(ns, 'path');
  shell.setAttribute('class', 'heart-shell');
  shell.setAttribute('d', HEART_PATH);
  svg.appendChild(shell);

  const glint = document.createElementNS(ns, 'path');
  glint.setAttribute('class', 'heart-glint');
  glint.setAttribute('d', 'M6.3 8.4c.5-.8 1.3-1.3 2.2-1.4');
  svg.appendChild(glint);
  return svg;
}

/** Checkmark SVG whose circle closes around and tick draws itself when marked done. */
function checkDrawIcon(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'icon check-draw-svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');

  const circle = document.createElementNS(ns, 'circle');
  circle.setAttribute('class', 'check-circle');
  circle.setAttribute('cx', '12');
  circle.setAttribute('cy', '12');
  circle.setAttribute('r', '9');
  circle.setAttribute('pathLength', '1');
  svg.appendChild(circle);

  const tick = document.createElementNS(ns, 'path');
  tick.setAttribute('class', 'check-tick');
  tick.setAttribute('d', 'M8 12.4l2.7 2.8 5.4-5.6');
  tick.setAttribute('pathLength', '1');
  svg.appendChild(tick);
  return svg;
}

function buildLinkRow(link: Link, opts: { showFolder: boolean; folders: Folder[] }): HTMLLIElement {
  const li = document.createElement('li');
  li.className = 'link-item' + (link.status === 'done' ? ' is-done' : '');
  li.dataset.id = link.id;
  li.dataset.linkId = link.id;
  li.dataset.swipeLabel = link.status === 'done' ? 'Unread' : 'Done';

  if (!view.selectMode) {
    li.draggable = true;
    li.addEventListener('dragstart', (e) => {
      view.dragging = { kind: 'link', id: link.id };
      e.dataTransfer?.setData('text/plain', link.url);
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
      li.classList.add('is-dragging');
    });
    li.addEventListener('dragend', () => {
      view.dragging = null;
      li.classList.remove('is-dragging');
    });
  }

  let cb: HTMLInputElement | null = null;
  if (view.selectMode) {
    cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'select-checkbox';
    cb.checked = view.selectedIds.has(link.id);
    cb.setAttribute('aria-label', 'Select ' + (link.title || domainOf(link.url)));
    cb.onchange = () => {
      if (cb!.checked) view.selectedIds.add(link.id); else view.selectedIds.delete(link.id);
      li.classList.toggle('selected', cb!.checked);
      updateBulkBar();
    };
    li.classList.toggle('selected', cb.checked);
    li.appendChild(cb);
  }

  li.addEventListener('click', (e) => {
    if ((e.target as Element).closest('a, button, input, .ai-suggest')) return;
    if (view.selectMode && cb) { cb.checked = !cb.checked; cb.dispatchEvent(new Event('change')); return; }
    openLink(link);
  });

  const main = document.createElement('div');
  main.className = 'link-main';

  // The title is the real link (keyboard + screen readers), so the card isn't
  // a nested interactive "role=link" wrapped around other buttons.
  const a = document.createElement('a');
  a.className = 'link-title' + (link.title ? '' : ' is-url');
  a.draggable = false;
  // Never an href that isn't a web link (old imports may hold javascript: ones).
  if (isWebUrl(link.url)) a.href = link.url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.textContent = displayTitle(link);
  a.addEventListener('click', (e) => {
    if (view.selectMode && cb) { e.preventDefault(); cb.checked = !cb.checked; cb.dispatchEvent(new Event('change')); return; }
    if (!a.href) { e.preventDefault(); openLink(link); return; }
    markOpened(link.id);
  });
  main.appendChild(a);

  const noteText = (link.note || '').trim();
  if (noteText && noteText !== (link.title || '').trim()) {
    const note = document.createElement('p');
    note.className = 'link-note';
    note.textContent = noteText;
    main.appendChild(note);
  }

  const meta = document.createElement('div');
  meta.className = 'link-meta';
  const bits: Node[] = [];
  if (link.favorite) {
    const star = document.createElement('span');
    star.className = 'link-fav' + (view.justFavoritedId === link.id ? ' is-pop' : '');
    star.append(svgIcon('heart'));
    star.title = 'Favorite';
    const label = document.createElement('span');
    label.className = 'visually-hidden';
    label.textContent = 'Favorite';
    star.appendChild(label);
    bits.push(star);
  }
  if (opts.showFolder) {
    const f = store.folder(link.folderId);
    if (f) {
      const crumb = document.createElement('button');
      crumb.type = 'button';
      crumb.className = 'folder-badge';
      const label = document.createElement('span');
      label.textContent = pathLabel(opts.folders, f.id);
      crumb.style.setProperty('--folder-color', f.isSystem ? 'var(--ink-faint)' : (f.color || COLORS[0]));
      crumb.append(svgIcon(f.isSystem ? 'inbox' : 'folder'), label);
      crumb.setAttribute('aria-label', 'Go to folder ' + label.textContent);
      crumb.onclick = (e) => { e.stopPropagation(); go('folder', f.id); };
      bits.push(crumb);
    }
  } else if (link.title) {
    const d = document.createElement('span');
    d.className = 'link-domain';
    d.textContent = domainOf(link.url);
    bits.push(d);
  }
  const date = document.createElement('time');
  date.className = 'link-date';
  date.dateTime = new Date(link.createdAt).toISOString();
  date.title = 'Saved ' + fullDate(link.createdAt);
  date.textContent = relativeTime(link.createdAt);
  bits.push(date);
  if (link.status === 'done') {
    const done = document.createElement('span');
    done.className = 'link-done' + (view.justDoneIds.has(link.id) ? ' is-pop' : '');
    done.append(svgIcon('check'), document.createTextNode('Done'));
    bits.push(done);
  }
  bits.forEach((b, i) => {
    if (i > 0) { const sep = document.createElement('span'); sep.className = 'meta-sep'; sep.textContent = '·'; sep.setAttribute('aria-hidden', 'true'); meta.appendChild(sep); }
    meta.appendChild(b);
  });
  main.appendChild(meta);
  if (link.tags.length) {
    const tags = document.createElement('div');
    tags.className = 'link-tags';
    for (const t of link.tags) {
      const chip = document.createElement('button');
      chip.type = 'button';
      const active = view.filters.tags.includes(t);
      chip.className = 'tag-chip is-interactive' + (active ? ' active' : '');
      chip.textContent = '#' + t;
      chip.setAttribute('aria-pressed', String(active));
      chip.setAttribute('aria-label', (active ? 'Remove filter for tag ' : 'Filter by tag ') + t);
      chip.onclick = (e) => {
        e.stopPropagation();
        const next = active ? view.filters.tags.filter((x) => x !== t) : [...view.filters.tags, t];
        view.filters = { ...view.filters, tags: next };
        renderMain();
      };
      tags.appendChild(chip);
    }
    main.appendChild(tags);
  }
  for (const d of cardDecorators) d(link, main);

  const labelTitle = displayTitle(link);
  const actionsWrap = document.createElement('div');
  actionsWrap.className = 'link-actions';

  if (!view.selectMode) {
    const favBtn = document.createElement('button');
    favBtn.type = 'button';
    favBtn.className = 'link-action-btn is-fav' + (link.favorite ? ' is-active' : '') + (view.justFavoritedId === link.id ? ' is-sloshing' : '');
    favBtn.setAttribute('aria-pressed', String(!!link.favorite));
    const favLabel = (link.favorite ? 'Remove ' : 'Add ') + labelTitle + (link.favorite ? ' from favorites' : ' to favorites');
    favBtn.setAttribute('aria-label', favLabel);
    favBtn.title = link.favorite ? 'Remove from favorites' : 'Add to favorites';
    favBtn.appendChild(liquidHeartIcon('lh-' + link.id));
    favBtn.onclick = (e) => {
      e.stopPropagation();
      if (!link.favorite) {
        view.justFavoritedId = link.id;
        setTimeout(() => { if (view.justFavoritedId === link.id) view.justFavoritedId = null; }, 920);
      }
      setFavorite([link.id], !link.favorite);
    };

    const doneBtn = document.createElement('button');
    doneBtn.type = 'button';
    doneBtn.className = 'link-action-btn is-check' + (link.status === 'done' ? ' is-active' : '') + (view.justDoneIds.has(link.id) ? ' is-drawing' : '');
    doneBtn.setAttribute('aria-pressed', String(link.status === 'done'));
    const doneLabel = 'Mark ' + labelTitle + (link.status === 'done' ? ' as unread' : ' as done');
    doneBtn.setAttribute('aria-label', doneLabel);
    doneBtn.title = link.status === 'done' ? 'Mark as unread' : 'Mark as done';
    doneBtn.appendChild(checkDrawIcon());
    doneBtn.onclick = (e) => {
      e.stopPropagation();
      toggleLinkDoneWithToast(link);
    };
    actionsWrap.append(favBtn, doneBtn);
  }

  const kebab = document.createElement('button');
  kebab.type = 'button';
  kebab.className = 'link-kebab';
  kebab.appendChild(svgIcon('dots'));
  kebab.setAttribute('aria-label', 'More actions for ' + (link.title || domainOf(link.url)));
  kebab.setAttribute('aria-haspopup', 'menu');
  kebab.setAttribute('aria-expanded', 'false');
  kebab.onclick = (e) => { e.stopPropagation(); openMenu(kebab, linkMenu(link)); };
  actionsWrap.appendChild(kebab);

  li.append(linkVisual(link), main, actionsWrap);
  bindRowTouchSwipe(li, link);
  return li;
}

function emptyState(illustration: string, title: string, desc: string, action?: HTMLElement): HTMLElement {
  const empty = document.createElement('div');
  empty.className = 'empty';
  const art = document.createElement('div');
  art.className = 'empty-illustration';
  art.innerHTML = illustration;
  const t = document.createElement('p');
  t.className = 'empty-title';
  t.textContent = title;
  const p = document.createElement('p');
  p.textContent = desc;
  empty.append(art, t, p);
  if (action) empty.appendChild(action);
  return empty;
}

function ghostButton(label: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'btn-ghost';
  b.textContent = label;
  b.onclick = onClick;
  return b;
}

function renderHeader(folders: Folder[]): void {
  const titleEl = byId('folderTitle');
  const crumbEl = byId('crumb');
  const actions = byId('headerActions');
  cancelDecode(titleEl);
  titleEl.replaceChildren();
  crumbEl.replaceChildren();
  actions.replaceChildren();

  if (view.mode === 'folder') {
    let folder = store.folder(view.folderId);
    if (!folder) { view.mode = 'all'; return renderHeader(folders); }
    // Folders sit under Library; the Inbox has its own tab.
    const crumbs = folder.isSystem ? [] : [
      { name: 'Library', open: () => go('all') },
      ...pathOf(folders, folder.id).slice(0, -1).map((p) => ({ name: p.name, open: () => go('folder', p.id) })),
    ];
    crumbs.forEach((c, i) => {
      if (i > 0) { const s = document.createElement('span'); s.textContent = '›'; s.setAttribute('aria-hidden', 'true'); crumbEl.appendChild(s); }
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'crumb-link';
      b.textContent = c.name;
      b.onclick = c.open;
      crumbEl.appendChild(b);
    });
    if (!folder.isSystem) {
      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.style.background = folder.color || COLORS[0];
      titleEl.appendChild(dot);
    }
    const titleText = document.createElement('span');
    titleText.className = 'folder-title-text';
    if (view.navAnimating) decodeHeadline(titleText, folder.name);
    else titleText.textContent = folder.name;
    titleEl.appendChild(titleText);
    const kebab = document.createElement('button');
    kebab.type = 'button';
    kebab.className = 'icon-btn';
    kebab.setAttribute('aria-label', 'Folder actions for ' + folder.name);
    kebab.setAttribute('aria-haspopup', 'menu');
    kebab.setAttribute('aria-expanded', 'false');
    kebab.title = 'Folder actions';
    kebab.appendChild(svgIcon('dots'));
    const items = folderMenuItems(folder);
    if (items.length) { kebab.onclick = () => openMenu(kebab, folderMenuItems(folder!)); actions.appendChild(kebab); }
  } else if (view.mode === 'revisit') {
    if (view.navAnimating) decodeHeadline(titleEl, 'Revisit');
    else titleEl.textContent = 'Revisit';
    const shuffleBtn = document.createElement('button');
    shuffleBtn.type = 'button';
    shuffleBtn.className = 'btn-ghost with-icon';
    shuffleBtn.append(svgIcon('shuffle'), document.createTextNode('Shuffle'));
    shuffleBtn.onclick = () => { view.shuffleSeed = Math.floor(Math.random() * 2 ** 31) + 1; renderMain(); };
    actions.appendChild(shuffleBtn);
  } else if (view.mode !== 'queue') { // the queue writes its own greeting
    const label = view.mode === 'favorites' ? 'Favorites' : 'Library';
    if (view.navAnimating) decodeHeadline(titleEl, label);
    else titleEl.textContent = label;
  }
  for (const extra of headerExtras) extra(actions);
}

let rows: LongList;

/** What a control in a card is, whichever card it is in and whether it is switched on. */
const controlKind = (el: Element) => [...el.classList].slice(0, 2).join() + (el.matches('.tag-chip') ? el.textContent : '');

/**
 * Remembers which control has keyboard focus, and returns what gives it back after a redraw: to the same
 * control of the same save, or of the save that took its place. Not after a mouse click, which would
 * leave the card looking hovered.
 */
function keepFocus(): (ids: string[]) => void {
  const el = document.activeElement;
  const at = rows.indexOf(el);
  if (!el || at < 0 || !el.matches(':focus-visible')) return () => {};
  const id = (rows.row(at) as HTMLElement).dataset.linkId!;
  const kind = controlKind(el);
  return (ids) => {
    const now = ids.indexOf(id);
    const row = rows.row(now >= 0 ? now : Math.min(at, ids.length - 1));
    const same = [...row?.querySelectorAll<HTMLElement>('a, button, input') ?? []].find((c) => controlKind(c) === kind);
    (same ?? row?.querySelector<HTMLElement>('.link-title'))?.focus({ preventScroll: true });
  };
}

function render(): void {
  const folders = store.liveFolders();
  renderHeader(folders);
  if (view.navAnimating) replay(byId('folderTitle'), 'is-entering');
  const searchInput = byId<HTMLInputElement>('searchInput');
  if (document.activeElement !== searchInput) searchInput.value = view.query;
  byId('searchClearBtn').hidden = !view.query.length;
  byId<HTMLSelectElement>('sortSelect').value = view.filters.sort;
  const selectBtn = byId('selectToggleBtn');
  selectBtn.setAttribute('aria-pressed', String(view.selectMode));
  selectBtn.setAttribute('aria-label', view.selectMode ? 'Done selecting' : 'Select links');
  selectBtn.title = view.selectMode ? 'Done selecting (Esc)' : 'Select multiple links';

  const offlineEl = byId('offlineBanner');
  const showOffline = !navigator.onLine && view.mode !== 'queue';
  offlineEl.hidden = !showOffline;
  if (showOffline && !offlineEl.childNodes.length) {
    offlineEl.append(svgIcon('cloud'), 'You\'re offline. You can browse and organize saves; opening web links needs a connection.');
  }
  renderActiveFilters();
  if (view.related) {
    const row = byId('activeFilters');
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip active-filter';
    chip.setAttribute('aria-label', 'Stop showing saves similar to ' + view.related.title);
    chip.append(document.createTextNode('Similar to \u201C' + view.related.title + '\u201D'), svgIcon('x'));
    chip.onclick = () => { view.related = null; renderMain(); };
    row.prepend(chip);
    row.hidden = false;
  }

  const q = currentQuery();
  const inView = viewLinks(store.liveLinks(), q);
  const countEl = byId('folderCount');
  countEl.textContent = view.mode === 'revisit'
    ? plural(inView.length, 'unopened link') + ' saved over ' + APP_CONFIG.revisitMinAgeDays + ' days ago'
    : plural(inView.length, 'saved link');

  const listEl = byId('linksList');
  const refocus = keepFocus();
  rows.clear();
  // The <ul> only holds <li> rows; a takeover view or an empty state isn't a list.
  listEl.removeAttribute('role');
  if (listOverrides.some((fn) => fn(listEl))) { listEl.setAttribute('role', 'none'); byId('listToolbar').hidden = true; byId('resultCount').hidden = true; updateBulkBar(); runRenderHooks(); return; }
  byId('listToolbar').hidden = false;
  listEl.replaceChildren();
  const previouslyShown = view.shownLinkIds;
  view.shownLinkIds = new Set();

  if (store.liveLinks().length === 0 || (inView.length === 0 && !view.query && view.mode !== 'folder')) {
    byId('resultCount').hidden = true;
    listEl.setAttribute('role', 'none');
    const cta = ghostButton('Save your first link', () => byId('tabAddBtn').click());
    listEl.appendChild(view.mode === 'revisit'
      ? emptyState(EMPTY_ILLUSTRATION, 'Nothing to revisit', 'Links you haven\'t opened for ' + APP_CONFIG.revisitMinAgeDays + ' days show up here.')
      : view.mode === 'favorites' && store.liveLinks().length
      ? emptyState(EMPTY_ILLUSTRATION, 'No favorites yet', 'Open a save\'s menu and pick Add to favorites to keep it here.')
      : emptyState(EMPTY_ILLUSTRATION, 'Your next good find belongs here', 'Save your first link and it\'ll show up here, searchable across every folder.', cta));
    updateBulkBar();
    runRenderHooks();
    return;
  }

  const links = visibleLinks();
  const filtered = !!view.query.trim() || links.length !== inView.length || !!view.related;
  const resultCount = byId('resultCount');
  resultCount.hidden = !filtered;
  const semantic = !!extraResults && extraResults.query === view.query.trim();
  const parsedHints = !semantic && view.query.trim() ? describeParsedQuery(view.query, q.now) : [];
  resultCount.textContent = view.related ? plural(links.length, 'similar save')
    : filtered
      ? plural(links.length, 'result')
        + (semantic ? ' · including AI matches' : parsedHints.length ? ' · ' + parsedHints.join(' · ') : '')
      : '';

  if (links.length === 0) {
    if (view.related) {
      listEl.appendChild(emptyState(NO_MATCH_ILLUSTRATION, 'Nothing similar yet', 'New saves take a minute to be analysed, and some just don\'t have a twin yet.',
        ghostButton('Back to all saves', () => { view.related = null; renderMain(); })));
    } else if (!filtered && view.mode === 'folder') {
      const isInbox = view.folderId === inboxId();
      listEl.appendChild(emptyState(EMPTY_ILLUSTRATION, isInbox ? 'Inbox zero' : 'Nothing here yet',
        isInbox ? 'Links saved without a folder land here. Everything you save is already sorted.' : 'Save a link into this folder to start collecting it here.',
        ghostButton(isInbox ? 'Save a link' : 'Save a link here', () => byId('tabAddBtn').click())));
    } else {
      const wrap = document.createElement('div');
      wrap.className = 'empty-actions';
      wrap.appendChild(ghostButton('Clear search and filters', () => { clearFilters(); renderMain(); }));
      if (view.query.trim().length > 1) {
        if (aiReady()) {
          wrap.appendChild(ghostButton('Ask AI to search by meaning', () => void askSemantic()));
        } else if (aiMode() !== 'unavailable') {
          wrap.appendChild(ghostButton(aiLabel('Search by meaning'), () => { if (requireAi()) void askSemantic(); }));
        }
      }
      listEl.appendChild(emptyState(NO_MATCH_ILLUSTRATION, 'No matches', 'Nothing fits your search and filters.', wrap));
    }
    updateBulkBar();
    runRenderHooks();
    return;
  }

  const showFolder = view.mode !== 'folder' || view.filters.scope === 'all';
  // Rows already on screen don't replay the entrance animation, so typing in
  // search doesn't make the whole list flash. New rows stagger in, capped.
  let entering = 0;
  let settled = false;
  view.shownLinkIds = new Set(links.map((l) => l.id));
  rows.show(links.map((l) => l.id), String(showFolder) + view.selectMode, (i) => {
    const link = links[i];
    const row = buildLinkRow(link, { showFolder, folders });
    if (link.id === view.justSavedId) {
      row.classList.add('is-just-saved');
    } else if (settled || previouslyShown.has(link.id)) {
      row.style.animation = 'none';
    } else {
      row.style.animationDelay = (Math.min(entering++, 6) * 0.022) + 's';
    }
    return row;
  });
  updateBulkBar();
  runRenderHooks(); // these set the layout, and what is above the list
  rows.fill();
  settled = true;
  refocus(links.map((l) => l.id));
}

function runRenderHooks(): void {
  const overview = document.getElementById('appOverview');
  if (overview) overview.hidden = !(view.mode === 'queue' && store.liveLinks().length === 0);
  for (const fn of renderHooks) fn();
}

export function initList(): void {
  rows = new LongList(byId('linksList'));
  setRenderer('main', render);
  setResultCounter(() => visibleLinks().length);
  setEditorDeleteHandler(deleteLinksWithUndo);

  const searchInput = byId<HTMLInputElement>('searchInput');
  searchInput.addEventListener('input', () => { view.query = searchInput.value; setExtraResults(null); renderMain(); });
  byId('searchClearBtn').onclick = () => {
    searchInput.value = '';
    view.query = '';
    setExtraResults(null);
    searchInput.dispatchEvent(new Event('input'));
    searchInput.focus();
  };
  window.addEventListener('online', renderMain);
  window.addEventListener('offline', renderMain);

  byId('selectToggleBtn').onclick = () => {
    view.selectMode = !view.selectMode;
    view.selectedIds.clear();
    renderMain();
  };
  byId('bulkSelectAllBtn').onclick = () => {
    const visible = visibleLinks();
    const allSelected = visible.length > 0 && visible.every((l) => view.selectedIds.has(l.id));
    if (allSelected) view.selectedIds.clear();
    else visible.forEach((l) => view.selectedIds.add(l.id));
    renderMain();
  };
  byId('bulkCancelBtn').onclick = () => { exitSelectMode(); renderMain(); };
  byId('bulkDeleteBtn').onclick = async () => {
    const ids = [...view.selectedIds];
    if (!ids.length) return;
    if (ids.length >= 2) {
      const ok = await confirmDialog({
        title: 'Delete ' + ids.length + ' links?',
        message: 'They will be removed from your library. You can undo right after.',
        confirmLabel: 'Delete ' + ids.length + ' links',
        danger: true,
      });
      if (!ok) return;
    }
    deleteLinksWithUndo(ids);
  };
  byId('bulkDoneBtn').onclick = () => {
    const ids = [...view.selectedIds];
    if (!ids.length) return;
    const nextStatus = allSelectedDone() ? 'unread' : 'done';
    const prevStatus = nextStatus === 'done' ? 'unread' : 'done';
    if (nextStatus === 'done') {
      ids.forEach((id) => view.justDoneIds.add(id));
      setTimeout(() => ids.forEach((id) => view.justDoneIds.delete(id)), 600);
    }
    setStatus(ids, nextStatus);
    exitSelectMode();
    showToast('Marked ' + plural(ids.length, 'link') + ' as ' + nextStatus, true, () => setStatus(ids, prevStatus));
  };
  byId('bulkMoveBtn').onclick = () => {
    if (view.selectedIds.size === 0) return;
    void openMoveLinks([...view.selectedIds], () => { exitSelectMode(); renderMain(); });
  };
}
