import { uid } from './ids';
import { store } from './store';
import type { Folder, Link } from './types';
import { inferTitleFromUrl } from './urlMeta';

// Deterministic local auto-filing: explicit user rules + zero-LLM domain/keyword
// affinity scoring. Runs in <1 ms offline before any Gemini call is spent.

export const AUTO_RULES_KEY = 'autoRules';

export interface AutoRule {
  id: string;
  match: 'domain' | 'tag';
  value: string;
  folderId: string;
  createdAt: number;
}

export interface LocalFolderMatch {
  folderId: string;
  confidence: number;
  reason: string;
  source: 'rule' | 'local';
}

export interface CandidateLink {
  url: string;
  title?: string | null;
  note?: string | null;
  caption?: string | null;
  tags?: string[];
}

// Multi-topic social platforms shouldn't auto-file purely by domain.
const GENERIC_HOSTS = new Set([
  'youtube.com', 'm.youtube.com', 'youtu.be',
  'instagram.com', 'tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com',
  'x.com', 'twitter.com', 't.co',
  'facebook.com', 'm.facebook.com', 'fb.watch',
  'reddit.com', 'old.reddit.com',
]);

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'your', 'how', 'what', 'why',
  'when', 'into', 'about', 'best', 'guide', 'link', 'video', 'watch', 'read', 'com', 'www', 'https', 'http',
]);

export function hostOfUrl(raw: string): string {
  try {
    return new URL(raw).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return '';
  }
}

export function isGenericHost(host: string): boolean {
  if (!host) return true;
  if (GENERIC_HOSTS.has(host)) return true;
  for (const g of GENERIC_HOSTS) {
    if (host.endsWith('.' + g)) return true;
  }
  return false;
}

function tokenize(text: string): string[] {
  return text.toLowerCase()
    .split(/[^a-z0-9\p{L}]+/u)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
}

/**
 * Pure deterministic folder suggestion:
 *  1. Explicit user rules (domain or tag) -> confidence 1.0
 *  2. Non-generic domain history (>= 2 saves, >= 70% in one folder) -> confidence 0.82
 *  3. Folder name + folder tag overlap -> confidence 0.72
 */
export function suggestFolderLocally(
  candidate: CandidateLink,
  folders: Folder[],
  links: Link[],
  rules: AutoRule[],
): LocalFolderMatch | null {
  const userFolders = folders.filter((f) => !f.isSystem && f.deletedAt == null);
  if (!userFolders.length) return null;
  const folderById = new Map(userFolders.map((f) => [f.id, f]));

  const host = hostOfUrl(candidate.url);
  const tags = (candidate.tags || []).map((t) => t.toLowerCase());

  // 1. Explicit user rules
  for (const r of rules) {
    if (!folderById.has(r.folderId)) continue;
    const val = r.value.toLowerCase();
    if (r.match === 'domain' && host && (host === val || host.endsWith('.' + val))) {
      return { folderId: r.folderId, confidence: 1, reason: `Rule for ${val}`, source: 'rule' };
    }
    if (r.match === 'tag' && tags.includes(val)) {
      return { folderId: r.folderId, confidence: 1, reason: `Rule for #${val}`, source: 'rule' };
    }
  }

  // 2. Domain history affinity (skip generic social platforms)
  if (host && !isGenericHost(host)) {
    const counts = new Map<string, number>();
    let total = 0;
    for (const l of links) {
      if (l.deletedAt != null || !folderById.has(l.folderId)) continue;
      if (hostOfUrl(l.url) === host) {
        counts.set(l.folderId, (counts.get(l.folderId) || 0) + 1);
        total++;
      }
    }
    if (total >= 2) {
      let bestId = '';
      let bestCount = 0;
      for (const [fid, c] of counts) {
        if (c > bestCount) { bestId = fid; bestCount = c; }
      }
      if (bestId && bestCount / total >= 0.7) {
        return { folderId: bestId, confidence: 0.82, reason: `Most saves from ${host} live here`, source: 'local' };
      }
    }
  }

  // 3. Token overlap with folder names & existing folder tags
  const text = [candidate.title, inferTitleFromUrl(candidate.url), candidate.note, candidate.caption, ...tags]
    .filter(Boolean).join(' ');
  const tokens = new Set(tokenize(text));
  if (!tokens.size) return null;

  const folderTags = new Map<string, Set<string>>();
  for (const l of links) {
    if (l.deletedAt != null || !folderById.has(l.folderId)) continue;
    let set = folderTags.get(l.folderId);
    if (!set) { set = new Set(); folderTags.set(l.folderId, set); }
    for (const t of l.tags) set.add(t.toLowerCase());
  }

  let best: { id: string; score: number } | null = null;
  let runnerUp = 0;
  for (const f of userFolders) {
    let score = 0;
    const nameTokens = tokenize(f.name);
    for (const nt of nameTokens) {
      if (tokens.has(nt)) score += 3;
    }
    const fTags = folderTags.get(f.id);
    if (fTags) {
      for (const t of tags) if (fTags.has(t)) score += 2.5;
      for (const tok of tokens) if (fTags.has(tok)) score += 1.5;
    }
    if (score > (best?.score || 0)) {
      runnerUp = best?.score || 0;
      best = { id: f.id, score };
    } else if (score > runnerUp) {
      runnerUp = score;
    }
  }

  if (best && best.score >= 3 && best.score >= runnerUp * 1.5) {
    return { folderId: best.id, confidence: 0.72, reason: 'Matches folder topic and tags', source: 'local' };
  }
  return null;
}

/**
 * Returns the domain when moving a link into `folderId` makes it worth offering
 * a 1-tap "Always file <domain> here?" rule.
 */
export function shouldOfferDomainRule(url: string, folderId: string, links: Link[], rules: AutoRule[]): string | null {
  const host = hostOfUrl(url);
  if (!host || isGenericHost(host)) return null;
  if (rules.some((r) => r.match === 'domain' && r.value.toLowerCase() === host)) return null;
  const count = links.filter((l) => l.deletedAt == null && l.folderId === folderId && hostOfUrl(l.url) === host).length;
  return count >= 2 ? host : null;
}

// ---- IndexedDB persistence cache ----
let cachedRules: AutoRule[] = [];

export async function loadAutoRules(): Promise<AutoRule[]> {
  try {
    const saved = await store.db.getMeta<AutoRule[]>(AUTO_RULES_KEY);
    cachedRules = Array.isArray(saved) ? saved : [];
  } catch {
    cachedRules = [];
  }
  return cachedRules;
}

export function getAutoRules(): AutoRule[] {
  return cachedRules;
}

export async function addAutoRule(match: 'domain' | 'tag', value: string, folderId: string): Promise<AutoRule> {
  const norm = value.trim().toLowerCase();
  const filtered = cachedRules.filter((r) => !(r.match === match && r.value.toLowerCase() === norm));
  const rule: AutoRule = { id: uid(), match, value: norm, folderId, createdAt: Date.now() };
  cachedRules = [...filtered, rule];
  await store.db.setMeta(AUTO_RULES_KEY, cachedRules).catch(() => {});
  return rule;
}

export async function removeAutoRule(id: string): Promise<void> {
  cachedRules = cachedRules.filter((r) => r.id !== id);
  await store.db.setMeta(AUTO_RULES_KEY, cachedRules).catch(() => {});
}
