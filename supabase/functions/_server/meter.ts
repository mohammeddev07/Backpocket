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

/** Cloudflare answered, so it is up: a bad reply or a used up allowance is no outage. */
const ANSWERED: UpstreamCode[] = ['bad_output', 'quota'];
/** Billed, or possibly billed. */
const BILLED: UpstreamCode[] = ['bad_output', 'timeout'];

/** Makes one call that was charged for, perhaps to several people. Always reports it. Throws UpstreamError. */
export async function metered<T extends { neurons: number }>(db: Db, charges: Charge[], call: () => Promise<T>): Promise<T> {
  const charged = charges.reduce((sum, c) => sum + c.neurons, 0);
  const settle = async (cost: number) => {
    for (const c of charges) {
      const delta = (charged ? c.neurons / charged : 1 / charges.length) * (cost - charged);
      if (delta) await rpc(db, 'ai_settle', { p_pool: c.pool, p_delta: delta, p_day: c.day, p_new_account: c.newAccount });
    }
  };
  let reply: T;
  try {
    reply = await call();
  } catch (e) {
    const error = e instanceof UpstreamError ? e : new UpstreamError('unavailable');
    await rpc(db, 'ai_breaker_note', { p_ok: ANSWERED.includes(error.code) });
    if (!BILLED.includes(error.code)) await settle(0);
    throw error;
  }
  await rpc(db, 'ai_breaker_note', { p_ok: true });
  await settle(reply.neurons);
  return reply;
}

export function nextUtcMidnight(now: number): string {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString();
}
