import { AI_CONFIG } from '@shared/config.ts';
import { folderChoices, namedFolders, personDecided } from '@shared/vote.ts';
import type { ClassifyOutput, FolderContext } from '@shared/schemas.ts';
import { inboxId, moveLinks } from '../actions';
import { addAutoRule, getAutoRules, shouldOfferDomainRule } from '../data/rules';
import { store } from '../data/store';
import { pathLabel } from '../data/tree';
import type { AiMeta, Link } from '../data/types';
import { pickFolder } from '../ui/folderPicker';
import { showToast, type ToastAction } from '../ui/toast';

// What happens with a sorting result, whoever made it: the server (its results
// arrive through sync), the person's own Gemini key, or a local rule.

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

/**
 * Writes a result from the person's own key. A folder is only suggested, as for the server's model
 * (see decide in _server/worker.ts). Its aiMeta also tells the server's waiting job to skip the link.
 */
export function applyResult(id: string, result: ClassifyOutput, model: string): void {
  const cur = store.link(id);
  if (!cur) return;
  const patch: Partial<Link> = {};
  // Never overwrite what the user typed.
  if (!cur.title && result.title) { patch.title = result.title; patch.titleSource = 'ai'; }
  if (!cur.tags.length && result.tags.length) patch.tags = result.tags;

  const meta: AiMeta = {
    source: 'byok', model, at: Date.now(), output: result, outcome: 'kept', suggestion: null,
    ...(personDecided(cur.aiMeta) && { decided: true }),
  };
  const target = result.folder_id ? store.folder(result.folder_id) : undefined;
  // The user chose a folder (at save time or since): keep it.
  const stillInInbox = cur.folderId === inboxId();
  const mine = target && !target.isSystem ? target.id : null;
  const live = store.liveFolders();
  const named = namedFolders([cur.titleSource === 'ai' ? null : cur.title, cur.note, cur.sharedText, cur.url],
    live.filter((f) => !f.isSystem).map((f) => ({ id: f.id, path: pathLabel(live, f.id) })));
  const [first, ...more] = stillInInbox
    ? folderChoices([], { folderId: mine, newFolderPath: result.new_folder_path }, named) : [];
  if (first) {
    meta.outcome = 'suggested';
    // The model's reason and confidence are about its own choice.
    const isModels = first.folderId === mine;
    meta.suggestion = {
      ...first, reason: isModels ? result.reason : 'The folder name is in this link',
      confidence: isModels ? result.confidence : 0, ...(more.length && { more }),
    };
  }
  store.patch('links', id, { ...patch, aiMeta: meta });
}

/** The folders to offer for a link, without those deleted since. */
export function suggestedFolders(link: Link): Array<{ folderId: string | null; newFolderPath: string | null; label: string }> {
  const s = link.aiMeta?.outcome === 'suggested' ? link.aiMeta.suggestion : null;
  if (!s) return [];
  const folders = store.liveFolders();
  return [s, ...(s.more ?? [])]
    .map(({ folderId, newFolderPath }) => ({ folderId, newFolderPath, label: folderId ? pathLabel(folders, folderId) : newFolderPath || '' }))
    .filter((c) => c.label);
}

/** "Moved to X" with Undo and Change; one message with Undo for several links. Not for links the person has moved on since. */
export async function announceMoved(ids: string[]): Promise<void> {
  if (!ids.length || !await store.accepted()) return;
  const links = ids.map((id) => store.link(id))
    .filter((l): l is Link => !!l && (l.aiMeta?.output as ClassifyOutput | null)?.folder_id === l.folderId);
  if (!links.length) return;
  const [first] = links;
  const oneFolder = links.every((l) => l.folderId === first.folderId);
  const path = pathLabel(store.liveFolders(), first.folderId);
  const undo = { label: 'Undo', onClick: () => undoMove(links.map((l) => l.id)) };
  if (links.length > 1) {
    showToast('Moved ' + links.length + ' saves to ' + (oneFolder ? path : 'their folders'), true, [undo], 7000);
    return;
  }
  showToast('Moved to ' + path, true, [
    undo, { label: 'Change', onClick: () => void changeFolder(first.id) }, ...alwaysAction(first.url, first.folderId),
  ], 7000);
}

/** Back to the Inbox, marked so that it isn't sorted again. */
export function undoMove(ids: string[]): void {
  const inbox = inboxId();
  const links = ids.map((id) => store.link(id)).filter((l): l is Link => !!l);
  // One write: a sync in between would otherwise send the move without the mark.
  store.write('links', links.map((l) => ({ ...l, folderId: inbox, aiMeta: l.aiMeta && { ...l.aiMeta, outcome: 'undone' } })));
}

/** "Always for example.com", once a site keeps going to the same folder. */
export function alwaysAction(url: string, folderId: string): ToastAction[] {
  const domain = shouldOfferDomainRule(url, folderId, store.liveLinks(), getAutoRules());
  if (!domain) return [];
  return [{
    label: 'Always for ' + domain,
    onClick: () => {
      void addAutoRule('domain', domain, folderId).then(() => {
        showToast('Rule saved: ' + domain + ' -> ' + pathLabel(store.liveFolders(), folderId), true);
      });
    },
  }];
}

export function setOutcome(id: string, outcome: string): void {
  const l = store.link(id);
  if (l?.aiMeta) store.patch('links', id, { aiMeta: { ...l.aiMeta, outcome } });
}

export async function changeFolder(id: string): Promise<void> {
  const target = await pickFolder({ title: 'Move to', selectedId: store.link(id)?.folderId });
  if (!target) return;
  moveLinks([id], target);
  setOutcome(id, 'changed');
}

/** Which of the title and tags AI could still fill in, e.g. "title and tags"; '' if both are there. */
export function missingText(l: Pick<Link, 'title' | 'tags'>): string {
  return [!l.title && 'title', !l.tags.length && 'tags'].filter(Boolean).join(' and ');
}

export const SORTING_SLOW = 'Sorting takes longer than usual. It continues in the background.';

/** What to say after Sort Inbox. `done`: the saves with a new result; `waiting`: how many the server still has to sort. */
export function inboxSortMessage(total: number, done: Link[], waiting: number): string {
  if (!done.length) return SORTING_SLOW;
  const having = (outcome: string) => done.filter((l) => l.aiMeta?.outcome === outcome).length;
  const moved = having('moved'), suggested = having('suggested');
  const found = [moved && moved + ' moved', suggested && suggested + ' with suggestions'].filter(Boolean).join(', ');
  return `Checked ${done.length} of ${total} Inbox saves: ` + (found || 'no folder fits yet')
    + (done.length < total && waiting >= total - done.length ? '. The rest will follow.' : '');
}

/** What to say after a tapped re-sort. null: the move has its own message. */
export function resortMessage(before: Link, after: Link): string | null {
  if (!after.aiMeta || after.aiMeta.at === before.aiMeta?.at) return SORTING_SLOW;
  if (after.aiMeta.outcome === 'moved') return null;
  if (after.aiMeta.outcome === 'suggested') {
    const choices = suggestedFolders(after);
    return choices.length > 1 ? choices.length + ' folders may fit. Pick one in your Inbox.'
      : 'AI suggests ' + (choices[0]?.label ?? 'a folder') + '. You can accept it in your Inbox.';
  }
  const filled = [!before.title && after.title && 'title', !before.tags.length && after.tags.length && 'tags'].filter(Boolean).join(' and ');
  if (filled) return 'AI filled in the ' + filled;
  return after.folderId === inboxId() ? 'AI didn\'t find a folder that fits' : 'AI had nothing to add';
}
