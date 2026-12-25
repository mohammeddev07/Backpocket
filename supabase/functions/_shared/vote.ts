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

/**
 * What to offer when no vote is clear: the closest saves' folder, the model's, then the next closest.
 * One of three was right for 76% of the owner's links, the model's folder alone for 34%.
 */
export function folderChoices(near: Near, model: Choice | null): Choice[] {
  const [first, ...rest] = closestFolders(near).map((folderId): Choice => ({ folderId, newFolderPath: null }));
  const seen = new Set<string>();
  return [first, model, ...rest].filter((c): c is Choice => {
    const key = c && (c.folderId ?? c.newFolderPath);
    return !!key && !seen.has(key) && !!seen.add(key);
  }).slice(0, SHARED_AI.maxChoices);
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
