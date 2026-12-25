import { AI_CONFIG, type AiAction } from '@shared/config.ts';
import type {
  ClassifyInput, ClassifyOutput, EmbedItem, NudgeInput, NudgeOutput, PlanInput, PlanOutput, RecapInput, RecapOutput, SearchFilters, SearchHit,
} from '@shared/schemas.ts';
import { accessToken, currentUser } from '../cloud/auth';
import { functionUrl } from '../cloud/supabase';
import { SUPABASE_ANON_KEY } from '../config';
import { aiReady, byokErrorReason, markByokInvalid, ownKeyAllowed, ownKeyReady, refreshAiAccess } from './access';
import { byokCall } from './byok';

// One entry point for AI calls. Plans and nudges go straight from the browser
// to Gemini with the person's own key; everything else goes to the Edge
// Function, and only once the account has agreed and AI is on.

export type AiErrorCode = 'unavailable' | 'rate_limited' | 'limit' | 'not_agreed' | 'not_allowlisted' | 'shared_disabled' | 'bad_key' | 'timeout' | 'offline' | 'failed';

/** Whose daily limit was reached, and when it resets (the server's ISO time). */
export interface AiLimit { scope: 'you' | 'service'; resetAt: string }

export class AiError extends Error {
  constructor(public code: AiErrorCode, message: string, public retryAfter?: number, public limit?: AiLimit) {
    super(message);
  }
}

export interface ActionIO {
  status: { in: Record<string, never>; out: { ok: true; model: string } };
  classify: { in: { input: ClassifyInput }; out: { result: ClassifyOutput; model: string } };
  plan: { in: { input: PlanInput }; out: { plan: PlanOutput; model: string } };
  search: { in: { q: string; filters: SearchFilters }; out: { hits: SearchHit[] } };
  embed: { in: { items: EmbedItem[] }; out: { updated: number } };
  /** null when the model's text was unusable (callers fall back to a template). */
  nudge: { in: { input: NudgeInput }; out: { nudge: NudgeOutput | null; model: string } };
  recap: { in: { input: RecapInput }; out: { recap: RecapOutput | null; model: string } };
}

/** Calls the Edge Function. Checks access itself, right before sending. */
export async function serverCall<A extends AiAction>(action: A, payload: ActionIO[A]['in']): Promise<ActionIO[A]['out']> {
  if (!navigator.onLine) throw new AiError('offline', 'You\'re offline.');
  const sender = currentUser()?.id;
  const token = await accessToken();
  if (!token) throw new AiError('unavailable', 'Sign in to use AI.');
  if (!aiReady() || currentUser()?.id !== sender) throw new AiError('unavailable', 'AI isn\'t available right now.');
  const ctrl = new AbortController();
  const limit = (AI_CONFIG.timeoutsMs as Record<string, number>)[action] ?? 10_000;
  const timer = setTimeout(() => ctrl.abort(), limit + 3000);
  let res: Response;
  try {
    res = await fetch(functionUrl('ai'), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, apikey: SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...payload }),
      signal: ctrl.signal,
    });
  } catch (e) {
    throw new AiError((e as Error)?.name === 'AbortError' ? 'timeout' : 'failed', 'AI request failed.');
  } finally {
    clearTimeout(timer);
  }
  const body = await res.json().catch(() => ({})) as { code?: string; message?: string; retry_after_seconds?: number; scope?: string; resets_at?: string };
  if (res.ok) return body as ActionIO[A]['out'];
  if (res.status === 429 && body.code === 'limit' && body.resets_at) {
    const scope = body.scope === 'service' ? 'service' : 'you';
    throw new AiError('limit', scope === 'you' ? 'You\'ve reached today\'s AI limit.' : 'Backpocket\'s AI is busy today.', undefined, { scope, resetAt: body.resets_at });
  }
  if (res.status === 429) {
    const retry = Number(res.headers.get('Retry-After')) || body.retry_after_seconds || 30;
    throw new AiError('rate_limited', body.message || 'Slow down - try again in ' + retry + 's.', retry);
  }
  if (res.status === 403 && (body.code === 'not_agreed' || body.code === 'not_allowlisted' || body.code === 'shared_disabled')) {
    throw new AiError(body.code, body.message || 'AI isn\'t available right now.');
  }
  if (res.status === 504 || body.code === 'timeout') throw new AiError('timeout', 'AI took too long.');
  throw new AiError('failed', body.message || 'AI request failed (' + res.status + ').');
}

export async function aiCall<A extends Exclude<AiAction, 'status'>>(action: A, payload: ActionIO[A]['in']): Promise<ActionIO[A]['out']> {
  if (action === 'plan' || action === 'nudge') {
    if (!ownKeyReady()) {
      const reason = ownKeyAllowed() && byokErrorReason();
      throw reason ? new AiError('bad_key', reason) : new AiError('unavailable', 'Add your free Gemini key in Settings.');
    }
    try {
      return await byokCall(action, payload);
    } catch (e) {
      if (e instanceof AiError && e.code === 'bad_key') markByokInvalid(e.message);
      throw e;
    }
  }
  if (!aiReady()) throw new AiError('unavailable', 'Turn on AI in Settings first.');
  try {
    return await serverCall(action, payload);
  } catch (e) {
    // Switched off or never agreed, according to the server: read the choice again.
    if (e instanceof AiError && e.code === 'not_agreed') void refreshAiAccess(currentUser());
    throw e;
  }
}

/** "Slow down - try again in Xs" for rate limits; a short message otherwise. */
export function aiErrorMessage(e: unknown): string {
  if (e instanceof AiError) {
    if (e.code === 'rate_limited') return e.retryAfter && e.retryAfter > 3600
      ? 'Daily AI limit reached - try again tomorrow.'
      : 'Slow down - try again in ' + (e.retryAfter ?? 30) + 's';
    if (e.code === 'bad_key') return 'Your Gemini key was rejected. Check it in Settings.';
    if (e.code === 'offline') return 'You\'re offline.';
    if (e.code === 'timeout') return 'AI took too long - try again.';
    return e.message;
  }
  return 'AI request failed.';
}
