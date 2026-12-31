import { SHARED_AI } from './config.ts';

/** A link's nearest filed neighbours. */
export type Near = Array<{ folderId: string; similarity: number }>;
/** A folder to offer: one the person has, or the path of a new one. */
export interface Choice { folderId: string | null; newFolderPath: string | null }

/** The folder that enough of a link's nearest filed neighbours agree on, or null. */
export function neighbourVote(near: Near): { folderId: string; share: number } | null {
  const { count, minSame, minShare } = SHARED_AI.vote;
  const nearest = near.filter((n) => n.similarity > 0).sort((a, b) => b.similarity - a.similarity).slice(0, count);
  const total = nearest.reduce((sum, n) => sum + n.similarity, 0);
  for (const folderId of new Set(nearest.map((n) => n.folderId))) {
    const same = nearest.filter((n) => n.folderId === folderId);
    const share = same.reduce((sum, n) => sum + n.similarity, 0) / total;
    // The tolerance lets exactly 70% pass despite floating point sums.
    if (same.length >= minSame && share >= minShare - 1e-9) return { folderId, share };
  }
  return null;
}

/** The neighbours' folders, the one with most of the similarity first. */
export function closestFolders(near: Near): string[] {
  const sums = new Map<string, number>();
  for (const n of near) if (n.similarity > 0) sums.set(n.folderId, (sums.get(n.folderId) ?? 0) + n.similarity);
  return [...sums].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}

const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Names made only of short words, such as "To Do" or "Job", turn up in ordinary sentences. */
const distinctive = (name: string) => /[\p{L}\p{N}]{4}/u.test(name);

/** The folders whose own name is written, as a whole word, in any of these parts of a link. */
export function namedFolders(parts: Array<string | null | undefined>, folders: Array<{ id: string; path: string }>): string[] {
  const text = parts.filter(Boolean).join(' ');
  return folders.filter(({ path }) => {
    const name = path.split(' › ').pop()!;
    return distinctive(name) && new RegExp(`(?<![\\p{L}\\p{N}])${literal(name)}(?![\\p{L}\\p{N}])`, 'iu').test(text);
  }).map((f) => f.id);
}

/**
 * What to offer when no vote is clear: folders named in the link, the closest saves' folder, the model's, then the next closest.
 * One of three was right for 79% of the owner's links, the model's folder alone for 44%.
 * A new folder comes on top of those, but not when the closest saves and the model name the same
 * one: then it was right for 80%. Small models hardly ever say that nothing fits, so when one does,
 * the new folder goes first, unless a folder is named in the link. Putting a named folder first
 * fixed 5 of 162 labelled links and broke none (scripts/eval-replay.ts).
 */
export function folderChoices(near: Near, model: Choice | null, named: string[] = []): Choice[] {
  const [first, ...rest] = closestFolders(near);
  const known = [...new Set([...named, first, model?.folderId, ...rest])].filter((id): id is string => !!id)
    .slice(0, SHARED_AI.maxChoices).map((folderId): Choice => ({ folderId, newFolderPath: null }));
  if (!model?.newFolderPath || (model.folderId && model.folderId === first)) return known;
  const fresh: Choice = { folderId: null, newFolderPath: model.newFolderPath };
  return model.folderId || named.length ? [...known, fresh] : [fresh, ...known];
}

/**
 * Whether the person has undone, dismissed or moved on from a result, so no vote may move the link
 * again. `decided` keeps that through later results, whose own outcome replaces the old one.
 */
export function personDecided(meta: unknown): boolean {
  if (!meta || typeof meta !== 'object') return false;
  const { decided, outcome } = meta as { decided?: unknown; outcome?: unknown };
  return decided === true || (typeof outcome === 'string' && outcome !== 'kept' && outcome !== 'suggested');
}
