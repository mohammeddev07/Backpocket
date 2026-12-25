// Shared AI for signed-in people who agreed to it, on Cloudflare Workers AI. Links and
// folders are read here for the verified person; the app never sends text to sort.
//
// POST { action: 'sort', ids? } | { action: 'search', q, filters } | { action: 'recap' }
// Errors are { code, message }; the codes are in _server/answers.ts.

import { createSupabaseContext } from 'npm:@supabase/server@1';
import { AI_CONFIG, SHARED_AI } from '../_shared/config.ts';
import { validateEmbedItems } from '../_shared/schemas.ts';
import { failure, NOT_AGREED, NOT_CONFIGURED, recap, search, type Failure } from '../_server/answers.ts';
import { rpc } from '../_server/db.ts';
import { sharedAi } from '../_server/env.ts';
import { HttpError, json, preflight, readJson } from '../_server/http.ts';
import { supabaseDb } from '../_server/supabase.ts';
import { runJobs } from '../_server/worker.ts';

declare const EdgeRuntime: { waitUntil(work: Promise<unknown>): void };

/** New work starts for about 25 s; a call under way then may take its full 30. */
const SORT_MS = 57_000;
const MAX_SORT_IDS = 5;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function sortIds(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_SORT_IDS || !raw.every((id) => typeof id === 'string' && UUID.test(id))) {
    throw new HttpError(400, 'bad_input', 'ids must be up to 5 link ids.');
  }
  return raw;
}

/** Installed apps still ask for these. They read not_allowlisted as "add your own key". */
function oldAction(req: Request, body: Record<string, unknown>): Response | null {
  switch (body.action) {
    case 'embed':
      return json(req, { updated: validateEmbedItems(body.items).length });
    case 'status': case 'classify': case 'plan': case 'nudge':
      return json(req, { code: 'not_allowlisted', message: 'Add your own free Gemini key in Settings to use this.' }, 403);
    default:
      return null;
  }
}

const refuse = (req: Request, f: Failure) =>
  json(req, f.body, f.status, f.retryAfter ? { 'Retry-After': String(f.retryAfter) } : {});

export default {
  async fetch(req: Request): Promise<Response> {
    const pre = preflight(req);
    if (pre) return pre;
    if (req.method !== 'POST') return json(req, { code: 'method_not_allowed' }, 405);
    try {
      const { data: ctx, error } = await createSupabaseContext(req, { auth: 'user', cors: 'disabled' });
      if (error || !ctx?.userClaims) throw new HttpError(401, 'unauthorized', 'Sign in to use AI.');
      const user = ctx.userClaims.id;
      const body = ((await readJson(req, AI_CONFIG.maxBodyBytes)) || {}) as Record<string, unknown>;

      const { ai, off } = sharedAi();
      if (off === 'shared_disabled') {
        throw new HttpError(403, off, 'Shared AI is turned off. Add your own free Gemini key in Settings.');
      }
      const old = oldAction(req, body);
      if (old) return old;
      if (body.action !== 'sort' && body.action !== 'search' && body.action !== 'recap') {
        throw new HttpError(400, 'bad_action', 'Unknown action.');
      }

      const { data: choice, error: choiceError } = await ctx.supabaseAdmin.from('user_ai').select('ai_enabled').eq('user_id', user).maybeSingle();
      if (choiceError) throw new HttpError(500, 'db_error', 'Could not check your AI settings.');
      if (!choice?.ai_enabled) return refuse(req, NOT_AGREED);
      if (!ai) return refuse(req, NOT_CONFIGURED);
      const deps = { db: supabaseDb(ctx.supabaseAdmin), ai };

      if (body.action === 'search') return json(req, { hits: await search(deps, user, body) });
      if (body.action === 'recap') return json(req, { recap: await recap(deps, user), model: SHARED_AI.chatModel });

      const ids = sortIds(body.ids);
      if (ids.length) await rpc(deps.db, 'queue_sort', { p_user: user, p_links: ids });
      const run = runJobs(deps, { user, maxMs: SORT_MS });
      // Closing the app must not stop the work halfway.
      EdgeRuntime.waitUntil(run.catch(() => {}));
      return json(req, await run);
    } catch (e) {
      if (e instanceof HttpError) return json(req, { code: e.code, message: e.message, ...e.extra }, e.status, e.headers);
      const f = failure(e, Date.now());
      // Names and codes only: messages can quote a link.
      if (f.status === 500) console.error('ai function failed', (e as Error)?.name, (e as { code?: string })?.code);
      return refuse(req, f);
    }
  },
};
