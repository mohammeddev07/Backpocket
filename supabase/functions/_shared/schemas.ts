// Request/response shapes for the AI features, the JSON Schemas sent to
// Gemini as structured output, and validators that clamp what comes back.
// Shared by the Edge Function and the browser (bring-your-own-key) client.

import { AI_CONFIG } from './config.ts';

// ---- Sort on save ----
export interface FolderContext { id: string; path: string; examples: string[] }
export interface ClassifyInput {
  url: string;
  platform: string;
  title?: string | null;
  caption?: string | null;
  note?: string | null;
  oembedTitle?: string | null;
  folders: FolderContext[];
}
export interface ClassifyOutput {
  folder_id: string | null;
  /** Alone when no folder fits, or beside `folder_id` as another choice. */
  new_folder_path: string | null;
  title: string;
  tags: string[];
  confidence: number;
  reason: string;
}

export const CLASSIFY_SCHEMA = {
  type: 'object',
  properties: {
    topic: { type: 'string', description: 'what the link is about, in 2 to 6 words' },
    folder_id: { type: ['string', 'null'], description: 'id of the closest existing folder, or null' },
    fits: { type: 'boolean', description: 'whether the topic really belongs in that folder' },
    new_folder_path: { type: ['string', 'null'], description: 'path for a new folder like "Recipes › Breakfast", or null' },
    title: { type: 'string', description: 'short descriptive title, max 80 characters' },
    tags: { type: 'array', items: { type: 'string' }, maxItems: 4 },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    reason: { type: 'string', description: 'why, in under 12 words' },
  },
  required: ['topic', 'folder_id', 'fits', 'new_folder_path', 'title', 'tags', 'confidence', 'reason'],
  additionalProperties: false,
  propertyOrdering: ['topic', 'folder_id', 'fits', 'new_folder_path', 'confidence', 'title', 'tags', 'reason'],
};

/** At most `max` long, without half an emoji: that can't be encoded, so the AI and the database refuse it. */
export const cut = (s: string, max: number) => s.slice(0, max).replace(/\p{Cs}/gu, '');
const str = (v: unknown, max: number) => (typeof v === 'string' ? cut(v.trim(), max) : '');
const clamp01 = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);
export const cleanTag = (t: string) => cut(t.trim().replace(/^#+/, '').toLowerCase().replace(/\s+/g, '-').replace(/[^\p{L}\p{N}-]/gu, ''), 30);

/** Names that say where a link is from, or nothing at all. */
export const EMPTY_NAME = /^(instagram|tiktok|youtube|facebook|twitter|x|reddit|pinterest|linkedin|threads|inbox|other|others|misc|miscellaneous|general|unknown|uncategori[sz]ed|null|none|new( folder)?|(saved )?(links?|videos?|reels?|shorts|posts?|saves))$/i;

/** Keeps only an existing folder id, unless the model says it doesn't fit and names a new one; trims everything else to sane sizes. */
export function validateClassify(raw: unknown, folderIds: ReadonlySet<string>): ClassifyOutput {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const closest = typeof o.folder_id === 'string' && folderIds.has(o.folder_id) ? o.folder_id : null;
  const parts = typeof o.new_folder_path === 'string'
    ? o.new_folder_path.split(/\s*[›>/]\s*/).map((p) => cut(p.trim(), 60)).filter(Boolean).slice(0, 3)
    : [];
  const path = parts.length && !EMPTY_NAME.test(parts.at(-1)!) ? parts.join(' › ') : null;
  const misfit = path && /^(false|no)$/i.test(String(o.fits));
  return {
    folder_id: misfit ? null : closest,
    new_folder_path: path,
    title: str(o.title, 120),
    tags: Array.isArray(o.tags) ? [...new Set(o.tags.filter((t): t is string => typeof t === 'string').map(cleanTag).filter(Boolean))].slice(0, 4) : [],
    confidence: clamp01(o.confidence),
    reason: str(o.reason, 140),
  };
}

// ---- Folder -> plan ----
export interface PlanLinkInput { id: string; title?: string | null; note?: string | null; caption?: string | null; url: string; platform: string }
export interface PlanInput { folder: string; links: PlanLinkInput[] }
export interface PlanOutput { title: string; summary: string; items: Array<{ text: string; link_ids: string[] }> }

export const PLAN_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'plan title, max 60 characters' },
    summary: { type: 'string', description: 'one or two sentences' },
    items: {
      type: 'array',
      minItems: 5,
      maxItems: 15,
      items: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'one concrete, actionable step' },
          link_ids: { type: 'array', items: { type: 'string' }, description: 'ids of the saved links this step comes from' },
        },
        required: ['text', 'link_ids'],
        additionalProperties: false,
      },
    },
  },
  required: ['title', 'summary', 'items'],
  additionalProperties: false,
  propertyOrdering: ['title', 'summary', 'items'],
};

