import type {
  ClassifyInput, ClassifyOutput, NudgeInput, NudgeOutput, PlanInput, PlanOutput, RecapInput, RecapOutput, SearchFilters, SearchHit,
} from '@shared/schemas.ts';
import { accessToken, currentUser } from '../cloud/auth';
import { functionUrl } from '../cloud/supabase';
import { SUPABASE_ANON_KEY } from '../config';
import { aiReady, byokErrorReason, markByokInvalid, ownKeyAllowed, ownKeyReady, refreshAiAccess } from './access';
import { byokCall } from './byok';

// The two ways to reach an AI. serverCall is Backpocket's own: sorting, search
// and the recap, once the account has agreed and AI is on. ownKeyCall goes
// straight from the browser to Gemini with the person's own key: plans and
// nudges, and sorting and the recap after the server reported a limit.

export type AiErrorCode = 'unavailable' | 'rate_limited' | 'limit' | 'not_agreed' | 'not_allowlisted' | 'shared_disabled' | 'bad_key' | 'timeout' | 'offline' | 'failed';

/** Whose daily limit was reached, and when it resets (the server's ISO time). */
export interface AiLimit { scope: 'you' | 'service'; resetAt: string }

export class AiError extends Error {
  /** A quick network error or 5xx: worth another try. */
  passing = false;
  constructor(public code: AiErrorCode, message: string, public retryAfter?: number, public limit?: AiLimit) {
    super(message);
  }
}

/** `done`: links that got a result. `waiting`: links it looked at that will be sorted later. */
export interface RunResult { done: string[]; waiting: number; limit: AiLimit | null }

/** The Edge Function reads the saves itself, so it never gets their text from here. */
export interface ServerIO {
  sort: { in: { ids?: string[] }; out: RunResult };
  search: { in: { q: string; filters: SearchFilters }; out: { hits: SearchHit[] } };
  recap: { in: Record<string, never>; out: { recap: RecapOutput | null } };
}
export interface OwnKeyIO {
  classify: { in: { input: ClassifyInput }; out: { result: ClassifyOutput; model: string } };
  plan: { in: { input: PlanInput }; out: { plan: PlanOutput; model: string } };
  /** null when the model's text was unusable (callers fall back to a template). */
  nudge: { in: { input: NudgeInput }; out: { nudge: NudgeOutput | null; model: string } };
  recap: { in: { input: RecapInput }; out: { recap: RecapOutput | null; model: string } };
}

/** Longer than the server itself takes, so a slow answer still arrives. */
const TIMEOUT_MS: Record<keyof ServerIO, number> = { sort: 60_000, search: 20_000, recap: 35_000 };
const RETRY_AFTER_MS = [500, 2000];
/** A failure later than this may come after the server took the request, and sending ids again charges the person again. */
const QUICK_MS = 5000;

/** Calls the Edge Function, up to twice more after a quick network error or 5xx, but not when it says AI is busy or failed after taking the request. */
export async function serverCall<A extends keyof ServerIO>(action: A, payload: ServerIO[A]['in']): Promise<ServerIO[A]['out']> {
  const sender = currentUser()?.id;
  for (let tries = 0; ; tries++) {
    try {
      return await sendOnce(action, payload, sender);
    } catch (e) {
      // Switched off or never agreed, according to the server: read the choice again.
      if (e instanceof AiError && e.code === 'not_agreed') void refreshAiAccess(currentUser());
      if (!(e instanceof AiError && e.passing) || tries >= RETRY_AFTER_MS.length) throw e;
      await new Promise((r) => setTimeout(r, RETRY_AFTER_MS[tries]));
    }
  }
}

/** Checks access itself, right before sending. */
async function sendOnce<A extends keyof ServerIO>(action: A, payload: ServerIO[A]['in'], sender: string | undefined): Promise<ServerIO[A]['out']> {
  if (!navigator.onLine) throw new AiError('offline', 'You\'re offline.');
  const token = await accessToken();
  if (!token) throw new AiError('unavailable', 'Sign in to use AI.');
  if (!aiReady() || currentUser()?.id !== sender) throw new AiError('unavailable', 'AI isn\'t available right now.');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS[action]);
  const start = Date.now();
  const quick = () => Date.now() - start < QUICK_MS;
  let res: Response | undefined;
  let text: string;
  try {
    res = await fetch(functionUrl('ai'), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, apikey: SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...payload }),
      signal: ctrl.signal,
    });
    text = await res.text();
  } catch (e) {
    // Once an answer has begun, the server has done the work.
    if ((e as Error)?.name === 'AbortError' || res || !quick()) throw new AiError('timeout', 'AI took too long.');
    throw passing(new AiError('failed', 'AI request failed.'));
  } finally {
    clearTimeout(timer);
  }
  let body: { code?: string; message?: string; retry_after_seconds?: number; scope?: string; resets_at?: string } = {};
  try { body = JSON.parse(text) || {}; } catch { /* not from our function */ }
  if (res.ok) return body as ServerIO[A]['out'];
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
  const failed = new AiError('failed', body.message || 'AI request failed (' + res.status + ').');
  // 'busy' lasts minutes, and each try is another call to Cloudflare. 'internal' can
  // come after the AI call was made and counted, so another try would count it again.
  const final = body.code === 'not_configured' || body.code === 'busy' || body.code === 'internal';
  throw res.status >= 500 && quick() && !final ? passing(failed) : failed;
}

/** Marks an error that may be gone on the next try. Not a timeout: that call may have been paid for. */
function passing(e: AiError): AiError {
  e.passing = true;
  return e;
}

/** Calls Gemini with the person's own key. byokCall checks permission again, right before sending. */
export async function ownKeyCall<A extends keyof OwnKeyIO>(action: A, payload: OwnKeyIO[A]['in']): Promise<OwnKeyIO[A]['out']> {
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
