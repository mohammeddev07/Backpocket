import { createLink, findDuplicate, inboxId } from '../actions';
import { APP_CONFIG } from '../config';
import { cut, TITLE_MAX } from '../data/limits';
import { fetchOembed, supportsOembed, type EmbedInfo } from '../data/oembed';
import { getAutoRules, suggestFolderLocally } from '../data/rules';
import { inferTitleFromUrl } from '../data/urlMeta';
import { store } from '../data/store';
import { pathLabel } from '../data/tree';
import type { Link } from '../data/types';
import { normalizeUrlInput } from '../data/urls';
import { detectPlatform, domainOf } from '../platform';
import { allTags } from '../search/filters';
import { firstSharedUrl, usableSharedTitle, type SharedPayload } from '../share/extractSharedUrl';
import { byId } from './dom';
import { pickFolder, setPickerButton } from './folderPicker';
import { fallbackTile, openLink } from './list';
import { closeModal, openModal } from './modal';
import { flyTo, replay } from './motion';
import { checkNote, clearNoteError } from './noteField';
import { createTagInput, type TagInput } from './tagInput';
import { showToast } from './toast';
import { setRenderer, view } from './view';

// The "Save to Backpocket" sheet: opened by the + tab, a paste anywhere, a
// share from another app, or the empty-state button.

export interface SavedEvent {
  link: Link;
  /** The user picked a folder other than the Inbox - AI must never move it. */
  explicitFolder: boolean;
}
type SaveHook = (e: SavedEvent) => void;
const saveHooks: SaveHook[] = [];
/** Runs after a link is saved (AI sort-on-save). Saving never waits for these. */
export function onLinkSaved(fn: SaveHook): void { saveHooks.push(fn); }

let sheet: HTMLElement;
let urlInput: HTMLInputElement;
let titleInput: HTMLInputElement;
let noteInput: HTMLTextAreaElement;
let tagInput: TagInput;
let urlErrorEl: HTMLElement;
/** Caption that came with a share, saved as sharedText. */
let pendingSharedText: string | null = null;
/** Cached oEmbed from preview, reused on Save so we never fetch twice. */
let previewOembed: { url: string; info: EmbedInfo } | null = null;
/** The user chose the target folder themselves (vs. the default for the view). */
let targetChosen = false;
let dupFor: string | null = null;

function hideDup(): void {
  byId('dupNotice').hidden = true;
  dupFor = null;
}

function showError(msg: string): void {
  urlErrorEl.textContent = msg;
  urlErrorEl.hidden = false;
  urlInput.setAttribute('aria-invalid', 'true');
  replay(urlInput, 'is-shaking');
}
function clearError(): void {
  urlErrorEl.hidden = true;
  urlInput.removeAttribute('aria-invalid');
}

function updatePasteButton(): void {
  const btn = byId('urlPasteBtn');
  const canRead = typeof navigator !== 'undefined' && !!navigator.clipboard?.readText;
  btn.hidden = !canRead || urlInput.value.trim().length > 0;
}

function resetSaveForm(): void {
  urlInput.value = ''; titleInput.value = ''; noteInput.value = '';
  titleInput.placeholder = 'Give it a name (optional)';
  tagInput.set([]);
  pendingSharedText = null;
  previewOembed = null;
  clearError();
  clearNoteError(noteInput, byId('noteError'));
  hideDup();
  byId('saveFolderHint').hidden = true;
  updatePasteButton();
  renderPreview();
}

function updateFolderHint(): void {
  const hintBtn = byId<HTMLButtonElement>('saveFolderHint');
  const parsed = normalizeUrlInput(urlInput.value);
  if (!parsed.url || targetChosen || view.saveTargetId !== inboxId()) {
    hintBtn.hidden = true;
    return;
  }
  const match = suggestFolderLocally(
    {
      url: parsed.url,
      title: titleInput.value.trim() || previewOembed?.info.title || null,
      note: noteInput.value.trim() || null,
      caption: pendingSharedText,
      tags: tagInput.get(),
    },
    store.liveFolders(),
    store.liveLinks(),
    getAutoRules(),
  );
  if (!match) { hintBtn.hidden = true; return; }
  const label = pathLabel(store.liveFolders(), match.folderId);
  hintBtn.textContent = (match.source === 'rule' ? 'Rule: ' : 'Looks like ') + label + ' · Tap to file there';
  hintBtn.title = match.reason;
  hintBtn.hidden = false;
  hintBtn.onclick = () => {
    view.saveTargetId = match.folderId;
    targetChosen = true;
    renderTarget();
    hintBtn.hidden = true;
  };
}

// ---- Preview: the link's thumbnail (YouTube/TikTok oEmbed) or its local tile ----
let previewToken = 0;
let previewTimer = 0;

