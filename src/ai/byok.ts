import { AI_CONFIG, type AiAction } from '@shared/config.ts';
import { embedTexts, GeminiError, generateJson, toVectorLiteral } from '@shared/gemini.ts';
import {
  CLASSIFY_SYSTEM, classifyPrompt, embedQueryText, NUDGE_SYSTEM, nudgePrompt, PLAN_SYSTEM, planPrompt, RECAP_SYSTEM, recapPrompt, textHash,
} from '@shared/prompts.ts';
import {
  CLASSIFY_SCHEMA, NUDGE_SCHEMA, PLAN_SCHEMA, RECAP_SCHEMA, validateClassify, validateFilters, validateNudge, validatePlan, validateRecap,
  type SearchHit,
} from '@shared/schemas.ts';
import { take, type Bucket } from '@shared/tokenBucket.ts';
import { currentUser } from '../cloud/auth';
import { getSupabase } from '../cloud/supabase';
import { store } from '../data/store';
import type { ActionIO } from './client';
import { quantizeVector, searchLocalVectors } from './localVectors';

// Bring your own key: the user's free Gemini key lives only in this browser
// (localStorage) and calls go straight from the browser to Google - never
// through our server, never on the project's quota. A local token bucket with
// the same limits as the server keeps a runaway loop from burning their quota.

/** Where the key is stored. */
export const BYOK_KEY = 'backpocket_gemini_key';
const BUCKET = 'backpocket_byok_bucket';
const DAILY = 'backpocket_byok_daily';
/** The account's cached AI choices; the account id follows. */
export const AI_CHOICES_PREFIX = 'backpocket_ai_choices:';
/** Set once an account has been asked to agree to AI; the account id follows. */
export const AI_ASKED_PREFIX = 'backpocket_ai_asked:';
const PER_ACCOUNT = [AI_CHOICES_PREFIX, AI_ASKED_PREFIX, 'backpocket_ai_access:' /* older versions */];
const BASE = 'https://generativelanguage.googleapis.com/v1beta';

export type KeyCheckCode =
  | 'ok' | 'format' | 'offline' | 'invalid_key' | 'referrer_blocked'
  | 'forbidden' | 'model_unavailable' | 'rate_limited' | 'timeout' | 'network';

export interface KeyCheckResult {
  ok: boolean;
  code: KeyCheckCode;
  message: string;
  latencyMs?: number;
  model?: string;
  embedOk?: boolean;
  checkedAt: number;
}

let lastCheck: KeyCheckResult | null = null;
export function getByokHealth(): KeyCheckResult | null { return lastCheck; }
export function setByokHealth(next: KeyCheckResult | null): void { lastCheck = next; }

export function getByokKey(): string | null {
  try { return localStorage.getItem(BYOK_KEY); } catch { return null; }
}
export function hasByokKey(): boolean { return !!getByokKey(); }
export function setByokKey(key: string | null): void {
  try {
    if (key) localStorage.setItem(BYOK_KEY, key.trim());
    else localStorage.removeItem(BYOK_KEY);
  } catch { /* ignore */ }
  if (!key) lastCheck = null;
}

/** Removes the Gemini key, local rate-limit counters, and cached AI choices from this browser. */
export function clearByokStorage(): void {
  lastCheck = null;
  queryCache.clear();
  try {
    localStorage.removeItem(BYOK_KEY);
    localStorage.removeItem(BUCKET);
    localStorage.removeItem(DAILY);
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && PER_ACCOUNT.some((p) => k.startsWith(p))) localStorage.removeItem(k);
    }
  } catch { /* ignore */ }
}

/** Lightweight format check before hitting Google. */
export function looksLikeGeminiKey(raw: string): boolean {
  return /^[A-Za-z0-9_-]{20,}$/.test(raw.trim());
}

/**
 * Tests the Gemini API key with free model-metadata calls (0 generation tokens).
 * Returns structured diagnostics so Settings and onboarding can explain exact causes.
 */
