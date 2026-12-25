import { enrichLink, ensureFolderPath, inboxId, moveLinks } from '../actions';
import { getAutoRules, loadAutoRules, suggestFolderLocally } from '../data/rules';
import { store } from '../data/store';
import { pathLabel } from '../data/tree';
import type { Link } from '../data/types';
import { addCardDecorator, addHeaderExtra } from '../ui/list';
import { onLinkSaved } from '../ui/saveBox';
import { showToast } from '../ui/toast';
import { renderMain, view } from '../ui/view';
import { aiReady } from './access';
import { requestSort, sortFailedMessage, sortNewSave } from './serverSort';
import { alwaysAction, changeFolder, inboxSortMessage, setOutcome, undoMove } from './sortResult';

// Sort on save. Saving never waits for AI: the link is stored first (in the
// chosen folder or the Inbox), then the person's own rules run on the device
// (free, <1 ms), and the server sorts the rest after it has synced.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sortSave(id: string): Promise<void> {
  // Give the oEmbed lookup a moment so both local rules and the server see the real video title.
  await Promise.race([enrichLink(id), sleep(1500)]);
  const link = store.link(id);
  if (!link) return;

  // The person's own rules run on the device, for everyone, even offline.
  if (link.folderId === inboxId()) {
    const local = suggestFolderLocally(
      { url: link.url, title: link.title, note: link.note, caption: link.sharedText, tags: link.tags },
      store.liveFolders(),
      store.liveLinks().filter((l) => l.id !== link.id),
      getAutoRules(),
    );
    const target = local?.source === 'rule' ? store.folder(local.folderId) : undefined;
    if (local && target && !target.isSystem) {
      const output = { reason: local.reason, confidence: local.confidence };
      store.patch('links', id, {
        folderId: target.id,
        aiMeta: { source: 'rule', model: 'local-rule', at: Date.now(), output, outcome: 'moved', suggestion: null },
      });
      if (await store.accepted()) showToast('Filed to ' + pathLabel(store.liveFolders(), target.id) + ' (' + local.reason + ')', true, [
        { label: 'Undo', onClick: () => undoMove([id]) },
        { label: 'Change', onClick: () => void changeFolder(id) },
      ], 7000);
    }
  }
  await sortNewSave(id);
}

async function acceptSuggestion(link: Link): Promise<void> {
  const s = link.aiMeta?.suggestion;
  if (!s) return;
  const folder = s.folderId && store.folder(s.folderId) ? store.folder(s.folderId)! : s.newFolderPath ? ensureFolderPath(s.newFolderPath) : null;
  if (!folder) return;
  moveLinks([link.id], folder.id);
  setOutcome(link.id, 'accepted');
  if (!await store.accepted()) return;
  showToast('Moved to ' + pathLabel(store.liveFolders(), folder.id), true, [
    { label: 'Undo', onClick: () => { moveLinks([link.id], inboxId()); setOutcome(link.id, 'suggested'); } },
    ...alwaysAction(link.url, folder.id),
  ], 7000);
}

/** "Suggested: Evolve · <reason> · ✓ / ✗" chip on Inbox cards (reason visible on mobile too). */
function suggestionChip(link: Link, main: HTMLElement): void {
  const meta = link.aiMeta;
  if (!meta || meta.outcome !== 'suggested' || !meta.suggestion || link.folderId !== inboxId()) return;
  const s = meta.suggestion;
  const label = s.folderId ? pathLabel(store.liveFolders(), s.folderId) : (s.newFolderPath || '');
  if (!label) return;
  const wrap = document.createElement('div');
  wrap.className = 'ai-suggest';
  const copy = document.createElement('div');
  copy.className = 'ai-suggest-copy';
  const text = document.createElement('span');
  text.className = 'ai-suggest-text';
  text.textContent = 'Suggested: ' + label + (s.folderId ? '' : ' (new)');
  copy.appendChild(text);
  if (s.reason) {
    const reason = document.createElement('span');
    reason.className = 'ai-suggest-reason';
    reason.textContent = s.reason;
    copy.appendChild(reason);
  }
  const yes = document.createElement('button');
  yes.type = 'button';
  yes.className = 'ai-suggest-btn';
  yes.textContent = '✓';
  yes.setAttribute('aria-label', 'Move to ' + label);
  yes.onclick = (e) => { e.stopPropagation(); void acceptSuggestion(link); };
  const no = document.createElement('button');
  no.type = 'button';
  no.className = 'ai-suggest-btn';
  no.textContent = '✗';
  no.setAttribute('aria-label', 'Dismiss suggestion');
  no.onclick = (e) => { e.stopPropagation(); setOutcome(link.id, 'rejected'); };
  wrap.append(copy, yes, no);
  main.appendChild(wrap);
}

// ---- Batch Inbox Sort (up to 5 unsorted items at a time) ----
/** Without a result, or with a suggestion whose folder is gone. */
export function needsSort(l: Link): boolean {
  const { outcome, suggestion } = l.aiMeta ?? {};
  return l.folderId === inboxId() && (!l.aiMeta || outcome === 'kept'
    || (outcome === 'suggested' && !!suggestion?.folderId && !pathLabel(store.liveFolders(), suggestion.folderId)));
}

let batchSorting = false;

async function sortInboxBatch(): Promise<void> {
  if (batchSorting || !aiReady()) return;
  const todo = store.liveLinks()
    .filter(needsSort)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 5);
  if (!todo.length) { showToast('Everything in Inbox is already sorted or suggested.', true); return; }

  batchSorting = true;
  renderMain();
  try {
    const ids = todo.map((l) => l.id);
    const result = await requestSort(ids);
    if (!result) { showToast(sortFailedMessage(), false); return; }
    if (result.limit) return; // it has its own message
    // Only results that have arrived here: the sync after the sort may have failed.
    const done = todo.map((l) => store.link(l.id)).filter((l, i) => l !== undefined && l.aiMeta !== null && l.aiMeta.at !== todo[i].aiMeta?.at) as Link[];
    showToast(inboxSortMessage(ids.length, done, result.waiting), true);
  } finally {
    batchSorting = false;
    renderMain();
  }
}

function inboxSortHeaderButton(container: HTMLElement): void {
  if (view.mode !== 'folder' || view.folderId !== inboxId() || !aiReady()) return;
  const unsorted = store.liveLinks().filter(needsSort);
  if (!unsorted.length && !batchSorting) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn-ghost';
  btn.disabled = batchSorting;
  btn.textContent = batchSorting ? 'Sorting…' : `Sort Inbox (${Math.min(unsorted.length, 5)})`;
  btn.onclick = () => void sortInboxBatch();
  container.prepend(btn);
}

export function initSortOnSave(): void {
  void loadAutoRules();
  onLinkSaved(({ link }) => { void sortSave(link.id); });
  addCardDecorator(suggestionChip);
  addHeaderExtra(inboxSortHeaderButton);
}
