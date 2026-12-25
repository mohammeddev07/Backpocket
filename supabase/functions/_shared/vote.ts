import { SHARED_AI } from './config.ts';

/** The folder that enough of a link's nearest filed neighbours agree on, or null. */
export function neighbourVote(near: Array<{ folderId: string; similarity: number }>): { folderId: string; share: number } | null {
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

/**
 * Whether the person has undone, dismissed or moved on from a result, so no vote may move the link
 * again. `decided` keeps that through later results, whose own outcome replaces the old one.
 */
export function personDecided(meta: unknown): boolean {
  if (!meta || typeof meta !== 'object') return false;
  const { decided, outcome } = meta as { decided?: unknown; outcome?: unknown };
  return decided === true || (typeof outcome === 'string' && outcome !== 'kept' && outcome !== 'suggested');
}