function renderPreview(): void {
  const box = byId('savePreview');
  const source = byId('saveSource');
  const token = ++previewToken;
  const parsed = normalizeUrlInput(urlInput.value);
  box.hidden = source.hidden = !parsed.url;
  box.classList.remove('is-loading');
  if (!parsed.url) { box.replaceChildren(); return; }
  const url = parsed.url;
  const platform = detectPlatform(url);
  const sourceName = platform !== 'Link' ? platform : domainOf(url);
  source.textContent = 'Saving link from ' + sourceName;
  box.classList.toggle('is-tall', platform === 'Instagram' || platform === 'TikTok');
  // A stand-in row just for drawing the tile; it is never stored.
  const stub = { id: 'preview', url, platform, title: titleInput.value.trim() || null } as Link;
  box.replaceChildren(fallbackTile(stub));
  const slugTitle = inferTitleFromUrl(url);
  titleInput.placeholder = slugTitle || 'Give it a name (optional)';
  if (previewOembed && previewOembed.url !== url) previewOembed = null;
  updateFolderHint();
  if (!supportsOembed(platform) || store.settings.localIconsOnly || !navigator.onLine) return;
  box.classList.add('is-loading');
  source.textContent = 'Loading preview from ' + sourceName + '…';
  void fetchOembed(url, platform, { timeoutMs: APP_CONFIG.oembedTimeoutMs }).then((info) => {
    if (token !== previewToken) return;
    box.classList.remove('is-loading');
    source.textContent = 'Saving link from ' + sourceName;
    if (!info) return;
    previewOembed = { url, info };
    if (info.title) titleInput.placeholder = info.title;
    updateFolderHint();
    if (!info.thumbnailUrl) return;
    const wrap = document.createElement('div');
    wrap.className = 'link-visual is-skel-reveal';
    const img = document.createElement('img');
    img.alt = '';
    img.referrerPolicy = 'no-referrer';
    img.src = info.thumbnailUrl;
    img.onload = () => { if (token === previewToken) box.replaceChildren(wrap); };
    wrap.appendChild(img);
  }).catch(() => {
    if (token !== previewToken) return;
    box.classList.remove('is-loading');
    source.textContent = 'Saving link from ' + sourceName;
  });
}

/** Default "To" folder: the folder being viewed, otherwise the Inbox. */
function defaultTarget(): string {
  if (view.mode === 'folder' && store.folder(view.folderId)) return view.folderId;
  return inboxId();
}

function renderTarget(): void {
  if (!targetChosen || !store.folder(view.saveTargetId)) view.saveTargetId = defaultTarget();
  setPickerButton(byId('saveTargetBtn'), view.saveTargetId);
}

/** Where a save is seen to land: a visible folder card, the pocket logo, or the destination tab. */
function landingSpot(folderId: string): Element {
  const onScreen = (el: Element | null) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.bottom > 0 && r.top < window.innerHeight;
  };
  const folderCard = document.querySelector(`[data-folder-id="${CSS.escape(folderId)}"] .folder-card-btn`);
  if (onScreen(folderCard)) return folderCard!;
  return [...document.querySelectorAll('.tabbar-brand .brand-mark, .appbar .brand-mark')].find(onScreen)
    ?? byId(folderId === inboxId() ? 'tabInbox' : 'tabLibrary').querySelector('.icon')!;
}

let justSavedTimer = 0;

function doSave(url: string): void {
  const folderId = view.saveTargetId || inboxId();
  const link = createLink({
    url, folderId,
    title: titleInput.value.trim() || null,
    note: noteInput.value.trim() || null,
    tags: tagInput.get(),
    sharedText: pendingSharedText,
    prefetchedOembed: previewOembed?.url === url ? previewOembed.info : null,
  });
  const explicitFolder = folderId !== inboxId();
  view.justSavedId = link.id;
  view.justSavedFolderId = link.folderId;
  clearTimeout(justSavedTimer);
  justSavedTimer = window.setTimeout(() => {
    if (view.justSavedId === link.id) view.justSavedId = null;
    if (view.justSavedFolderId === link.folderId) view.justSavedFolderId = null;
  }, 1100);

  // Toss the preview (or an instant tile from the Save button if submitted before
  // the preview debounce fired) into the pocket / destination folder.
  const preview = byId('savePreview').firstElementChild;
  const target = landingSpot(folderId);
  if (preview && preview.getBoundingClientRect().width > 0) {
    flyTo(preview, target);
  } else {
    const btnRect = byId('saveBtn').getBoundingClientRect();
    if (btnRect.width > 0) {
      const tile = fallbackTile(link);
      Object.assign(tile.style, {
        position: 'fixed',
        left: (btnRect.left + btnRect.width / 2 - 28) + 'px',
        top: (btnRect.top + btnRect.height / 2 - 28) + 'px',
        width: '56px',
        height: '56px',
        zIndex: '90',
        pointerEvents: 'none',
      });
      document.body.appendChild(tile);
      flyTo(tile, target);
      tile.remove();
    }
  }
  resetSaveForm();
  closeModal(sheet);
  showToast('Saved to ' + pathLabel(store.liveFolders(), link.folderId), true);
  for (const h of saveHooks) {
    try { h({ link, explicitFolder }); } catch (e) { console.error(e); }
  }
}

