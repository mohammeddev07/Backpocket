// @vitest-environment node
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from './db';

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});
beforeEach(async () => {
  await db.pg.exec('truncate public.ai_usage, public.ai_budget, public.ai_breaker, public.ai_jobs');
});

const DENIED = { code: '42501' };
const NOW = new Date('2026-03-10T10:00:00Z');
const MIDNIGHT = '2026-03-11T00:00:00.000Z';
const after = (seconds: number, from = NOW) => new Date(from.getTime() + seconds * 1000);

interface Charge {
  granted: number;
  reason: string | null;
  retry_at: string | null;
  day: string | null;
  new_account: boolean | null;
}
interface Ask {
  kind?: string;
  units?: number;
  neurons?: number;
  pool?: string;
  retry?: boolean;
  limits?: Record<string, number> | null;
  now?: Date | null;
}

async function reply(user: string, o: Ask = {}): Promise<Charge> {
  const { rows } = await db.asService(() =>
    db.pg.query<{ r: Charge }>('select public.ai_charge($1, $2, $3, $4, $5, $6, $7, $8) as r', [
      user, o.kind ?? 'model', o.units ?? 1, o.neurons ?? 1, o.pool ?? 'live', o.retry ?? false,
      o.limits ?? null, o.now === undefined ? NOW : o.now,
    ]),
  );
  const r = rows[0]!.r;
  return { ...r, retry_at: r.retry_at && new Date(r.retry_at).toISOString() };
}

async function charge(user: string, o: Ask = {}) {
  const { granted, reason, retry_at } = await reply(user, o);
  return { granted, reason, retry_at };
}

const OK = { granted: 1, reason: null, retry_at: null };
const refused = (reason: string, retry_at: string | null) => ({ granted: 0, reason, retry_at });

async function person(created = '2020-01-01T00:00:00Z'): Promise<string> {
  const id = await db.addUser();
  await db.asUser(id, () => db.pg.query('insert into public.user_ai default values'));
  await db.pg.query('update public.user_ai set account_created_at = $2 where user_id = $1', [id, created]);
  return id;
}

const usage = async (user: string) =>
  (await db.pg.query<Record<string, unknown>>(
    'select model_calls, searches, embeds, tokens from public.ai_usage where user_id = $1', [user])).rows[0];

async function spent() {
  const { rows } = await db.pg.query(
    `select coalesce(sum(live), 0)::float as live, coalesce(sum(batch), 0)::float as batch,
       coalesce(sum(new_accounts), 0)::float as new_accounts from public.ai_budget`);
  return rows[0];
}

