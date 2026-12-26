import { inboxId, markOpened } from '../actions';
import { aiReady } from '../ai/access';
import { requestSort, sortFailedMessage } from '../ai/serverSort';
import { missingText, resortMessage } from '../ai/sortResult';
import { mergeEdit } from '../data/mergeEdit';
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
import { endEditing, view } from './view';

// Edit a saved link: title, note, tags, folder and done status.

let editingId: string | null = null;
let folderId = '';
/** The note as the field showed it on opening, to tell whether it was changed. */
let openedNote = '';
/** The link as the form was filled, on opening or by a re-sort: a field nobody touched must not undo a sort or another tab's change made meanwhile. */
let opened: Link;
/** Links whose re-sort is still running, also after the form was closed. */
const sorting = new Set<string>();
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
  opened = link;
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
    const done = byId<HTMLInputElement>('editDone').checked;
    const typed = byId<HTMLInputElement>('editTitle').value.trim() || null;
    const title = typed === opened.title ? link.title : typed;
    const tags = tagInput.get();
    const titleChanged = title !== link.title;
    store.write('links', [{
      ...link,
      title,
      titleSource: titleChanged ? (title ? 'user' : null) : link.titleSource,
      note: note.value === openedNote ? link.note : note.value.trim() || null,
      tags: mergeEdit({ tags: opened.tags }, { tags }, { tags: link.tags }).tags,
      folderId: folderId === opened.folderId ? link.folderId : folderId,
      status: done === (opened.status === 'done') ? link.status : done ? 'done' : 'unread',
    }]);
    showToast('Saved changes', true);
  } else if (editingId) {
    showToast('This save was deleted, so your changes were not kept', false);
  }
  closeModal(byId('linkModal'));
}

export function initLinkEditor(): void {
  const modal = byId('linkModal');
  tagInput = createTagInput(byId('editTags'), {
    placeholder: 'Add tags…', label: 'Tags', suggestions: () => allTags(store.liveLinks()),
  });
  onModalClose(modal, () => { editingId = null; endEditing(); });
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
    const before = editingId ? store.link(editingId) : undefined;
    if (!before) return;
    sorting.add(before.id);
    renderAiTrace(before);
    byId<HTMLDetailsElement>('editAiWrap').open = true;
    const result = await requestSort([before.id]);
    sorting.delete(before.id);
    const updated = store.link(before.id);
    if (updated && editingId === before.id) {
      // Only what wasn't changed in the form meanwhile.
      if (folderId === before.folderId) {
        folderId = updated.folderId;
        opened = { ...opened, folderId };
        setPickerButton(byId('editFolderBtn'), folderId);
      }
      if (updated.title && !byId<HTMLInputElement>('editTitle').value.trim()) {
        byId<HTMLInputElement>('editTitle').value = updated.title;
        opened = { ...opened, title: updated.title };
      }
      if (updated.tags.length && !tagInput.get().length) {
        tagInput.set(updated.tags);
        opened = { ...opened, tags: updated.tags };
      }
      renderAiTrace(updated);
    }
    if (!result) { showToast(sortFailedMessage(), false); return; }
    const message = updated && !result.limit ? resortMessage(before, updated) : null;
    if (message) showToast(message, true);
  };
}

function renderAiTrace(link: Link): void {
  const wrap = byId('editAiWrap') as HTMLDetailsElement;
  const summary = byId('editAiSummary');
  const resortBtn = byId<HTMLButtonElement>('editResortBtn');
  const meta = link.aiMeta;
  // A filed link stays where it is; AI can only fill in what's missing.
  const missing = missingText(link);
  const canSort = link.folderId === inboxId();
  const canAi = aiReady() && (canSort || !!missing);
  wrap.hidden = !meta && !canAi;
  wrap.open = false;
  resortBtn.hidden = !canAi;
  resortBtn.disabled = sorting.has(link.id);
  resortBtn.textContent = resortBtn.disabled ? 'Sorting…' : canSort ? 'Re-sort with AI' : 'Fill in ' + missing + ' with AI';
  if (!meta) {
    summary.textContent = 'Not sorted by AI yet. Tap below to ' + (canSort ? 'find a folder, a title and tags.' : 'fill in the ' + missing + '.');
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