export function validatePlan(raw: unknown, linkIds: ReadonlySet<string>): PlanOutput {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const items = Array.isArray(o.items) ? o.items : [];
  return {
    title: str(o.title, 80) || 'Plan',
    summary: str(o.summary, 600),
    items: items.slice(0, 15).map((it) => {
      const r = (it && typeof it === 'object' ? it : {}) as Record<string, unknown>;
      const ids = Array.isArray(r.link_ids) ? r.link_ids.filter((x): x is string => typeof x === 'string' && linkIds.has(x)) : [];
      return { text: str(r.text, 300), link_ids: [...new Set(ids)] };
    }).filter((it) => it.text),
  };
}

// ---- Embeddings / search ----
export interface EmbedItem { id: string; text: string }
export interface SearchFilters { platform?: string; after?: string; before?: string }
export interface SearchHit { id: string; similarity: number }

export function validateEmbedItems(raw: unknown): EmbedItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, AI_CONFIG.embedBatchMax)
    .filter((x): x is EmbedItem => !!x && typeof x.id === 'string' && typeof x.text === 'string')
    .map((x) => ({ id: x.id, text: cut(x.text, AI_CONFIG.maxEmbedChars) }));
}

export function validateFilters(raw: unknown): SearchFilters {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const out: SearchFilters = {};
  if (typeof o.platform === 'string' && /^[A-Za-z]{1,20}$/.test(o.platform)) out.platform = o.platform;
  for (const k of ['after', 'before'] as const) {
    if (typeof o[k] === 'string' && !Number.isNaN(Date.parse(o[k] as string))) out[k] = new Date(o[k] as string).toISOString();
  }
  return out;
}

// ---- Reminder nudge (one playful notification about one forgotten save) ----
export interface NudgeInput { title: string; platform: string; days: number; folder?: string | null; domain?: string | null }
export interface NudgeOutput { title: string; body: string }

export const NUDGE_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'notification title, max 40 characters' },
    body: { type: 'string', description: 'notification body, max 120 characters' },
  },
  required: ['title', 'body'],
  additionalProperties: false,
  propertyOrdering: ['title', 'body'],
};

/** Em/en dashes become commas or hyphens (house style), and lengths are capped. */
const tidy = (v: unknown, max: number) => cut(str(v, max * 2)
  .replace(/\s*[\u2014]\s*/g, ', ').replace(/\u2013/g, '-').replace(/\s+/g, ' ').trim(), max);

/** Returns null when the model's text is unusable, so callers fall back to a template. */
export function validateNudge(raw: unknown): NudgeOutput | null {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const title = tidy(o.title, 48);
  const body = tidy(o.body, 140);
  return title && body ? { title, body } : null;
}

// ---- Weekly recap ----
export interface RecapLinkInput { id: string; title: string; platform: string; folder: string; opened: boolean }
export interface RecapInput { count: number; links: RecapLinkInput[] }
export interface RecapOutput { headline: string; summary: string; pick_ids: string[] }

export const RECAP_SCHEMA = {
  type: 'object',
  properties: {
    headline: { type: 'string', description: 'short headline, max 60 characters' },
    summary: { type: 'string', description: 'two or three sentences, max 240 characters' },
    pick_ids: { type: 'array', items: { type: 'string' }, maxItems: 3, description: 'ids of up to 3 unopened links worth opening first' },
  },
  required: ['headline', 'summary', 'pick_ids'],
  additionalProperties: false,
  propertyOrdering: ['headline', 'summary', 'pick_ids'],
};

/** Keeps only picks that were in the input and still unopened. Null when unusable. */
export function validateRecap(raw: unknown, unopenedIds: ReadonlySet<string>): RecapOutput | null {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const headline = tidy(o.headline, 70);
  const summary = tidy(o.summary, 300);
  if (!headline || !summary) return null;
  const ids = Array.isArray(o.pick_ids) ? o.pick_ids.filter((x): x is string => typeof x === 'string' && unopenedIds.has(x)) : [];
  return { headline, summary, pick_ids: [...new Set(ids)].slice(0, 3) };
}