describe('ai_charge: one person', () => {
  it('the sixth quick model call is refused with user_rate and a retry time about 6 seconds ahead', async () => {
    const user = await person();
    for (let i = 0; i < 5; i++) expect(await charge(user)).toEqual(OK);
    expect(await charge(user)).toEqual(refused('user_rate', after(6).toISOString()));
    expect(await charge(user, { now: after(2) })).toEqual(refused('user_rate', after(6).toISOString()));
    // Exactly at the promised time it works, once.
    expect(await charge(user, { now: after(6) })).toEqual(OK);
    expect(await charge(user, { now: after(6) })).toMatchObject({ granted: 0, reason: 'user_rate' });
    // A long rest fills the bucket to 5, not more.
    for (let i = 0; i < 5; i++) expect(await charge(user, { now: after(3600) })).toEqual(OK);
    expect(await charge(user, { now: after(3600) })).toMatchObject({ reason: 'user_rate' });
  });

  it('the 31st model call of a day is refused until 00:00 UTC; the next day it passes', async () => {
    const user = await person();
    for (let i = 0; i < 30; i++) expect(await charge(user, { now: after(i * 6) })).toEqual(OK);
    expect(await charge(user, { now: after(3600) })).toEqual(refused('user_daily', MIDNIGHT));
    expect(await charge(user, { now: new Date('2026-03-10T23:59:59.999Z') })).toEqual(refused('user_daily', MIDNIGHT));
    expect(await charge(user, { now: new Date(MIDNIGHT) })).toEqual(OK);
    expect(await usage(user)).toMatchObject({ model_calls: 1 });
    // A clock that steps back doesn't bring the old day back.
    expect(await charge(user, { now: after(3600) })).toEqual(OK);
    expect(await usage(user)).toMatchObject({ model_calls: 2 });
  });

  it('accounts under 24 hours old stop at 10, and together at 25% of the live budget', async () => {
    const created = after(-23 * 3600).toISOString();
    const a = await person(created);
    for (let i = 0; i < 10; i++) expect(await charge(a, { now: after(i * 6) })).toEqual(OK);
    expect(await charge(a, { now: after(600) })).toEqual(refused('user_daily', MIDNIGHT));
    // The 11th works as soon as the account is a day old.
    expect(await charge(a, { now: after(3600) })).toEqual(OK);

    await db.pg.exec('truncate public.ai_budget');
    const [b, c, old] = [await person(created), await person(created), await person()];
    expect(await charge(b, { neurons: 1000 })).toEqual(OK);
    expect(await charge(c, { neurons: 501 })).toEqual(refused('service_daily', MIDNIGHT));
    expect(await charge(c, { neurons: 500 })).toEqual(OK);
    expect(await charge(c, { kind: 'search', neurons: 1 })).toEqual(refused('service_daily', MIDNIGHT));
    expect(await charge(old, { neurons: 4000 })).toEqual(OK);
    expect(await spent()).toEqual({ live: 5500, batch: 0, new_accounts: 1500 });
  });

  it('the 201st search is refused', async () => {
    const user = await person();
    for (let i = 0; i < 200; i++) expect(await charge(user, { kind: 'search', neurons: 0.01 })).toEqual(OK);
    expect(await charge(user, { kind: 'search', neurons: 0.01 })).toEqual(refused('user_daily', MIDNIGHT));
    expect(await charge(user)).toEqual(OK);
  });

  it('embedding 480 then 50 grants 20', async () => {
    const user = await person();
    expect(await charge(user, { kind: 'embed', units: 480, neurons: 48 })).toEqual({ ...OK, granted: 480 });
    expect(await charge(user, { kind: 'embed', units: 50, neurons: 5 }))
      .toEqual({ granted: 20, reason: 'user_daily', retry_at: MIDNIGHT });
    expect(await charge(user, { kind: 'embed', units: 1 })).toEqual(refused('user_daily', MIDNIGHT));
    // Only the 20 granted links are paid for.
    expect(await spent()).toMatchObject({ live: 50 });
  });

  it("someone who hasn't agreed, or has AI off, gets nothing, not even a retry", async () => {
    const never = await db.addUser();
    const off = await person();
    await charge(off);
    await db.asUser(off, () => db.pg.query('update public.user_ai set ai_enabled = false'));
    for (const user of [never, off, crypto.randomUUID()]) {
      for (const retry of [false, true]) {
        expect(await charge(user, { retry })).toEqual(refused('not_agreed', null));
      }
    }
    expect(await spent()).toMatchObject({ live: 1 });
    expect(await usage(never)).toBeUndefined();
  });

  it('a refused call charges nothing', async () => {
    const user = await person();
    await charge(user, { neurons: 5990 });
    const before = [await usage(user), await spent()];
    for (const kind of ['model', 'search', 'embed']) {
      expect(await charge(user, { kind, neurons: 11 })).toEqual(refused('service_daily', MIDNIGHT));
    }
    expect([await usage(user), await spent()]).toEqual(before);
    for (let i = 0; i < 4; i++) await charge(user);
    const full = [await usage(user), await spent()];
    expect(await charge(user)).toMatchObject({ reason: 'user_rate' });
    expect([await usage(user), await spent()]).toEqual(full);
  });

  it('a retry charges only the budget', async () => {
    const user = await person();
    for (let i = 0; i < 5; i++) await charge(user);
    const before = await usage(user);
    expect(await charge(user, { retry: true, neurons: 7 })).toEqual(OK);
    expect(await usage(user)).toEqual(before);
    expect(await spent()).toMatchObject({ live: 12 });
    expect(await charge(user, { retry: true, neurons: 6000 })).toEqual(refused('service_daily', MIDNIGHT));
  });

  it('p_limits replaces the numbers it names and keeps the rest', async () => {
    const user = await person();
    const limits = { modelPerDay: 2, searchesPerDay: 1, embedsPerDay: 3, modelRefillSeconds: 60, modelBurst: 1 };
    expect(await charge(user, { limits })).toEqual(OK);
    expect(await charge(user, { limits })).toEqual(refused('user_rate', after(60).toISOString()));
    expect(await charge(user, { limits, now: after(60) })).toEqual(OK);
    expect(await charge(user, { limits, now: after(600) })).toMatchObject({ reason: 'user_daily' });
    expect(await charge(user, { limits, kind: 'search' })).toEqual(OK);
    expect(await charge(user, { limits, kind: 'search' })).toMatchObject({ reason: 'user_daily' });
    expect(await charge(user, { limits, kind: 'embed', units: 9 })).toMatchObject({ granted: 3 });

    const fresh = await person(NOW.toISOString());
    const small = { newAccountModelPerDay: 1, liveNeurons: 100, newAccountLiveShare: 0.5 };
    await db.pg.exec('truncate public.ai_budget');
    expect(await charge(fresh, { limits: small, neurons: 51 })).toMatchObject({ reason: 'service_daily' });
    expect(await charge(fresh, { limits: small, neurons: 50 })).toEqual(OK);
    expect(await charge(fresh, { limits: small })).toMatchObject({ reason: 'user_daily' });
  });

  it('refuses a call it does not understand', async () => {
    const user = await person();
    for (const bad of [{ kind: 'plan' }, { pool: 'other' }, { units: 0 }, { units: 2 }, { neurons: -1 }, { neurons: NaN }]) {
      await expect(charge(user, bad), JSON.stringify(bad)).rejects.toMatchObject({ code: '22023' });
    }
  });
});

