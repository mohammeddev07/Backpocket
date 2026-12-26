import { enrichLink, ensureFolderPath, inboxId, moveLinks } from '../actions';
import { AUTO_RULES_KEY, getAutoRules, loadAutoRules, suggestFolderLocally } from '../data/rules';
import { store } from '../data/store';
import { pathLabel } from '../data/tree';
import type { Link } from '../data/types';
import { runButtonProgress } from '../ui/interactions';
import { addCardDecorator, addHeaderExtra } from '../ui/list';
import { onLinkSaved } from '../ui/saveBox';
import { showToast } from '../ui/toast';
import { renderMain, view } from '../ui/view';
import { aiReady } from './access';
import type { RunResult } from './client';
import { requestSort, sortFailedMessage, sortNewSave } from './serverSort';
import { alwaysAction, changeFolder, inboxSortMessage, setOutcome, suggestedFolders, undoMove } from './sortResult';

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

type Choice = ReturnType<typeof suggestedFolders>[number];

async function acceptSuggestion(link: Link, choice: Choice): Promise<void> {
  const folder = choice.folderId ? store.folder(choice.folderId) : ensureFolderPath(choice.newFolderPath!);
  if (!folder || folder.deletedAt) return;
  moveLinks([link.id], folder.id);
  setOutcome(link.id, 'accepted');
  if (!await store.accepted()) return;
  showToast('Moved to ' + pathLabel(store.liveFolders(), folder.id), true, [
    { label: 'Undo', onClick: () => { moveLinks([link.id], inboxId()); setOutcome(link.id, 'suggested'); } },
    ...alwaysAction(link.url, folder.id),
  ], 7000);
}

/** "Move to [Job] [Evolve] [Food] ✗" on Inbox cards: a tap on a folder files the link there. */
export function suggestionChips(link: Link, main: HTMLElement): void {
  const choices = link.folderId === inboxId() ? suggestedFolders(link) : [];
  if (!choices.length) return;
  const wrap = document.createElement('div');
  wrap.className = 'ai-suggest';
  wrap.setAttribute('role', 'group');
  wrap.setAttribute('aria-label', 'Suggested folders');
  const list = document.createElement('div');
  list.className = 'ai-suggest-list';
  const title = document.createElement('span');
  title.className = 'ai-suggest-title';
  title.textContent = 'Move to';
  list.appendChild(title);
  for (const choice of choices) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ai-suggest-folder';
    const text = document.createElement('span');
    text.textContent = choice.label + (choice.folderId ? '' : ' (new)');
    btn.appendChild(text);
    btn.title = text.textContent;
    btn.setAttribute('aria-label', 'Move to ' + text.textContent);
    btn.onclick = (e) => { e.stopPropagation(); void acceptSuggestion(link, choice); };
    list.appendChild(btn);
  }
  const no = document.createElement('button');
  no.type = 'button';
  no.className = 'ai-suggest-btn';
  no.textContent = '✗';
  no.setAttribute('aria-label', choices.length > 1 ? 'Dismiss suggestions' : 'Dismiss suggestion');
  no.onclick = (e) => { e.stopPropagation(); setOutcome(link.id, 'rejected'); };
  // With several, one reason would seem to be about all of them.
  const suggestion = link.aiMeta?.suggestion;
  const reason = !suggestion?.more?.length && suggestion?.reason;
  if (reason) {
    const line = document.createElement('span');
    line.className = 'ai-suggest-reason';
    line.textContent = reason;
    list.appendChild(line);
  }
  wrap.append(list, no);
  main.appendChild(wrap);
}

// ---- Batch Inbox Sort (up to 5 unsorted items at a time) ----
/** Without a result, or with suggestions whose folders are all gone. */
export function needsSort(l: Link): boolean {
  const outcome = l.aiMeta?.outcome;
  return l.folderId === inboxId() && (!l.aiMeta || outcome === 'kept'
    || (outcome === 'suggested' && !suggestedFolders(l).length));
}

/** The button that shows the progress. The header is rebuilt on every change, so it is put back each time. */
let sortingBtn: HTMLButtonElement | null = null;

async function sortInboxBatch(btn: HTMLButtonElement): Promise<void> {
  if (sortingBtn || !aiReady()) return;
  const todo = store.liveLinks()
    .filter(needsSort)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 5);
  if (!todo.length) { showToast('Everything in Inbox is already sorted or suggested.', true); return; }

  sortingBtn = btn;
  try {
    const ids = todo.map((l) => l.id);
    const result = await runButtonProgress(btn, () => requestSort(ids), {
      workingLabel: 'Sorting…',
      doneLabel: 'Done',
      doneHoldMs: 900,
      pace: 0.03, // sorting takes a few seconds per link
      isSuccess: (r) => { const run = r as RunResult | null; return !!run?.done.length && !run.limit; },
    });
    if (!result) { showToast(sortFailedMessage(), false); return; }
    if (result.limit) return; // it has its own message
    // Only results that have arrived here: the sync after the sort may have failed.
    const done = todo.map((l) => store.link(l.id)).filter((l, i) => l !== undefined && l.aiMeta !== null && l.aiMeta.at !== todo[i].aiMeta?.at) as Link[];
    showToast(inboxSortMessage(ids.length, done, result.waiting), true);
  } finally {
    sortingBtn = null;
    renderMain();
  }
}

export function inboxSortHeaderButton(container: HTMLElement): void {
  if (view.mode !== 'folder' || view.folderId !== inboxId() || !aiReady()) return;
  if (sortingBtn) { container.prepend(sortingBtn); return; }
  const unsorted = store.liveLinks().filter(needsSort);
  if (!unsorted.length) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn-ghost';
  btn.textContent = `Sort Inbox (${Math.min(unsorted.length, 5)})`;
  btn.onclick = () => void sortInboxBatch(btn);
  container.prepend(btn);
}

export function initSortOnSave(): void {
  void loadAutoRules();
  store.onMeta(AUTO_RULES_KEY, () => void loadAutoRules());
  onLinkSaved(({ link }) => { void sortSave(link.id); });
  addCardDecorator(suggestionChips);
  addHeaderExtra(inboxSortHeaderButton);
}
