// The AI answers someone waits for, search and the weekly recap, and how every
// failure is told to the app. Limits work as in worker.ts.

import { AI_CONFIG, SHARED_AI } from '../_shared/config.ts';
import { embedQueryText } from '../_shared/prompts.ts';
import { numberedRecapPrompt, NUMBERED_RECAP_SYSTEM, parseRecap } from '../_shared/recap.ts';
import { cut, validateFilters, type FolderContext, type RecapOutput, type SearchHit } from '../_shared/schemas.ts';
import { estimateChars, estimateNeurons, UpstreamError, type Upstream } from './cloudflare.ts';
import { rpc, type Db, type ServerDb } from './db.ts';
import { charge, isRefunded, metered, tryRpc, type Refusal } from './meter.ts';

const WEEK_MS = 7 * 86_400_000;
const RECAP_MAX_TOKENS = 512;

export class Refused extends Error {
  constructor(public reason: Refusal, public retryAt: string | null) {
    super('AI call refused: ' + reason);
  }
}

/** Charges this person for one call and makes it. */
async function paidCall<T extends { neurons: number }>(
  db: Db, user: string, kind: 'model' | 'search', neurons: number, call: () => Promise<T>,
): Promise<T> {
  const { charge: paid, reason, retryAt } = await charge(db, { user, kind, units: 1, neurons, pool: 'live' });
  if (!paid) throw new Refused(reason!, retryAt);
  try {
    return await metered(db, [paid], call);
  } catch (e) {
    if (isRefunded(e)) await tryRpc(db, 'ai_refund', { p_user: user, p_kind: kind, p_day: paid.day });
    throw e;
  }
}

export async function search(deps: { db: Db; ai: Upstream }, user: string, o: { q?: unknown; filters?: unknown }): Promise<SearchHit[]> {
  const q = typeof o.q === 'string' ? cut(o.q.trim(), AI_CONFIG.maxQueryChars) : '';
  if (!q) return [];
  const text = embedQueryText(q);
  const { vectors } = await paidCall(deps.db, user, 'search', estimateNeurons(SHARED_AI.embedModel, estimateChars(text), 0),
    () => deps.ai.embed([text], SHARED_AI.timeoutsMs.embed));
  const hits = await rpc<SearchHit[]>(deps.db, 'search_links', {
    p_user: user, p_query: JSON.stringify(vectors[0]), p_filters: validateFilters(o.filters), p_count: AI_CONFIG.searchResults,
  });
  return hits.filter((h) => h.similarity >= AI_CONFIG.minSimilarity);
}

function domain(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

/** Null when there was nothing to write about, or the model's text was unusable. */
export async function recap(deps: { db: ServerDb; ai: Upstream }, user: string): Promise<RecapOutput | null> {
  const { count, links } = await deps.db.week(user, new Date(Date.now() - WEEK_MS).toISOString(), AI_CONFIG.maxRecapLinks);
  if (!links.length) return null;
  const folders = await rpc<FolderContext[]>(deps.db, 'sort_context', { p_user: user });
  const paths = new Map(folders.map((f) => [f.id, f.path]));
  const input = {
    count,
    links: links.map((l) => ({
      id: l.id, title: l.title?.trim() || domain(l.url), platform: l.platform,
      folder: paths.get(l.folder_id) ?? 'Inbox', opened: l.opened_at !== null || l.status === 'done',
    })),
  };
  const prompt = numberedRecapPrompt(input);
  const neurons = estimateNeurons(SHARED_AI.chatModel, estimateChars(NUMBERED_RECAP_SYSTEM + prompt), RECAP_MAX_TOKENS);
  try {
    const { text } = await paidCall(deps.db, user, 'model', neurons, () => deps.ai.chat({
      system: NUMBERED_RECAP_SYSTEM, prompt, maxTokens: RECAP_MAX_TOKENS, timeoutMs: SHARED_AI.timeoutsMs.chat,
    }));
    return parseRecap(text, input.links);
  } catch (e) {
    if (e instanceof UpstreamError && (e.code === 'bad_output' || e.code === 'bad_input')) return null;
    throw e;
  }
}

export interface Failure { status: number; body: { code: string; message: string } & Record<string, unknown>; retryAfter?: number }

/** Fixed text only: errors from below may quote a link. */
export function failure(e: unknown, now: number): Failure {
  const seconds = (until: string) => Math.max(1, Math.ceil((Date.parse(until) - now) / 1000));
  const limit = (scope: 'you' | 'service', until: string): Failure => ({
    status: 429,
    body: {
      code: 'limit', scope, resets_at: new Date(until).toISOString(),
      message: scope === 'you' ? `You've reached today's AI limit.` : `Backpocket's AI is busy today.`,
    },
    retryAfter: seconds(until),
  });
  const busy: Failure = { status: 503, body: { code: 'busy', message: `AI isn't available right now. Try again in a few minutes.` } };

  if (e instanceof Refused) {
    if (e.reason === 'not_agreed') return NOT_AGREED;
    if (e.reason === 'user_daily') return limit('you', e.retryAt!);
    if (e.reason === 'service_daily') return limit('service', e.retryAt!);
    if (e.reason === 'paused') return { ...busy, retryAfter: seconds(e.retryAt!) };
    const wait = seconds(e.retryAt!);
    return { status: 429, body: { code: 'rate_limited', message: `Slow down and try again in ${wait}s.`, retry_after_seconds: wait }, retryAfter: wait };
  }
  if (e instanceof UpstreamError) {
    if (e.code === 'quota') return limit('service', e.resetAt!);
    if (e.code === 'bad_input') return { status: 400, body: { code: 'bad_input', message: `AI couldn't read that text.` } };
    if (e.code === 'timeout') return { status: 504, body: { code: 'timeout', message: 'AI took too long.' } };
    if (e.code === 'not_configured') return NOT_CONFIGURED;
    return busy;
  }
  return { status: 500, body: { code: 'internal', message: 'Something went wrong.' } };
}

export const NOT_AGREED: Failure = { status: 403, body: { code: 'not_agreed', message: 'Turn on AI in Settings to use this.' } };
export const NOT_CONFIGURED: Failure = { status: 503, body: { code: 'not_configured', message: `AI isn't set up on the server yet.` } };
export const SHARED_OFF: Failure = { status: 403, body: { code: 'shared_disabled', message: `Backpocket's AI is switched off right now.` } };
