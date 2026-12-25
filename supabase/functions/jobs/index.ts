// Runs waiting AI jobs. The database calls this every minute when there are any
// (bp_run_jobs), with the secret JOBS_TOKEN in x-jobs-token. Answers 202 at once.

import { createAdminClient } from 'npm:@supabase/server@1/core';
import { sharedAi } from '../_server/env.ts';
import { supabaseDb } from '../_server/supabase.ts';
import { sameToken } from '../_server/token.ts';
import { runJobs } from '../_server/worker.ts';

declare const EdgeRuntime: { waitUntil(work: Promise<unknown>): void };

/** Free functions end after 150 s. */
const MAX_MS = 100_000;

const reply = (status: number, code: string) => Response.json({ code }, { status, headers: { 'Cache-Control': 'no-store' } });

export default {
  async fetch(req: Request): Promise<Response> {
    if (req.method !== 'POST') return reply(405, 'method_not_allowed');
    const secret = Deno.env.get('JOBS_TOKEN')?.trim();
    if (!secret) console.error('JOBS_TOKEN is not set');
    if (!await sameToken(req.headers.get('x-jobs-token'), secret)) return reply(401, 'unauthorized');

    const { ai, off } = sharedAi();
    if (!ai) return reply(503, off);
    const work = async () => {
      try {
        await runJobs({ db: supabaseDb(createAdminClient()), ai }, { maxMs: MAX_MS });
      } catch (e) {
        // Names and codes only: messages can quote a link.
        console.error('jobs failed', (e as Error)?.name, (e as { code?: string })?.code);
      }
    };
    EdgeRuntime.waitUntil(work());
    return reply(202, 'accepted');
  },
};