describe('the daily budget', () => {
  it('live stops at 6,000 neurons while batch still runs; batch stops at 4,000 before 20:00 UTC and may use the rest after', async () => {
    const user = await person();
    const ask = (pool: string, neurons: number, now = NOW) => charge(user, { kind: 'search', pool, neurons, now });
    const evening = new Date('2026-03-10T20:00:00Z');
    expect(await ask('live', 6000)).toEqual(OK);
    expect(await ask('live', 1)).toEqual(refused('service_daily', MIDNIGHT));
    expect(await ask('batch', 4000)).toEqual(OK);
    // Nothing is left for the evening either.
    expect(await ask('batch', 1)).toEqual(refused('service_daily', MIDNIGHT));
    expect(await ask('batch', 1, evening)).toEqual(refused('service_daily', MIDNIGHT));

    await db.pg.exec('truncate public.ai_budget');
    expect(await ask('live', 1000)).toEqual(OK);
    expect(await ask('batch', 4000)).toEqual(OK);
    expect(await ask('batch', 1, new Date(evening.getTime() - 1))).toEqual(refused('service_daily', evening.toISOString()));
    expect(await ask('batch', 4500, evening)).toEqual(OK);
    // What batch took is gone for live too: 10,000 together.
    expect(await ask('live', 501, evening)).toEqual(refused('service_daily', MIDNIGHT));
    expect(await ask('live', 500, evening)).toEqual(OK);
    expect(await ask('batch', 1, evening)).toEqual(refused('service_daily', MIDNIGHT));
    expect(await ask('live', 1, new Date(MIDNIGHT))).toEqual(OK);

    await db.pg.exec('truncate public.ai_budget');
    const limits = { liveNeurons: 10, batchNeurons: 5, batchLeftoverHourUtc: 9 };
    expect(await charge(await person(), { kind: 'search', pool: 'batch', neurons: 15, limits })).toEqual(OK);
  });

  it('a batch refusal waits for the leftover hour, or for 00:00 UTC when that would not help', async () => {
    const user = await person();
    const ask = (pool: string, neurons: number, hour: number, limits: Record<string, number> | null = null) =>
      charge(user, { kind: 'search', pool, neurons, limits, now: new Date(Date.UTC(2026, 2, 10, hour)) });
    const until = (time: string) => refused('service_daily', `2026-03-10T${time}:00.000Z`);
    const tomorrow = refused('service_daily', MIDNIGHT);

    expect(await ask('batch', 4000, 10)).toEqual(OK);
    expect(await ask('batch', 1, 10)).toEqual(until('20:00'));
    expect(await ask('batch', 1, 10, { batchLeftoverHourUtc: 15 })).toEqual(until('15:00'));
    // An hour of 24 means never: batch gets no leftovers that day.
    expect(await ask('batch', 1, 10, { batchLeftoverHourUtc: 24 })).toEqual(tomorrow);
    // Live never waits for that hour.
    expect(await ask('live', 6001, 10)).toEqual(tomorrow);

    expect(await ask('live', 5999, 10)).toEqual(OK);
    expect(await ask('batch', 1, 10)).toEqual(until('20:00'));
    expect(await ask('live', 1, 10)).toEqual(OK);
    expect(await ask('batch', 1, 10)).toEqual(tomorrow);

    await db.pg.exec('truncate public.ai_budget');
    expect(await ask('batch', 4000, 11)).toEqual(OK);
    expect(await ask('batch', 1, 15, { batchLeftoverHourUtc: 15 })).toEqual(OK);
    expect(await ask('batch', 6000, 20)).toEqual(tomorrow);
    expect(await ask('batch', 5999, 20)).toEqual(OK);
  });

  it('spreads the counts over shards but checks their sum', async () => {
    const user = await person();
    for (let i = 0; i < 60; i++) await charge(user, { kind: 'search', neurons: 100 });
    const { rows } = await db.pg.query<{ n: number; lo: number; hi: number }>(
      'select count(*)::int as n, min(shard)::int as lo, max(shard)::int as hi from public.ai_budget');
    expect(rows[0]!.n).toBeGreaterThan(4);
    expect(rows[0]!.lo).toBeGreaterThanOrEqual(0);
    expect(rows[0]!.hi).toBeLessThanOrEqual(15);
    expect(await charge(user, { kind: 'search' })).toMatchObject({ reason: 'service_daily' });
  });

  const settle = (pool: string, delta: number, day: string | null, fresh = false) =>
    db.asService(() => db.pg.query('select public.ai_settle($1, $2, $3, $4)', [pool, delta, day, fresh]));

  it('ai_settle corrects the total', async () => {
    const user = await person();
    expect(await reply(user, { neurons: 6000 })).toEqual({ ...OK, day: '2026-03-10', new_account: false });
    expect(await reply(user)).toEqual({ ...refused('service_daily', MIDNIGHT), day: '2026-03-10', new_account: false });
    await settle('live', -10.5, '2026-03-10');
    await settle('batch', 3, '2026-03-10', true);
    expect(await spent()).toEqual({ live: 5989.5, batch: 3, new_accounts: 0 });
    expect(await charge(user, { neurons: 10.5 })).toEqual(OK);
    for (const [pool, delta, day] of [
      ['other', 1, '2026-03-10'], ['live', NaN, '2026-03-10'], ['live', Infinity, '2026-03-10'], ['live', 1, null],
    ] as const) {
      await expect(settle(pool, delta, day)).rejects.toMatchObject({ code: '22023' });
    }
  });

  it("ai_settle corrects the day that was charged and the new accounts' share", async () => {
    const [a, b] = [await person(after(-3600).toISOString()), await person(after(-3600).toISOString())];
    const late = new Date('2026-03-10T23:59:59Z');
    const { day, new_account } = await reply(a, { neurons: 1500, now: late });
    expect({ day, new_account }).toEqual({ day: '2026-03-10', new_account: true });
    expect(await charge(b, { now: late })).toEqual(refused('service_daily', MIDNIGHT));
    // The answer comes after midnight.
    await settle('live', -100, day, new_account!);
    expect(await spent()).toEqual({ live: 1400, batch: 0, new_accounts: 1400 });
    expect((await db.pg.query('select distinct day::text from public.ai_budget')).rows).toEqual([{ day: '2026-03-10' }]);
    expect(await charge(b, { neurons: 100, now: late })).toEqual(OK);
  });
});

