import { AI_CONFIG } from '@shared/config.ts';
import type { ClassifyOutput, FolderContext } from '@shared/schemas.ts';
import { enrichLink, ensureFolderPath, inboxId, moveLinks } from '../actions';
import { addAutoRule, getAutoRules, loadAutoRules, shouldOfferDomainRule, suggestFolderLocally } from '../data/rules';
import { store } from '../data/store';
import { pathLabel } from '../data/tree';
import type { AiMeta, Link } from '../data/types';
import { openByokModal } from '../ui/aiUi';
import { pickFolder } from '../ui/folderPicker';
import { addCardDecorator, addHeaderExtra } from '../ui/list';
import { onLinkSaved } from '../ui/saveBox';
import { showToast } from '../ui/toast';
import { renderMain, view } from '../ui/view';
import { aiMode, aiReady } from './access';
import { AiError, aiCall, aiErrorMessage } from './client';
import { showAiNoticeOnce } from './notice';

// Sort on save. Saving never waits for AI: the link is stored first (in the
// chosen folder or the Inbox), then deterministic local rules run first (free,
// <1 ms), and Gemini runs in the background when needed.

/** Folder paths with ids + a few example titles, most recently used first. */
export function folderContext(): FolderContext[] {
  const folders = store.liveFolders().filter((f) => !f.isSystem);
  const links = store.liveLinks().sort((a, b) => b.createdAt - a.createdAt);
  const examples = new Map<string, string[]>();
  const lastUsed = new Map<string, number>();
  for (const l of links) {
    if (!lastUsed.has(l.folderId)) lastUsed.set(l.folderId, l.createdAt);
    const ex = examples.get(l.folderId) || [];
    if (ex.length < AI_CONFIG.maxExamplesPerFolder && l.title) { ex.push(l.title); examples.set(l.folderId, ex); }
  }
  return folders
    .sort((a, b) => (lastUsed.get(b.id) || b.createdAt) - (lastUsed.get(a.id) || a.createdAt))
    .slice(0, AI_CONFIG.maxFolders)
    .map((f) => ({ id: f.id, path: pathLabel(store.liveFolders(), f.id), examples: examples.get(f.id) || [] }));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function classifyLink(id: string, explicitFolder: boolean, opts: { forceAi?: boolean } = {}): Promise<boolean> {
  // Give the oEmbed lookup a moment so both local rules and Gemini see the real video title.
  await Promise.race([enrichLink(id), sleep(1500)]);
  const link = store.link(id);
  if (!link) return false;

  const inbox = inboxId();
  // Layer 1: Deterministic user rules run even offline / without AI.
  if (!opts.forceAi && !explicitFolder && link.folderId === inbox) {
    const local = suggestFolderLocally(
      { url: link.url, title: link.title, note: link.note, caption: link.sharedText, tags: link.tags },
      store.liveFolders(),
      store.liveLinks().filter((l) => l.id !== link.id),
      getAutoRules(),
    );
    if (local && local.source === 'rule') {
      const target = store.folder(local.folderId);
      if (target && !target.isSystem) {
        const meta: AiMeta = {
          source: 'rule',
          model: 'local-rule',
          at: Date.now(),
          output: { reason: local.reason, confidence: local.confidence },
          outcome: 'moved',
          suggestion: null,
        };
        store.patch('links', id, { folderId: target.id, aiMeta: meta });
        const path = pathLabel(store.liveFolders(), target.id);
        showToast('Filed to ' + path + ' (' + local.reason + ')', true, [
          { label: 'Undo', onClick: () => { moveLinks([id], inbox); setOutcome(id, 'undone'); } },
          { label: 'Change', onClick: () => void changeFolder(id) },
        ], 7000);
        // If we already have a title, skip spending a Gemini call.
        if (link.title) return true;
      }
    }
  }

  if (!aiReady()) return false;
  showAiNoticeOnce();

  let result: ClassifyOutput;
  let model: string;
  try {
    ({ result, model } = await aiCall('classify', {
      input: {
        url: link.url, platform: link.platform,
        title: link.titleSource === 'user' ? link.title : null,
        oembedTitle: link.titleSource === 'oembed' ? link.title : null,
        caption: link.sharedText, note: link.note,
        folders: folderContext(),
      },
    }));
  } catch (e) {
    if (e instanceof AiError && e.code === 'rate_limited') showToast(aiErrorMessage(e), false);
    else if (e instanceof AiError && e.code === 'bad_key') {
      showToast('Your Gemini key was rejected.', false, [{ label: 'Fix key', onClick: () => openByokModal() }], 8000);
    }
    return false;
  }
  applyResult(id, result, model, explicitFolder);
  return true;
}

export function applyResult(id: string, result: ClassifyOutput, model: string, explicitFolder: boolean): void {
  const cur = store.link(id);
  if (!cur) return;
  const inbox = inboxId();
  const patch: Partial<Link> = {};
  // Never overwrite what the user typed.
  if (!cur.title && result.title) { patch.title = result.title; patch.titleSource = 'ai'; }
  if (!cur.tags.length && result.tags.length) patch.tags = result.tags;

  const meta: AiMeta = {
    source: aiMode() === 'byok' ? 'byok' : 'server', model, at: Date.now(), output: result, outcome: 'kept', suggestion: null,
  };
  const target = result.folder_id ? store.folder(result.folder_id) : undefined;
  // The user chose a folder (at save time or since): keep it.
  const stillInInbox = !explicitFolder && cur.folderId === inbox;
  if (stillInInbox && target && !target.isSystem && result.confidence >= AI_CONFIG.autoApplyConfidence) {
    patch.folderId = target.id;
    meta.outcome = 'moved';
  } else if (stillInInbox && ((target && !target.isSystem) || result.new_folder_path)) {
    meta.outcome = 'suggested';
    meta.suggestion = {
      folderId: target && !target.isSystem ? target.id : null,
      newFolderPath: target ? null : result.new_folder_path,
      reason: result.reason, confidence: result.confidence,
    };
  }
  store.patch('links', id, { ...patch, aiMeta: meta });

  if (meta.outcome === 'moved' && target) {
    const path = pathLabel(store.liveFolders(), target.id);
    const domainForRule = shouldOfferDomainRule(cur.url, target.id, store.liveLinks(), getAutoRules());
    const toastActions = [
      { label: 'Undo', onClick: () => { moveLinks([id], inbox); setOutcome(id, 'undone'); } },
      { label: 'Change', onClick: () => void changeFolder(id) },
    ];
    if (domainForRule) {
      toastActions.push({
        label: 'Always for ' + domainForRule,
        onClick: () => {
          void addAutoRule('domain', domainForRule, target.id).then(() => {
            showToast('Rule saved: ' + domainForRule + ' -> ' + path, true);
          });
        },
      });
    }
    showToast('Moved to ' + path, true, toastActions, 7000);
  }
}

function setOutcome(id: string, outcome: string): void {
  const l = store.link(id);
  if (l?.aiMeta) store.patch('links', id, { aiMeta: { ...l.aiMeta, outcome } });
}

async function changeFolder(id: string): Promise<void> {
  const target = await pickFolder({ title: 'Move to', selectedId: store.link(id)?.folderId });
  if (!target) return;
  moveLinks([id], target);
  setOutcome(id, 'changed');
}

function acceptSuggestion(link: Link): void {
  const s = link.aiMeta?.suggestion;
  if (!s) return;
  const folder = s.folderId && store.folder(s.folderId) ? store.folder(s.folderId)! : s.newFolderPath ? ensureFolderPath(s.newFolderPath) : null;
  if (!folder) return;
  moveLinks([link.id], folder.id);
  setOutcome(link.id, 'accepted');
  const path = pathLabel(store.liveFolders(), folder.id);
  const domainForRule = shouldOfferDomainRule(link.url, folder.id, store.liveLinks(), getAutoRules());
  const actions: Array<{ label: string; onClick: () => void }> = [
    { label: 'Undo', onClick: () => { moveLinks([link.id], inboxId()); setOutcome(link.id, 'suggested'); } },
  ];
  if (domainForRule) {
    actions.push({
      label: 'Always for ' + domainForRule,
      onClick: () => {
        void addAutoRule('domain', domainForRule, folder.id).then(() => {
          showToast('Rule saved: ' + domainForRule + ' -> ' + path, true);
        });
      },
    });
  }
  showToast('Moved to ' + path, true, actions, 7000);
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
  yes.onclick = (e) => { e.stopPropagation(); acceptSuggestion(link); };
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
let batchSorting = false;
let batchProgress = '';

async function sortInboxBatch(): Promise<void> {
  if (batchSorting || !aiReady()) return;
  const inbox = inboxId();
  const todo = store.liveLinks()
    .filter((l) => l.folderId === inbox && (!l.aiMeta || l.aiMeta.outcome === 'kept'))
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 5);
  if (!todo.length) { showToast('Everything in Inbox is already sorted or suggested.', true); return; }

  batchSorting = true;
  let done = 0;
  try {
    for (let i = 0; i < todo.length; i++) {
      batchProgress = `Sorting ${i + 1} of ${todo.length}…`;
      renderMain();
      const ok = await classifyLink(todo[i].id, false, { forceAi: true });
      if (ok) done++;
      if (i < todo.length - 1) await sleep(800);
    }
    showToast(`Sorted ${done} of ${todo.length} Inbox saves`, true);
  } finally {
    batchSorting = false;
    batchProgress = '';
    renderMain();
  }
}

function inboxSortHeaderButton(container: HTMLElement): void {
  if (view.mode !== 'folder' || view.folderId !== inboxId() || !aiReady()) return;
  const unsorted = store.liveLinks().filter((l) => l.folderId === view.folderId && (!l.aiMeta || l.aiMeta.outcome === 'kept'));
  if (!unsorted.length && !batchSorting) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn-ghost';
  btn.disabled = batchSorting;
  btn.textContent = batchSorting ? batchProgress : `Sort Inbox (${Math.min(unsorted.length, 5)})`;
  btn.onclick = () => void sortInboxBatch();
  container.prepend(btn);
}

export function initSortOnSave(): void {
  void loadAutoRules();
  onLinkSaved(({ link, explicitFolder }) => { void classifyLink(link.id, explicitFolder); });
  addCardDecorator(suggestionChip);
  addHeaderExtra(inboxSortHeaderButton);
}