export async function testByokKey(rawKey: string, fetchImpl: typeof fetch = fetch): Promise<KeyCheckResult> {
  const key = rawKey.trim();
  const checkedAt = Date.now();
  if (!looksLikeGeminiKey(key)) {
    return { ok: false, code: 'format', message: 'Paste the full API key from Google AI Studio (usually starts with AIza).', checkedAt };
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return { ok: false, code: 'offline', message: 'You\'re offline. Connect to test this key.', checkedAt };
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 7000);
  const started = Date.now();
  try {
    const res = await fetchImpl(`${BASE}/models/${AI_CONFIG.model}`, {
      headers: { 'x-goog-api-key': key },
      signal: ctrl.signal,
    });
    const latencyMs = Math.max(1, Date.now() - started);
    if (res.ok) {
      let embedOk = true;
      try {
        const emb = await fetchImpl(`${BASE}/models/${AI_CONFIG.embeddingModel}`, {
          headers: { 'x-goog-api-key': key },
          signal: ctrl.signal,
        });
        embedOk = emb.ok;
      } catch {
        embedOk = false;
      }
      return {
        ok: true,
        code: 'ok',
        message: `Connected in ${latencyMs} ms (${AI_CONFIG.model}).`,
        latencyMs,
        model: AI_CONFIG.model,
        embedOk,
        checkedAt,
      };
    }

    const body = await res.json().catch(() => ({})) as { error?: { message?: string; status?: string; details?: Array<{ reason?: string }> } };
    const errText = [body.error?.status, body.error?.message, ...(body.error?.details || []).map((d) => d.reason)].filter(Boolean).join(' ');

    if (res.status === 429) {
      return { ok: false, code: 'rate_limited', message: 'Key is valid, but its Gemini quota is temporarily full. Try again shortly.', latencyMs, checkedAt };
    }
    if (res.status === 404) {
      return { ok: false, code: 'model_unavailable', message: `Key works, but model ${AI_CONFIG.model} wasn't found for this key.`, latencyMs, checkedAt };
    }
    if (/REFERER|REFERRER/i.test(errText)) {
      return {
        ok: false,
        code: 'referrer_blocked',
        message: 'This key blocks this website. Allow this domain (or remove website restrictions) in Google Cloud.',
        latencyMs,
        checkedAt,
      };
    }
    if (res.status === 400 || res.status === 401 || /API_KEY_INVALID|INVALID_ARGUMENT/i.test(errText)) {
      return { ok: false, code: 'invalid_key', message: 'Google rejected this key. Copy it again from Google AI Studio.', latencyMs, checkedAt };
    }
    if (res.status === 403) {
      return { ok: false, code: 'forbidden', message: 'This key does not have access to the Gemini API. Create a new key in AI Studio.', latencyMs, checkedAt };
    }
    return { ok: false, code: 'network', message: body.error?.message || `Google returned HTTP ${res.status}.`, latencyMs, checkedAt };
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') {
      return { ok: false, code: 'timeout', message: 'Google took too long to respond. Try again.', checkedAt };
    }
    return { ok: false, code: 'network', message: 'Could not reach Google Gemini. Check your connection or ad blocker.', checkedAt };
  } finally {
    clearTimeout(timer);
  }
}

/** Checks the key with a free metadata call (no generation quota used). */
export async function validateByokKey(key: string): Promise<boolean> {
  return (await testByokKey(key)).ok;
}

function pacificDay(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
}

/** Today's local BYOK call counter (resets at midnight Pacific, matching Gemini free tier). */
export function getByokUsage(): { used: number; limit: number; day: string } {
  const day = pacificDay();
  try {
    const d = JSON.parse(localStorage.getItem(DAILY) || 'null') as { day?: string; count?: number } | null;
    if (d && d.day === day && typeof d.count === 'number') {
      return { used: d.count, limit: AI_CONFIG.limits.dailyPerUser, day };
    }
  } catch { /* ignore */ }
  return { used: 0, limit: AI_CONFIG.limits.dailyPerUser, day };
}

/** Local mirror of the server's admission check. */
function admitLocally(cost: number): void {
  let bucket: Bucket | null = null;
  try { bucket = JSON.parse(localStorage.getItem(BUCKET) || 'null'); } catch { bucket = null; }
  const r = take(bucket, cost, AI_CONFIG.limits.user, Date.now());
  let daily = { day: pacificDay(), count: 0 };
  try {
    const d = JSON.parse(localStorage.getItem(DAILY) || 'null');
    if (d && d.day === daily.day) daily = d;
  } catch { /* fresh */ }
  if (!r.allowed) {
    localStorage.setItem(BUCKET, JSON.stringify(r.bucket));
    throw new GeminiError('rate_limited', 'Slow down.', 429, r.retryAfterSeconds);
  }
  if (daily.count >= AI_CONFIG.limits.dailyPerUser) throw new GeminiError('rate_limited', 'Daily limit reached.', 429, 6 * 3600);
  localStorage.setItem(BUCKET, JSON.stringify(r.bucket));
  localStorage.setItem(DAILY, JSON.stringify({ day: daily.day, count: daily.count + 1 }));
}

// Query embeddings are reused for repeated searches (same key, same text).
const queryCache = new Map<string, number[]>();

