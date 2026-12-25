// Paying for Workers AI calls: charge the estimate first, call, tell the breaker how
// it went, then correct the charge.

import { SHARED_AI } from '../_shared/config.ts';
import { UpstreamError, type UpstreamCode } from './cloudflare.ts';
import { rpc, type Db } from './db.ts';

export type Refusal = 'user_rate' | 'user_daily' | 'service_daily' | 'paused' | 'not_agreed';

export interface Charge { pool: 'live' | 'batch'; neurons: number; day: string; newAccount: boolean }

export interface Grant {
  /** Units granted. May be fewer than asked for an embed; then reason and retryAt are about the rest. */
  granted: number;
  charge: Charge | null;
  reason: Refusal | null;
  retryAt: string | null;
}

export async function charge(db: Db, o: {
  user: string; kind: 'model' | 'search' | 'embed'; units: number; neurons: number; pool: Charge['pool']; retry?: boolean;
}): Promise<Grant> {
  const r = await rpc<{ granted: number; reason: Refusal | null; retry_at: string | null; day: string; new_account: boolean }>(db, 'ai_charge', {
    p_user: o.user, p_kind: o.kind, p_units: o.units, p_neurons: o.neurons, p_pool: o.pool, p_retry: o.retry ?? false,
    p_limits: SHARED_AI.limits,
  });
  return {
    granted: r.granted,
    charge: r.granted > 0
      ? { pool: o.pool, neurons: (o.neurons * r.granted) / o.units, day: r.day, newAccount: r.new_account } : null,
    reason: r.reason,
    retryAt: r.retry_at,
  };
}

/** Cloudflare answered, so it is up: refused text, a bad reply or a used up allowance is no outage. */
const ANSWERED: UpstreamCode[] = ['bad_input', 'bad_output', 'quota'];
/** Billed, or possibly billed. */
const BILLED: UpstreamCode[] = ['bad_output', 'timeout'];

/** The person gets such a call back. Not for bad_input: that is their own text, and would be free to send for ever. */
export const isRefunded = (e: unknown): boolean =>
  e instanceof UpstreamError && !BILLED.includes(e.code) && e.code !== 'bad_input';

/** For bookkeeping about a call that has been made: its answer must not be lost, and paid for again, over this. */
export async function tryRpc(db: Db, name: string, args: Record<string, unknown>): Promise<void> {
  try {
    await rpc(db, name, args);
  } catch (e) {
    // Only the code: messages can quote a row.
    console.error(name + ' failed', (e as { code?: string } | null)?.code);
  }
}

/** Makes one call that was charged for, perhaps to several people. Always reports it. Throws UpstreamError. */
export async function metered<T extends { neurons: number }>(db: Db, charges: Charge[], call: () => Promise<T>): Promise<T> {
  const charged = charges.reduce((sum, c) => sum + c.neurons, 0);
  const settle = async (cost: number) => {
    for (const c of charges) {
      const delta = (charged ? c.neurons / charged : 1 / charges.length) * (cost - charged);
      if (delta) await tryRpc(db, 'ai_settle', { p_pool: c.pool, p_delta: delta, p_day: c.day, p_new_account: c.newAccount });
    }
  };
  let reply: T;
  try {
    reply = await call();
  } catch (e) {
    const error = e instanceof UpstreamError ? e : new UpstreamError('unavailable');
    await tryRpc(db, 'ai_breaker_note', { p_ok: ANSWERED.includes(error.code) });
    if (!BILLED.includes(error.code)) await settle(0);
    // By the day that was charged: the call may have crossed midnight.
    if (error.code === 'quota') error.resetAt = dayAfter(charges.map((c) => c.day).sort().at(-1)!);
    throw error;
  }
  await tryRpc(db, 'ai_breaker_note', { p_ok: true });
  await settle(reply.neurons);
  return reply;
}

const dayAfter = (day: string) => new Date(Date.parse(day) + 86_400_000).toISOString();
