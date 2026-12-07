import { markOpened } from '../actions';
import { store } from '../data/store';
import type { Link } from '../data/types';
import { isWebUrl } from '../data/urls';
import { allTags } from '../search/filters';
import { domainOf } from '../platform';
import { byId } from './dom';
import { pickFolder, setPickerButton } from './folderPicker';
import { closeModal, onModalClose, openModal } from './modal';
import { createTagInput, type TagInput } from './tagInput';
import { showToast } from './toast';
import { view } from './view';

// Edit a saved link: title, note, tags, folder and done status.

let editingId: string | null = null;
let folderId = '';
let tagInput: TagInput;
let onDelete: (ids: string[]) => void = () => {};

export function setEditorDeleteHandler(fn: (ids: string[]) => void): void { onDelete = fn; }

function shortUrlDisplay(raw: string): string {
  try {
    const u = new URL(raw);
    const path = (u.pathname === '/' ? '' : u.pathname) + u.search;
    const combined = u.hostname.replace(/^www\./, '') + path;
    return combined.length > 56 ? combined.slice(0, 53) + '…' : combined;
  } catch {
    return domainOf(raw);
  }
}

export function openLinkEditor(link: Link, focus: 'title' | 'note' | 'tags' = 'title'): void {
  editingId = link.id;
  folderId = link.folderId;
  const urlEl = byId('editUrl');
  urlEl.textContent = shortUrlDisplay(link.url);
  urlEl.title = link.url;
  byId('editOpenUrlBtn').hidden = !isWebUrl(link.url);
  byId<HTMLInputElement>('editTitle').value = link.title || '';
  byId<HTMLTextAreaElement>('editNote').value = link.note || '';
  tagInput.set(link.tags);
  setPickerButton(byId('editFolderBtn'), folderId);
  byId<HTMLInputElement>('editDone').checked = link.status === 'done';
  const cap = byId('editCaptionWrap') as HTMLDetailsElement;
  cap.hidden = !link.sharedText;
  cap.open = false;
  byId('editCaption').textContent = link.sharedText || '';
  view.editing = true;
  openModal(byId('linkModal'));
  setTimeout(() => {
    if (focus === 'tags') tagInput.focus();
    else byId(focus === 'note' ? 'editNote' : 'editTitle').focus();
  }, 60);
}

function save(): void {
  const link = editingId ? store.link(editingId) : undefined;
  if (link) {
    const title = byId<HTMLInputElement>('editTitle').value.trim() || null;
    const titleChanged = title !== link.title;
    store.write('links', [{
      ...link,
      title,
      titleSource: titleChanged ? (title ? 'user' : null) : link.titleSource,
      note: byId<HTMLTextAreaElement>('editNote').value.trim() || null,
      tags: tagInput.get(),
      folderId,
      status: byId<HTMLInputElement>('editDone').checked ? 'done' : 'unread',
    }]);
    showToast('Saved changes', true);
  }
  closeModal(byId('linkModal'));
}

export function initLinkEditor(): void {
  const modal = byId('linkModal');
  tagInput = createTagInput(byId('editTags'), {
    placeholder: 'Add tags…', label: 'Tags', suggestions: () => allTags(store.liveLinks()),
  });
  onModalClose(modal, () => { editingId = null; view.editing = false; });
  byId('editCancelBtn').onclick = () => closeModal(modal);
  byId('editSaveBtn').onclick = save;
  byId('editTitle').addEventListener('keydown', (e) => { if ((e as KeyboardEvent).key === 'Enter') save(); });
  byId('editCopyUrlBtn').onclick = () => {
    const link = editingId ? store.link(editingId) : undefined;
    if (!link) return;
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(link.url).then(() => showToast('Link copied', true)).catch(() => showToast('Copy failed', false));
    }
  };
  byId('editOpenUrlBtn').onclick = () => {
    const link = editingId ? store.link(editingId) : undefined;
    if (!link || !isWebUrl(link.url)) return;
    window.open(link.url, '_blank', 'noopener,noreferrer');
    markOpened(link.id);
  };
  byId('editDeleteBtn').onclick = () => {
    const id = editingId;
    closeModal(modal);
    if (id) onDelete([id]);
  };
  byId('editFolderBtn').onclick = async () => {
    const target = await pickFolder({ title: 'Move to', selectedId: folderId });
    if (!target) return;
    folderId = target;
    setPickerButton(byId('editFolderBtn'), folderId);
  };
}