export async function byokCall<A extends Exclude<AiAction, 'status'>>(action: A, payload: ActionIO[A]['in']): Promise<ActionIO[A]['out']> {
  const sender = currentUser()?.id;
  const [{ AiError }, { aiReady, ownKeyReady }] = await Promise.all([import('./client'), import('./access')]);
  // Asked here too, right before sending: the account may have changed since the
  // call was made. Sorting and the recap are part of the agreement.
  const allowed = ownKeyReady() && (action === 'plan' || action === 'nudge' || aiReady());
  if (!allowed || currentUser()?.id !== sender) throw new AiError('unavailable', 'AI isn\'t available right now.');
  const apiKey = getByokKey();
  if (!apiKey) throw new AiError('unavailable', 'Add your Gemini key in Settings.');
  if (!navigator.onLine) throw new AiError('offline', 'You\'re offline.');
  try {
    if (action === 'classify') {
      const { input } = payload as ActionIO['classify']['in'];
      admitLocally(AI_CONFIG.costs.classify);
      const raw = await generateJson({ apiKey, system: CLASSIFY_SYSTEM, prompt: classifyPrompt(input), schema: CLASSIFY_SCHEMA, timeoutMs: AI_CONFIG.timeoutsMs.classify, maxOutputTokens: 512 });
      return { result: validateClassify(raw, new Set(input.folders.map((f) => f.id))), model: AI_CONFIG.model } as ActionIO[A]['out'];
    }
    if (action === 'plan') {
      const { input } = payload as ActionIO['plan']['in'];
      admitLocally(AI_CONFIG.costs.plan);
      const raw = await generateJson({ apiKey, system: PLAN_SYSTEM, prompt: planPrompt(input), schema: PLAN_SCHEMA, timeoutMs: AI_CONFIG.timeoutsMs.plan, maxOutputTokens: 4096 });
      return { plan: validatePlan(raw, new Set(input.links.map((l) => l.id))), model: AI_CONFIG.model } as ActionIO[A]['out'];
    }

    if (action === 'nudge') {
      const { input } = payload as ActionIO['nudge']['in'];
      admitLocally(AI_CONFIG.costs.nudge);
      const raw = await generateJson({ apiKey, system: NUDGE_SYSTEM, prompt: nudgePrompt(input), schema: NUDGE_SCHEMA, timeoutMs: AI_CONFIG.timeoutsMs.nudge, maxOutputTokens: 256 });
      return { nudge: validateNudge(raw), model: AI_CONFIG.model } as ActionIO[A]['out'];
    }
    if (action === 'recap') {
      const { input } = payload as ActionIO['recap']['in'];
      admitLocally(AI_CONFIG.costs.recap);
      const raw = await generateJson({ apiKey, system: RECAP_SYSTEM, prompt: recapPrompt(input), schema: RECAP_SCHEMA, timeoutMs: AI_CONFIG.timeoutsMs.recap, maxOutputTokens: 512 });
      const unopened = new Set(input.links.filter((l) => !l.opened).map((l) => l.id));
      return { recap: validateRecap(raw, unopened), model: AI_CONFIG.model } as ActionIO[A]['out'];
    }

    // Embeddings and semantic search: always persist quantized vectors locally
    // in IndexedDB (unlocking guest + offline semantic search), and also sync
    // them to Supabase pgvector when signed in.
    const user = currentUser();

    if (action === 'embed') {
      const { items } = payload as ActionIO['embed']['in'];
      if (!items.length) return { updated: 0 } as ActionIO[A]['out'];
      admitLocally(AI_CONFIG.costs.embed);
      const vectors = await embedTexts({ apiKey, texts: items.map((i) => i.text), timeoutMs: AI_CONFIG.timeoutsMs.embed });
      const now = Date.now();
      await store.db.vectorsPut(items.map((it, i) => ({
        id: it.id,
        hash: textHash(it.text),
        ...quantizeVector(vectors[i]!),
        updatedAt: now,
      }))).catch(() => {});
      if (user) {
        const sb = await getSupabase();
        const { data, error } = await sb.rpc('set_link_embeddings', {
          items: items.map((it, i) => ({ id: it.id, embedding: toVectorLiteral(vectors[i]), hash: textHash(it.text) })),
        });
        if (error) throw new AiError('failed', 'Could not store embeddings.');
        return { updated: (data as number) ?? items.length } as ActionIO[A]['out'];
      }
      return { updated: items.length } as ActionIO[A]['out'];
    }

    const { q, filters } = payload as ActionIO['search']['in'];
    const text = embedQueryText(q);
    let vector = queryCache.get(text);
    if (!vector) {
      admitLocally(AI_CONFIG.costs.search);
      [vector] = await embedTexts({ apiKey, texts: [text], timeoutMs: AI_CONFIG.timeoutsMs.search });
      queryCache.set(text, vector);
      if (queryCache.size > 50) queryCache.delete(queryCache.keys().next().value!);
    }
    const cleanFilters = validateFilters(filters);
    if (user) {
      const sb = await getSupabase();
      const { data, error } = await sb.rpc('match_links', {
        query_embedding: toVectorLiteral(vector), match_user: user.id,
        filters: cleanFilters, match_count: AI_CONFIG.searchResults,
      });
      if (!error) {
        const hits = ((data || []) as SearchHit[]).filter((h) => h.similarity >= AI_CONFIG.minSimilarity);
        return { hits } as ActionIO[A]['out'];
      }
    }
    const localVecs = await store.db.vectorsAll();
    const hits = searchLocalVectors(vector, localVecs, store.liveLinks(), cleanFilters, AI_CONFIG.searchResults, AI_CONFIG.minSimilarity);
    return { hits } as ActionIO[A]['out'];
  } catch (e) {
    if (e instanceof GeminiError) {
      const code = e.code === 'rate_limited' ? 'rate_limited' : e.code === 'bad_key' ? 'bad_key' : e.code === 'timeout' ? 'timeout' : 'failed';
      throw new AiError(code, e.message, e.retryAfter);
    }
    throw e;
  }
}
