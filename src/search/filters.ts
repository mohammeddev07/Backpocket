import { pathLabel } from '../data/tree';
import type { Folder, Link } from '../data/types';
import { inferTitleFromUrl } from '../data/urlMeta';
import { parseQuery } from './queryParse';

// Which links the list shows: view (All saves / a folder / Revisit), keyword
// search and the Filters sheet. Pure, so it's unit-tested.

export type ViewMode = 'all' | 'folder' | 'revisit' | 'favorites' | 'queue';
export type SortMode = 'newest' | 'oldest' | 'platform' | 'title';
export type StatusFilter = 'any' | 'unread' | 'done';

export interface ListFilters {
  /** In a folder view: just this folder, or search everything. */
  scope: 'folder' | 'all';
  sort: SortMode;
  platform: string | null;
  tags: string[];
  status: StatusFilter;
  dateStart: string;
  dateEnd: string;
}

export const DEFAULT_FILTERS: ListFilters = {
  scope: 'folder', sort: 'newest', platform: null, tags: [], status: 'any', dateStart: '', dateEnd: '',
};

export interface ListQuery {
  mode: ViewMode;
  folderId: string;
  query: string;
  filters: ListFilters;
  /** Non-zero: Revisit order is shuffled with this seed. */
  shuffleSeed: number;
  now: number;
  revisitMinAgeDays: number;
}

export function activeFilterCount(f: ListFilters): number {
  return (f.scope !== 'folder' ? 1 : 0) + (f.sort !== 'newest' ? 1 : 0) + (f.platform ? 1 : 0) +
    f.tags.length + (f.status !== 'any' ? 1 : 0) + (f.dateStart || f.dateEnd ? 1 : 0);
}

/** Revisit / reminders: unopened links at least this many days old. */
export const REVISIT_MIN_AGE_DAYS = 7;

export function isRevisitCandidate(l: Link, now: number, minAgeDays: number): boolean {
  return l.openedAt == null && l.status !== 'done' && now - l.createdAt >= minAgeDays * 86_400_000;
}

interface SearchText { all: string; title: string; tags: string; note: string }
/**
 * Lowercased text per save. Parsing every URL again on every keystroke was most of the cost of a search.
 * Never stale: a changed save is a new object (see `Store.write`).
 */
const searchTexts = new WeakMap<Link, SearchText>();
function searchText(l: Link): SearchText {
  let text = searchTexts.get(l);
  if (!text) {
    const inferred = inferTitleFromUrl(l.url);
    text = {
      all: [l.title, inferred, l.note, l.sharedText, l.url, l.platform, ...l.tags].filter(Boolean).join('\n').toLowerCase(),
      title: (l.title || inferred || '').toLowerCase(),
      tags: l.tags.join(' ').toLowerCase(),
      note: (l.note || '').toLowerCase(),
    };
    searchTexts.set(l, text);
  }
  return text;
}

