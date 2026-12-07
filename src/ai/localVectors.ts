import type { SearchFilters, SearchHit } from '@shared/schemas.ts';
import type { StoredVector } from '../data/localStore';
import type { Link } from '../data/types';
import { isRevisitCandidate } from '../search/filters';

// Local quantized vector index: symmetric int8 quantization (~768 bytes/link,
// <0.001 cosine error) so guest BYOK users and offline devices get semantic
// search, "More like this", near-duplicate warnings and smart Daily Queue picks
// in <5 ms with zero server dependency.

export function quantizeVector(vec: number[]): { q: Int8Array; scale: number } {
  let maxAbs = 0;
  for (let i = 0; i < vec.length; i++) {
    const a = Math.abs(vec[i]!);
    if (a > maxAbs) maxAbs = a;
  }
  const scale = maxAbs > 0 ? maxAbs / 127 : 1;
  const q = new Int8Array(vec.length);
  for (let i = 0; i < vec.length; i++) {
    const v = Math.round((vec[i]! || 0) / scale);
    q[i] = v > 127 ? 127 : v < -127 ? -127 : v;
  }
  return { q, scale };
}

export function cosineWithQuantized(query: number[], stored: Pick<StoredVector, 'q' | 'scale'>): number {
  const n = Math.min(query.length, stored.q.length);
  if (!n) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    const a = query[i]!;
    const b = stored.q[i]!;
    dot += a * b;
    na += a * a;
    nb += b * b;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

export function cosineQuantizedPair(a: Pick<StoredVector, 'q'>, b: Pick<StoredVector, 'q'>): number {
  const n = Math.min(a.q.length, b.q.length);
  if (!n) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    const av = a.q[i]!;
    const bv = b.q[i]!;
    dot += av * bv;
    na += av * av;
    nb += bv * bv;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

export function searchLocalVectors(
  queryVec: number[],
  vectors: StoredVector[],
  links: Link[],
  filters: SearchFilters,
  matchCount: number,
  minSimilarity: number,
): SearchHit[] {
  const byId = new Map(links.filter((l) => l.deletedAt == null).map((l) => [l.id, l]));
  const afterMs = filters.after ? Date.parse(filters.after) : NaN;
  const beforeMs = filters.before ? Date.parse(filters.before) : NaN;
  const scored: SearchHit[] = [];

  for (const v of vectors) {
    const l = byId.get(v.id);
    if (!l) continue;
    if (filters.platform && l.platform !== filters.platform) continue;
    if (!Number.isNaN(afterMs) && l.createdAt < afterMs) continue;
    if (!Number.isNaN(beforeMs) && l.createdAt >= beforeMs) continue;
    const similarity = cosineWithQuantized(queryVec, v);
    if (similarity >= minSimilarity) scored.push({ id: v.id, similarity });
  }
  return scored.sort((a, b) => b.similarity - a.similarity).slice(0, matchCount);
}

export function relatedLocalVectors(
  sourceId: string,
  vectors: StoredVector[],
  links: Link[],
  matchCount: number,
): SearchHit[] {
  const src = vectors.find((v) => v.id === sourceId);
  if (!src) return [];
  const liveIds = new Set(links.filter((l) => l.deletedAt == null && l.id !== sourceId).map((l) => l.id));
  const scored: SearchHit[] = [];
  for (const v of vectors) {
    if (!liveIds.has(v.id)) continue;
    scored.push({ id: v.id, similarity: cosineQuantizedPair(src, v) });
  }
  return scored.sort((a, b) => b.similarity - a.similarity).slice(0, matchCount);
}

export function revisitLocalPicks(
  vectors: StoredVector[],
  links: Link[],
  now: number,
  minAgeDays: number,
  recentCount = 10,
  matchCount = 10,
): SearchHit[] {
  const vecById = new Map(vectors.map((v) => [v.id, v]));
  const live = links.filter((l) => l.deletedAt == null && vecById.has(l.id));
  const recent = [...live].sort((a, b) => b.createdAt - a.createdAt).slice(0, recentCount);
  if (!recent.length) return [];

  const dims = vecById.get(recent[0]!.id)!.q.length;
  const centre = new Array<number>(dims).fill(0);
  for (const l of recent) {
    const v = vecById.get(l.id)!;
    for (let i = 0; i < dims; i++) centre[i] += v.q[i]! * v.scale;
  }
  for (let i = 0; i < dims; i++) centre[i] /= recent.length;

  const scored: SearchHit[] = [];
  for (const l of live) {
    if (!isRevisitCandidate(l, now, minAgeDays)) continue;
    const v = vecById.get(l.id)!;
    scored.push({ id: l.id, similarity: cosineWithQuantized(centre, v) });
  }
  return scored.sort((a, b) => b.similarity - a.similarity).slice(0, matchCount);
}