describe('the breaker', () => {
  let user: string;
  beforeEach(async () => {
    user = await person();
  });
  const call = (o: Ask = {}) => charge(user, { kind: 'search', now: null, ...o });
  const note = (ok: boolean) => db.asService(() => db.pg.query('select public.ai_breaker_note($1)', [ok]));
  const fail = async (times: number) => {
    for (let i = 0; i < times; i++) await note(false);
  };
  const row = async () =>
    (await db.pg.query<{ failures: number; testing: boolean; open_until: Date | null; wait: number | null; version: string }>(
      `select failures, testing, open_until, extract(epoch from open_until - clock_timestamp())::float as wait,
         xmin::text as version from public.ai_breaker`)).rows[0];
  const pass = (minutes: number) =>
    db.pg.query(`update public.ai_breaker set open_until = open_until - make_interval(mins => $1)`, [minutes]);
  const PAUSED = { granted: 0, reason: 'paused' };

  it('five failures pause every call for 5 minutes, then one caller may test; success closes it', async () => {
    await fail(4);
    expect(await call()).toEqual(OK);
    await fail(1);
    const { wait, open_until } = (await row())!;
    expect(wait).toBeGreaterThan(290);
    expect(wait).toBeLessThanOrEqual(300);
    const before = [await usage(user), await spent()];
    for (const o of [{}, { kind: 'model' }, { kind: 'embed', units: 9 }, { pool: 'batch' }, { retry: true }]) {
      expect(await call(o)).toEqual({ ...PAUSED, retry_at: open_until!.toISOString() });
    }
    expect([await usage(user), await spent()]).toEqual(before);

    await pass(5);
    expect(await call()).toEqual(OK);
    expect(await call()).toMatchObject(PAUSED);
    // The test fails: closed to everyone for another 5 minutes.
    await fail(1);
    expect((await row())!.wait).toBeGreaterThan(290);
    expect(await call()).toMatchObject(PAUSED);

    await pass(5);
    expect(await call()).toEqual(OK);
    await note(true);
    expect([await call(), await call()]).toEqual([OK, OK]);
    expect(await row()).toMatchObject({ failures: 0, testing: false, open_until: null });
  });

  it('a test caller that never reports back blocks others for 5 minutes only', async () => {
    await fail(5);
    await pass(5);
    expect(await call()).toEqual(OK);
    await pass(4);
    expect(await call()).toMatchObject(PAUSED);
    await pass(1);
    expect([await call(), await call()]).toMatchObject([OK, PAUSED]);
  });

  it('a call refused by a limit neither takes the test slot nor hears about the pause', async () => {
    await fail(5);
    expect(await call({ neurons: 6001 })).toMatchObject({ reason: 'service_daily' });
    await pass(5);
    const before = await row();
    expect(await call({ neurons: 6001 })).toMatchObject({ reason: 'service_daily' });
    expect(await call({ limits: { searchesPerDay: 0 } })).toMatchObject({ reason: 'user_daily' });
    expect(await charge(await db.addUser(), { now: null })).toMatchObject({ reason: 'not_agreed' });
    expect((await row())!.version).toBe(before!.version);
    expect(await call()).toEqual(OK);
  });

  it('a late success does not end the pause, before or after it runs out', async () => {
    await fail(5);
    await note(true);
    expect(await call()).toMatchObject(PAUSED);
    await pass(5);
    await note(true);
    expect([await call(), await call()]).toMatchObject([OK, PAUSED]);
  });

  it('a late failure does not make the pause longer', async () => {
    await fail(5);
    await pass(4);
    await fail(1);
    expect((await row())!.wait).toBeLessThanOrEqual(60);
    await pass(1);
    await fail(1);
    expect(await call()).toEqual(OK);
  });

  it('a success in between starts the count again, and writes only if there is something to reset', async () => {
    await note(true);
    expect(await row()).toBeUndefined();
    await fail(4);
    await note(true);
    const { version } = (await row())!;
    await note(true);
    expect((await row())!.version).toBe(version);
    await fail(4);
    expect(await call()).toEqual(OK);
  });
});