const termsOf = (query: string) => query.toLowerCase().split(/\s+/).map((t) => t.replace(/^#/, '')).filter(Boolean);

/** Every whitespace-separated term must appear in one of the searchable fields. */
export function keywordMatch(l: Link, folderPath: string, query: string | string[]): boolean {
  const terms = typeof query === 'string' ? termsOf(query) : query;
  if (!terms.length) return true;
  const { all } = searchText(l);
  const folder = folderPath.toLowerCase();
  return terms.every((t) => all.includes(t) || folder.includes(t));
}

/** Relevance score for keyword matches (title & tags outrank URL/caption hits). */
function keywordScore(l: Link, folderPath: string, terms: string[]): number {
  const { title, tags, note } = searchText(l);
  const folder = folderPath.toLowerCase();
  let score = 0;
  for (const t of terms) {
    if (title.includes(t)) score += 4;
    if (tags.includes(t)) score += 3;
    if (folder.includes(t)) score += 2;
    if (note.includes(t)) score += 1.5;
  }
  return score;
}

/** Short human-readable labels for natural-language filters extracted locally. */
export function describeParsedQuery(query: string, now = Date.now()): string[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const { filters } = parseQuery(trimmed, new Date(now));
  const out: string[] = [];
  if (filters.platform) out.push(filters.platform);
  if (filters.after || filters.before) out.push('date match');
  return out;
}

// Small seeded PRNG (mulberry32) so a shuffle stays put across re-renders.
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function shuffle<T>(arr: T[], seed: number): T[] {
  const out = arr.slice();
  const r = rng(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Links in the current view before search/filters (for counts and empty states). */
export function viewLinks(links: Link[], q: Pick<ListQuery, 'mode' | 'folderId' | 'filters' | 'now' | 'revisitMinAgeDays'>): Link[] {
  if (q.mode === 'revisit') return links.filter((l) => isRevisitCandidate(l, q.now, q.revisitMinAgeDays));
  if (q.mode === 'favorites') return links.filter((l) => l.favorite);
  if (q.mode === 'folder' && q.filters.scope === 'folder') return links.filter((l) => l.folderId === q.folderId);
  return links;
}

export function selectLinks(links: Link[], folders: Folder[], q: ListQuery): Link[] {
  let out = viewLinks(links, q);
  const f = q.filters;
  let activeTextQuery = '';
  const paths = new Map<string, string>();
  const pathFor = (id: string) => {
    if (!paths.has(id)) paths.set(id, pathLabel(folders, id));
    return paths.get(id)!;
  };
  if (q.query.trim()) {
    const parsed = parseQuery(q.query, new Date(q.now));
    const queryTerms = termsOf(q.query);
    const hasParsedFilter = !!(parsed.filters.platform || parsed.filters.after || parsed.filters.before);
    if (hasParsedFilter) {
      let nl = out;
      if (parsed.filters.platform && !f.platform) nl = nl.filter((l) => l.platform === parsed.filters.platform);
      if (parsed.filters.after && !f.dateStart) {
        const afterMs = Date.parse(parsed.filters.after);
        if (!Number.isNaN(afterMs)) nl = nl.filter((l) => l.createdAt >= afterMs);
      }
      if (parsed.filters.before && !f.dateEnd) {
        const beforeMs = Date.parse(parsed.filters.before);
        if (!Number.isNaN(beforeMs)) nl = nl.filter((l) => l.createdAt < beforeMs);
      }
      const parsedTerms = termsOf(parsed.text);
      if (parsedTerms.length) nl = nl.filter((l) => keywordMatch(l, pathFor(l.folderId), parsedTerms));
      // If NL parsing narrowed to nothing (e.g. searching literal "shorts" in a title), fall back to literal match.
      if (nl.length > 0) {
        out = nl;
        activeTextQuery = parsed.text;
      } else {
        out = out.filter((l) => keywordMatch(l, pathFor(l.folderId), queryTerms));
        activeTextQuery = q.query.trim();
      }
    } else {
      out = out.filter((l) => keywordMatch(l, pathFor(l.folderId), queryTerms));
      activeTextQuery = q.query.trim();
    }
  }
  if (f.platform) out = out.filter((l) => l.platform === f.platform);
  if (f.tags.length) out = out.filter((l) => f.tags.every((t) => l.tags.includes(t)));
  if (f.status !== 'any') out = out.filter((l) => l.status === f.status);
  if (f.dateStart) {
    const startTs = new Date(f.dateStart + 'T00:00:00').getTime();
    out = out.filter((l) => l.createdAt >= startTs);
  }
  if (f.dateEnd) {
    const endTs = new Date(f.dateEnd + 'T23:59:59.999').getTime();
    out = out.filter((l) => l.createdAt <= endTs);
  }

  if (q.mode === 'revisit' && q.shuffleSeed) return shuffle(out.sort((a, b) => a.createdAt - b.createdAt), q.shuffleSeed);
  const sort = q.mode === 'revisit' && f.sort === 'newest' ? 'oldest' : f.sort;
  if (activeTextQuery && f.sort === 'newest') {
    const terms = termsOf(activeTextQuery);
    const scores = new Map(out.map((l) => [l.id, keywordScore(l, pathFor(l.folderId), terms)]));
    out.sort((a, b) => (scores.get(b.id)! - scores.get(a.id)!) || b.createdAt - a.createdAt);
  } else if (sort === 'oldest') out.sort((a, b) => a.createdAt - b.createdAt);
  else if (sort === 'platform') out.sort((a, b) => a.platform.localeCompare(b.platform) || b.createdAt - a.createdAt);
  else if (sort === 'title') out.sort((a, b) => (a.title || a.url).localeCompare(b.title || b.url));
  else out.sort((a, b) => b.createdAt - a.createdAt);
  return out;
}

export function allTags(links: Link[]): string[] {
  const counts = new Map<string, number>();
  for (const l of links) for (const t of l.tags) counts.set(t, (counts.get(t) || 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t]) => t);
}