function showDup(existing: Link, url: string): void {
  dupFor = url;
  byId('dupFolderName').textContent = pathLabel(store.liveFolders(), existing.folderId);
  byId('dupNotice').hidden = false;
  // With the keyboard up the form scrolls, and a notice out of view makes Save look dead.
  byId('dupNotice').scrollIntoView({ block: 'nearest' });
  byId('dupOpenBtn').onclick = () => { openLink(existing); resetSaveForm(); closeModal(sheet); };
}

function onSave(force = false): void {
  const result = normalizeUrlInput(urlInput.value);
  if (result.error !== undefined) { showError(result.error); urlInput.focus(); return; }
  clearError();
  if (!checkNote(noteInput, byId('noteError'))) return;
  const dup = findDuplicate(result.url);
  if (dup && !force) { showDup(dup, result.url); return; }
  doSave(result.url);
}

/** Opens the sheet, optionally with a link already filled in. */
export function openSaveSheet(url?: string): void {
  if (url) { urlInput.value = url; clearError(); hideDup(); }
  updatePasteButton();
  renderTarget();
  renderPreview();
  // Empty: type or paste the link. Filled: the link is the point, so no
  // keyboard pops up over the preview; Save is one tap away.
  urlInput.toggleAttribute('autofocus', !urlInput.value);
  byId('saveBtn').toggleAttribute('autofocus', !!urlInput.value);
  openModal(sheet);
  const parsed = normalizeUrlInput(urlInput.value);
  const dup = parsed.url ? findDuplicate(parsed.url) : undefined;
  if (dup) showDup(dup, parsed.url!);
}

/** Prefills the sheet from a share (Android share target, iOS Shortcut, bookmarklet). */
export function applySharedPayload(payload: SharedPayload): void {
  if (!payload.url) {
    openSaveSheet();
    // Fill the alert after it's visible so screen readers announce it.
    requestAnimationFrame(() => showError('No link found in what was shared. Copy the link from the other app and paste it here.'));
    return;
  }
  const title = usableSharedTitle(payload.title);
  if (title) titleInput.value = cut(title, TITLE_MAX);
  // Keep the caption the app sent (minus a bare URL) for search and AI.
  const caption = [payload.title, payload.text, payload.urlParam]
    .filter((s) => s && s !== payload.url && !/^https?:\/\/\S+$/i.test(s)).join('\n').trim();
  pendingSharedText = cut(caption, 2000) || null;
  openSaveSheet(payload.url);
}

export function initSaveBox(): void {
  sheet = byId('saveSheet');
  urlInput = byId<HTMLInputElement>('urlInput');
  titleInput = byId<HTMLInputElement>('titleInput');
  noteInput = byId<HTMLTextAreaElement>('noteInput');
  urlErrorEl = byId('urlError');
  tagInput = createTagInput(byId('tagsInput'), {
    placeholder: '+ Add tag', label: 'Tags', suggestions: () => allTags(store.liveLinks()), onSubmit: () => onSave(),
  });

  setRenderer('saveTarget', renderTarget);
  byId('saveTargetBtn').onclick = async () => {
    const target = await pickFolder({ title: 'Save to', selectedId: view.saveTargetId });
    if (!target) return;
    view.saveTargetId = target;
    targetChosen = target !== defaultTarget();
    renderTarget();
  };

  byId('tabAddBtn').onclick = () => openSaveSheet();
  byId('saveCloseBtn').onclick = () => closeModal(sheet);
  byId('saveBtn').onclick = () => onSave();
  urlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); onSave(); } });
  urlInput.addEventListener('input', () => {
    clearError();
    updatePasteButton();
    if (dupFor) hideDup();
    clearTimeout(previewTimer);
    previewTimer = window.setTimeout(renderPreview, 300);
  });
  byId('urlPasteBtn').onclick = async () => {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) { showError('Your clipboard is empty.'); urlInput.focus(); return; }
      urlInput.value = firstSharedUrl([text]) || text;
      clearError();
      hideDup();
      updatePasteButton();
      renderPreview();
      const parsed = normalizeUrlInput(urlInput.value);
      if (parsed.url) {
        const dup = findDuplicate(parsed.url);
        if (dup) showDup(dup, parsed.url);
        else byId('saveBtn').focus();
      } else {
        urlInput.focus();
      }
    } catch {
      showToast('Paste straight into the link field.', false);
      urlInput.focus();
    }
  };
  titleInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') onSave(); });
  titleInput.addEventListener('input', updateFolderHint);
  noteInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); onSave(); }
  });
  noteInput.addEventListener('input', () => { clearNoteError(noteInput, byId('noteError')); updateFolderHint(); });

  byId('dupSaveAnywayBtn').onclick = () => onSave(true);
  byId('dupDismissBtn').onclick = hideDup;
}

/** Called on navigation: the default target follows the view unless the user picked one. */
export function resetSaveTarget(): void {
  targetChosen = false;
}