/** Adds a job for someone who hasn't agreed, so no trigger adds another. */
async function job(o: { age?: number; wait?: number; leased?: number; failedDays?: number } = {}) {
  const user = await db.addUser();
  const link = await db.addLink(user);
  await db.pg.query(
    `insert into public.ai_jobs (kind, user_id, link_id, priority, created_at, run_after, leased_until, failed_at)
     values ('sort', $1, $2, 0, now() - make_interval(secs => $3), now() + make_interval(secs => $4),
       now() + make_interval(secs => $5), now() - make_interval(days => $6))`,
    [user, link, o.age ?? 60, o.wait ?? -1, o.leased ?? null, o.failedDays ?? null]);
}

describe('the schedule', () => {
  // Small stand-ins for the parts of pg_net, Vault and pg_cron that are used.
  const NET = `
    create schema net;
    create table net.calls (url text, body jsonb, params jsonb, headers jsonb, timeout_milliseconds integer);
    create function net.http_post(url text, body jsonb default '{}', params jsonb default '{}',
      headers jsonb default '{"Content-Type": "application/json"}', timeout_milliseconds integer default 2000)
    returns bigint language sql as $$
      insert into net.calls values (url, body, params, headers, timeout_milliseconds) returning 1::bigint $$;`;
  const VAULT = `
    create schema vault;
    create table vault.decrypted_secrets (name text, decrypted_secret text);`;
  const SECRETS = `insert into vault.decrypted_secrets values
    ('project_url', 'https://example.supabase.co/'), ('jobs_token', 'test-token');`;
  const CRON = `
    create schema cron;
    create table cron.job (jobid bigint generated always as identity, jobname text, schedule text, command text);
    create function cron.schedule(job_name text, schedule text, command text) returns bigint language sql as $$
      insert into cron.job (jobname, schedule, command) values (job_name, schedule, command) returning jobid $$;
    create function cron.unschedule(job_name text) returns boolean language plpgsql as $$
    begin
      delete from cron.job where jobname = job_name;
      if not found then raise exception 'could not find valid entry for job'; end if;
      return true;
    end $$;`;

  async function pretend(sql: string, fn: () => Promise<void>) {
    await db.pg.exec('begin');
    try {
      await db.pg.exec(sql);
      await fn();
    } finally {
      await db.pg.exec('rollback');
    }
  }
  const run = (now: Date | null = null) => db.pg.query('select public.bp_run_jobs($1)', [now]);
  const calls = async () => (await db.pg.query('select * from net.calls')).rows;

  it('bp_run_jobs does nothing without due jobs or without secrets', async () => {
    await pretend(NET + VAULT + SECRETS, async () => {
      await run();
      await job({ age: 20 });
      await job({ wait: 60 });
      await job({ leased: 60 });
      await job({ failedDays: 1 });
      await run();
      expect(await calls()).toEqual([]);
    });
    await job();
    // No extensions at all, as in this database.
    await run();
    await pretend(NET, async () => {
      await run();
      expect(await calls()).toEqual([]);
    });
    await pretend(VAULT + SECRETS, async () => {
      await run();
    });
    for (const change of ['delete from vault.decrypted_secrets where name = \'jobs_token\'',
      'delete from vault.decrypted_secrets where name = \'project_url\'',
      'update vault.decrypted_secrets set decrypted_secret = \'\' where name = \'jobs_token\'']) {
      await pretend(`${NET}${VAULT}${SECRETS}${change}`, async () => {
        await run();
        expect(await calls(), change).toEqual([]);
      });
    }
  });

  it('bp_run_jobs calls the jobs function once when work is due, also after a lease ended', async () => {
    for (const due of [{}, { leased: -1 }]) {
      await pretend(NET + VAULT + SECRETS, async () => {
        await job(due);
        await job(due);
        await run();
        expect(await calls()).toEqual([{
          url: 'https://example.supabase.co/functions/v1/jobs',
          body: {},
          params: {},
          headers: { 'Content-Type': 'application/json', 'x-jobs-token': 'test-token' },
          timeout_milliseconds: 5000,
        }]);
      });
    }
  });

  it('once an hour it deletes budget rows and failed jobs over 30 days old', async () => {
    await db.pg.exec(`insert into public.ai_budget (day, shard, live) values
      ('2026-02-07', 0, 1), ('2026-02-08', 0, 1), ('2026-03-10', 0, 1)`);
    await job({ failedDays: 31 });
    await job({ failedDays: 29 });
    await job({ age: 40 * 86_400, wait: 60 });
    const left = async () => (await db.pg.query(
      `select (select count(*) from public.ai_budget)::int as budget, (select count(*) from public.ai_jobs)::int as jobs`)).rows[0];

    await run(new Date('2026-03-10T10:01:00Z'));
    expect(await left()).toEqual({ budget: 3, jobs: 3 });
    await run(new Date('2026-03-10T10:00:30Z'));
    expect(await left()).toMatchObject({ budget: 2 });
    const hour = new Date();
    hour.setUTCMinutes(0);
    await db.asService(() => run(hour));
    expect(await left()).toMatchObject({ jobs: 2 });
  });

  it('once an hour it also deletes schedule log rows over 7 days old, and a log it cannot clean stops nothing', async () => {
    const LOG = `
      create schema cron;
      create table cron.job_run_details (runid bigint, start_time timestamptz, end_time timestamptz);
      insert into cron.job_run_details values
        (1, '2026-03-03T09:59Z', '2026-03-03T09:59Z'), (2, '2026-03-03T10:01Z', '2026-03-03T10:01Z'),
        (3, '2026-03-01T10:00Z', null), (4, '2026-03-10T10:00Z', null);`;
    const left = async () => (await db.pg.query<{ runid: number }>('select runid from cron.job_run_details order by 1')).rows.map((r) => r.runid);
    await pretend(LOG, async () => {
      await run(new Date('2026-03-10T10:01:00Z'));
      expect(await left()).toEqual([1, 2, 3, 4]);
      await run(new Date('2026-03-10T10:00:30Z'));
      expect(await left()).toEqual([2, 4]);
    });
    const hour = new Date();
    hour.setUTCMinutes(0);
    await pretend(NET + VAULT + SECRETS + LOG + 'alter table cron.job_run_details rename column end_time to ended;', async () => {
      await job({ age: 7200, wait: -7000 });
      await run(hour);
      expect(await calls()).toHaveLength(1);
      expect(await left()).toHaveLength(4);
    });
  });

  it('the migration schedules one job a minute where pg_cron exists, also when run again', async () => {
    const sql = await readFile(new URL('../migrations/20261225000003_ai_limits.sql', import.meta.url), 'utf8');
    const block = sql.slice(sql.indexOf('do $schedule$'));
    expect(block).toMatch(/^do \$schedule\$/);
    await db.pg.exec(block);
    expect((await db.pg.query(`select to_regnamespace('cron') as cron`)).rows).toEqual([{ cron: null }]);
    await pretend(CRON, async () => {
      await db.pg.exec(block);
      await db.pg.exec(block);
      expect((await db.pg.query('select jobname, schedule, command from cron.job')).rows).toEqual([
        { jobname: 'backpocket-ai-jobs', schedule: '* * * * *', command: 'select public.bp_run_jobs();' },
      ]);
    });
  });
});

