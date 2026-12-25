import { markOpened } from '../actions';
import { aiReady } from '../ai/access';
import { classifyLink } from '../ai/sortOnSave';
import { store } from '../data/store';
import type { Link } from '../data/types';
import { isWebUrl } from '../data/urls';
import { allTags } from '../search/filters';
import { domainOf } from '../platform';
import { byId } from './dom';
import { relativeTime } from './format';
import { pickFolder, setPickerButton } from './folderPicker';
import { closeModal, onModalClose, openModal } from './modal';
import { checkNote, clearNoteError } from './noteField';
import { createTagInput, type TagInput } from './tagInput';
import { showToast } from './toast';
import { view } from './view';

// Edit a saved link: title, note, tags, folder and done status.

let editingId: string | null = null;
let folderId = '';
/** The note as the field showed it on opening, to tell whether it was changed. */
let openedNote = '';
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
  const note = byId<HTMLTextAreaElement>('editNote');
  note.value = link.note || '';
  openedNote = note.value;
  clearNoteError(note, byId('editNoteError'));
  tagInput.set(link.tags);
  setPickerButton(byId('editFolderBtn'), folderId);
  byId<HTMLInputElement>('editDone').checked = link.status === 'done';
  const cap = byId('editCaptionWrap') as HTMLDetailsElement;
  cap.hidden = !link.sharedText;
  cap.open = false;
  byId('editCaption').textContent = link.sharedText || '';
  renderAiTrace(link);
  view.editing = true;
  openModal(byId('linkModal'));
  setTimeout(() => {
    if (focus === 'tags') tagInput.focus();
    else byId(focus === 'note' ? 'editNote' : 'editTitle').focus();
  }, 60);
}

function save(): void {
  const link = editingId ? store.link(editingId) : undefined;
  const note = byId<HTMLTextAreaElement>('editNote');
  if (link) {
    if (!checkNote(note, byId('editNoteError'), openedNote)) return;
    const title = byId<HTMLInputElement>('editTitle').value.trim() || null;
    const titleChanged = title !== link.title;
    store.write('links', [{
      ...link,
      title,
      titleSource: titleChanged ? (title ? 'user' : null) : link.titleSource,
      note: note.value.trim() || null,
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
  const note = byId<HTMLTextAreaElement>('editNote');
  note.addEventListener('input', () => clearNoteError(note, byId('editNoteError')));
  note.addEventListener('keydown', (e) => {
    const ke = e as KeyboardEvent;
    if (ke.key === 'Enter' && (ke.metaKey || ke.ctrlKey)) { ke.preventDefault(); save(); }
  });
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
  byId('editResortBtn').onclick = async () => {
    const id = editingId;
    if (!id) return;
    const btn = byId<HTMLButtonElement>('editResortBtn');
    btn.disabled = true;
    btn.textContent = 'Sorting…';
    const ok = await classifyLink(id, false, { forceAi: true });
    btn.disabled = false;
    btn.textContent = 'Re-sort with AI';
    const updated = store.link(id);
    if (updated) {
      folderId = updated.folderId;
      setPickerButton(byId('editFolderBtn'), folderId);
      if (updated.title && !byId<HTMLInputElement>('editTitle').value.trim()) {
        byId<HTMLInputElement>('editTitle').value = updated.title;
      }
      if (updated.tags.length && !tagInput.get().length) tagInput.set(updated.tags);
      renderAiTrace(updated);
    }
    if (ok) showToast('Updated with AI suggestion', true);
  };
}

function renderAiTrace(link: Link): void {
  const wrap = byId('editAiWrap') as HTMLDetailsElement;
  const summary = byId('editAiSummary');
  const resortBtn = byId<HTMLButtonElement>('editResortBtn');
  const meta = link.aiMeta;
  const canAi = aiReady();
  wrap.hidden = !meta && !canAi;
  wrap.open = false;
  resortBtn.hidden = !canAi;
  if (!meta) {
    summary.textContent = 'Not sorted by AI yet. Tap below to suggest a folder, clean title and tags.';
    return;
  }
  const sourceLabel = meta.source === 'byok' ? 'Your Gemini key'
    : meta.source === 'rule' ? 'Local rule'
    : meta.source === 'local' ? 'Local hint'
    : 'Backpocket\'s AI';
  const out = (meta.output && typeof meta.output === 'object' ? meta.output : {}) as { reason?: string; confidence?: number };
  const conf = typeof out.confidence === 'number' ? Math.round(out.confidence * 100) + '% confidence' : '';
  const bits = [
    `${sourceLabel} (${meta.model})`,
    meta.outcome ? `outcome: ${meta.outcome}` : '',
    conf,
    relativeTime(meta.at),
  ].filter(Boolean);
  summary.textContent = bits.join(' · ') + (out.reason ? `. ${out.reason}` : '');
}