describe('the owner and everyone else', () => {
  it('ai_status shows waiting and failed jobs, neurons today and the breaker', async () => {
    const status = async () =>
      (await db.asService(() => db.pg.query<{ s: Record<string, unknown> }>('select public.ai_status() as s'))).rows[0]!.s;
    expect(await status()).toEqual({
      waiting: 0, oldest_waiting: null, failed: 0, neurons_today: 0, last_error: null,
      breaker: { failures: 0, open_until: null },
    });
    const user = await person();
    await charge(user, { neurons: 100, now: NOW }); // Another day.
    await charge(user, { neurons: 5, now: null });
    await charge(user, { neurons: 2.5, pool: 'batch', now: null });
    await job({ age: 600 });
    await job({ age: 60 });
    await job({ failedDays: 1 });
    await job({ age: 60 });
    // The most common reason among waiting jobs, leaving out jobs that gave up.
    await db.pg.query(`update public.ai_jobs set last_error = case when failed_at is null then 'chat_not_configured' else 'a' end
      where id <> (select min(id) from public.ai_jobs)`);
    for (let i = 0; i < 5; i++) await db.pg.query('select public.ai_breaker_note(false)');
    const s = await status();
    expect(s).toMatchObject({ waiting: 3, failed: 1, last_error: 'chat_not_configured', neurons_today: 7.5, breaker: { failures: 5, open_until: expect.any(String) } });
    const age = Date.now() - new Date(s.oldest_waiting as string).getTime();
    expect(Math.abs(age - 600_000)).toBeLessThan(30_000);
  });

  it("clients can't read or call any of it", async () => {
    const user = await person();
    const statements = [
      ...['ai_usage', 'ai_budget', 'ai_breaker'].flatMap((t) => [`select * from public.${t}`, `delete from public.${t}`]),
      `insert into public.ai_usage (user_id) values ('${user}')`,
      `select public.ai_charge('${user}', 'model', 1, 1, 'live', false, null)`,
      `select public.ai_settle('live', -1000, '2026-03-10', false)`,
      `select public.ai_refund('${user}', 'model', '2026-03-10')`,
      'select public.ai_breaker_note(true)',
      'select public.ai_status()',
      'select public.bp_run_jobs()',
    ];
    await db.asUser(user, async () => {
      for (const sql of statements) await expect(db.pg.query(sql), sql).rejects.toMatchObject(DENIED);
    });
    await db.pg.exec('set role anon');
    try {
      for (const sql of statements) await expect(db.pg.query(sql), sql).rejects.toMatchObject(DENIED);
    } finally {
      await db.pg.exec('reset role');
    }
    const { rows } = await db.pg.query(
      `select relname, relrowsecurity as rls from pg_class
       where relname in ('ai_usage', 'ai_budget', 'ai_breaker') and relkind = 'r' order by 1`);
    expect(rows).toEqual(['ai_breaker', 'ai_budget', 'ai_usage'].map((relname) => ({ relname, rls: true })));
  });

  it('deleting the account removes its counters', async () => {
    const user = await person();
    await charge(user);
    await db.pg.query('delete from auth.users where id = $1', [user]);
    expect(await usage(user)).toBeUndefined();
  });
});
