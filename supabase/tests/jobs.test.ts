// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from './db';

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
beforeEach(async () => {
  // Claiming looks at everyone's jobs, so each test starts with an empty queue.
  await db.pg.exec('delete from public.ai_jobs');
});
afterAll(async () => {
  await db?.close();
});

const SLOW = 60_000;
const DENIED = { code: '42501' };
const DAY = 86_400_000;
const T0 = '2026-01-01T00:00:00.000Z';
const T0_PLUS_1MS = '2026-01-01T00:00:00.001Z';
const META = { source: 'server', model: 'm', at: 1, output: null, outcome: 'moved' };
const W1 = '00000000-0000-4000-8000-000000000001';
const W2 = '00000000-0000-4000-8000-000000000002';

interface Job {
  id: number;
  kind: string;
  user_id: string;
  link_id: string;
  priority: number;
  forced: boolean;
  created_at: Date;
  run_after: Date;
  attempts: number;
  leased_until: Date | null;
  worker: string | null;
  failed_at: Date | null;
  last_error: string | null;
}

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const vec = (lean: number) => `[1,${lean},${new Array(766).fill(0).join(',')}]`;

const agree = (userId: string) =>
  db.asUser(userId, () => db.pg.query('insert into public.user_ai default values'));
const switchAi = (userId: string, on: boolean) =>
  db.asUser(userId, () => db.pg.query('update public.user_ai set ai_enabled = $1', [on]));
async function person(): Promise<string> {
  const id = await db.addUser();
  await agree(id);
  return id;
}

/** Saves a link the way a device does: signed in, one statement. */
const save = (userId: string, p?: Record<string, unknown>) => db.asUser(userId, () => db.addLink(userId, p));
const edit = (userId: string, id: string, set: string) =>
  db.asUser(userId, () => db.pg.query(`update public.links set updated_at = now(), ${set} where id = $1`, [id]));
const embed = (userId: string, id: string, lean = 0) =>
  db.asService(() => db.pg.query(
    `insert into public.link_embeddings (user_id, link_id, embedding, hash, model) values ($1, $2, $3, 'h', 'm')`,
    [userId, id, vec(lean)]));
/** Many links in one statement, as the owner, so no account limit applies. */
const addMany = (userId: string, count: number) =>
  db.pg.query(
    `insert into public.links (id, user_id, folder_id, url, normalized_url, title)
     select gen_random_uuid(), $1, $1, 'https://example.com/a', 'https://example.com/a', 'A title'
     from generate_series(1, $2::int)`, [userId, count]);

const jobs = async (userId: string) =>
  (await db.pg.query<Job>('select * from public.ai_jobs where user_id = $1 order by id', [userId])).rows;
const brief = async (userId: string) =>
  (await jobs(userId)).map((j) => [j.kind, j.link_id, j.priority]);
const clear = () => db.pg.exec('delete from public.ai_jobs');

const claim = async (worker: string, limit = 50, userId: string | null = null, minAge = '0') =>
  (await db.asService(() =>
    db.pg.query<Job>('select * from public.claim_ai_jobs($1, $2, $3, $4)', [worker, limit, userId, minAge]))).rows;
/** Lets time go by for every job. */
const pass = (time: string) =>
  db.pg.query(
    `update public.ai_jobs set run_after = run_after - $1::interval, leased_until = leased_until - $1::interval`, [time]);
const finish = (worker: string, ids: number[]) =>
  db.asService(() => db.pg.query('select public.finish_ai_jobs($1, $2)', [worker, ids]));
const delay = (worker: string, ids: number[], until: string, countTry: boolean, error: string | null = null) =>
  db.asService(() =>
    db.pg.query('select public.delay_ai_jobs($1, $2, $3, $4, $5)', [worker, ids, until, countTry, error]));
const queueSort = async (userId: string, ids: string[]) =>
  (await db.asService(() =>
    db.pg.query<{ n: number }>('select public.queue_sort($1, $2) as n', [userId, ids]))).rows[0]!.n;

interface Sort { seen?: string; folder?: string | null; title?: string | null; tags?: string[] | null; meta?: unknown }
const applySort = async (userId: string, link: string, p: Sort = {}) =>
  (await db.asService(() =>
    db.pg.query<{ r: string }>('select public.apply_sort($1, $2, $3, $4, $5, $6, $7) as r',
      [userId, link, p.seen ?? T0, p.folder ?? null, p.title ?? null, p.tags ?? null, p.meta ?? META]))).rows[0]!.r;
const link = async (id: string) =>
  (await db.pg.query<Record<string, unknown>>('select * from public.links where id = $1', [id])).rows[0]!;

describe('queueing', () => {
  it('saving to the Inbox queues one sort job, in the same transaction', async () => {
    const user = await person();
    await db.pg.exec('begin');
    const undone = await save(user);
    expect(await brief(user)).toEqual([['sort', undone, 0]]);
    await db.pg.exec('rollback');
    expect(await brief(user)).toEqual([]);

    const id = await save(user);
    const [job, ...others] = await jobs(user);
    expect(others).toEqual([]);
    expect(job).toMatchObject({
      kind: 'sort', link_id: id, user_id: user, priority: 0, forced: false, attempts: 0,
      leased_until: null, worker: null, failed_at: null, last_error: null,
    });
  });

  it('a failing queue never fails the save', async () => {
    const user = await person();
    const old = await save(user, { title: 'Before' });
    await db.pg.exec('begin; alter table public.ai_jobs rename to ai_jobs_away');
    try {
      const id = await save(user);
      await edit(user, old, `title = 'After'`);
      expect((await link(id)).id).toBe(id);
      expect((await link(old)).title).toBe('After');
    } finally {
      await db.pg.exec('rollback');
    }
  });

  it('a folder save without a title queues a sort job; with a title only an embed job', async () => {
    const user = await person();
    const folder_id = await db.addFolder(user);
    const bare = await save(user, { folder_id });
    const blank = await save(user, { folder_id, title: ' ' });
    const titled = await save(user, { folder_id, title: 'Pasta' });
    expect(await brief(user)).toEqual([['sort', bare, 0], ['sort', blank, 0], ['embed', titled, 0]]);
  });

  it('a link created over 7 days ago only queues an embed job', async () => {
    const user = await person();
    const old = await save(user, { created_at: ago(7 * DAY + 60_000) });
    const recent = await save(user, { created_at: ago(7 * DAY - 60_000) });
    expect(await brief(user)).toEqual([['embed', old, 2], ['sort', recent, 0]]);
  });

  it('a link that was already sorted only queues an embed job', async () => {
    const user = await person();
    const id = await save(user, { ai_meta: { ...META, outcome: 'undone' } });
    expect(await brief(user)).toEqual([['embed', id, 0]]);
  });

  it("nothing is queued for a guest account that hasn't agreed, or with AI off", async () => {
    const stranger = await db.addUser();
    const off = await person();
    await switchAi(off, false);
    for (const user of [stranger, off]) {
      const id = await save(user);
      await edit(user, id, `title = 'New'`);
      expect(await queueSort(user, [id])).toBe(0);
      expect(await jobs(user)).toEqual([]);
    }
  });

  it("turning AI off deletes that person's jobs; turning it on queues links without a current embedding at priority 2", async () => {
    const user = await person();
    const other = await person();
    const done = await save(user);
    const waiting = await save(user);
    const empty = await save(user);
    await save(user, { deleted_at: T0 });
    const theirs = await save(other);
    await embed(user, done);
    await db.pg.query('insert into public.link_embeddings (user_id, link_id) values ($1, $2)', [user, empty]);

    await switchAi(user, false);
    expect(await jobs(user)).toEqual([]);
    expect(await brief(other)).toEqual([['sort', theirs, 0]]);

    await switchAi(user, true);
    const queued = await brief(user);
    expect(queued).toHaveLength(2);
    expect(queued).toEqual(expect.arrayContaining([['embed', waiting, 2], ['embed', empty, 2]]));

    // Text edited while AI is off makes the old embedding wrong.
    await clear();
    await switchAi(user, false);
    await edit(user, done, 'opened_at = now()');
    await switchAi(user, true);
    expect((await brief(user)).map((j) => j[1])).not.toContain(done);
    await switchAi(user, false);
    await edit(user, done, `title = 'Edited while off'`);
    expect(await jobs(user)).toEqual([]);
    await switchAi(user, true);
    expect(await brief(user)).toContainEqual(['embed', done, 2]);

    // Another choice, or the same one again, queues nothing.
    await clear();
    await db.asUser(user, () => db.pg.query('update public.user_ai set weekly_sort = false, ai_enabled = true'));
    expect(await jobs(user)).toEqual([]);
  });

  it('agreeing with AI switched off queues nothing', async () => {
    const user = await db.addUser();
    await save(user);
    await db.asUser(user, () => db.pg.query('insert into public.user_ai (ai_enabled) values (false)'));
    expect(await jobs(user)).toEqual([]);
  });

  it('agreeing queues the existing library behind a new save', async () => {
    const user = await db.addUser();
    await addMany(user, 5000);
    await agree(user);
    expect(await jobs(user)).toHaveLength(5000);
    const mine = await save(user);
    const other = await person();
    const theirs = await save(other);
    const first = await claim(W1, 3);
    expect(first.map((j) => j.link_id).slice(0, 2)).toEqual([mine, theirs]);
    expect(first[2]).toMatchObject({ kind: 'embed', priority: 2 });
  }, SLOW);

  it('a big import waits behind new saves, by that person and by others', async () => {
    const importer = await person();
    const other = await person();
    await addMany(importer, 200);
    expect(new Set((await jobs(importer)).map((j) => `${j.kind} ${j.priority}`))).toEqual(new Set(['sort 2']));
    const mine = await save(importer);
    const theirs = await save(other);
    expect((await claim(W1, 2)).map((j) => j.link_id)).toEqual([mine, theirs]);
  });

  it("one person's flood of single saves can't hold the front of the queue", async () => {
    const user = await person();
    for (let i = 0; i < 52; i++) await save(user);
    const priorities = async () => (await jobs(user)).map((j) => j.priority);
    expect(await priorities()).toEqual([...new Array(50).fill(0), 2, 2]);
    // Failed jobs aren't waiting.
    await db.pg.query('update public.ai_jobs set failed_at = now() where user_id = $1', [user]);
    await save(user);
    expect((await priorities()).at(-1)).toBe(0);
  });

  it("editing title, note, caption, tags or url queues an embed job; opening or moving a link doesn't", async () => {
    const user = await person();
    const folder = await db.addFolder(user);
    const id = await save(user);
    await embed(user, id);
    await clear();
    for (const set of [
      'opened_at = now()', `status = 'done'`, 'favorite = true', `thumbnail_url = 'https://example.com/i.png'`,
      `folder_id = '${folder}'`, `folder_id = user_id, ai_meta = '{"outcome":"undone"}'`,
    ]) {
      await edit(user, id, set);
      expect(await jobs(user), set).toEqual([]);
    }
    for (const set of [`title = 'x'`, `note = 'x'`, `shared_text = 'x'`, `tags = '{x}'`, `url = 'https://example.com/x'`]) {
      await edit(user, id, set);
      expect(await brief(user), set).toEqual([['embed', id, 1]]);
      await clear();
    }
    // A stale edit that sync drops queues nothing either.
    await db.asUser(user, () =>
      db.pg.query(`update public.links set title = 'late', updated_at = $2 where id = $1`, [id, T0]));
    expect(await jobs(user)).toEqual([]);
  });

  it('changing the text of more than 20 links at once waits behind single edits', async () => {
    const user = await person();
    await addMany(user, 21);
    await clear();
    const editMany = (count: number) => db.asUser(user, () => db.pg.query(
      `update public.links set tags = array[gen_random_uuid()::text], updated_at = now()
       where id in (select id from public.links order by id limit $1)`, [count]));
    await editMany(21);
    expect((await jobs(user)).map((j) => `${j.kind} ${j.priority}`)).toEqual(new Array(21).fill('embed 2'));
    await clear();
    await editMany(20);
    expect((await jobs(user)).map((j) => j.priority)).toEqual(new Array(20).fill(1));
  });

  it('any update queues a live link that has neither an embedding nor a job', async () => {
    const user = await person();
    const missed = await save(user);
    const empty = await save(user);
    const failed = await save(user);
    const deleted = await save(user, { deleted_at: T0 });
    await db.pg.query('insert into public.link_embeddings (user_id, link_id) values ($1, $2)', [user, empty]);
    await db.pg.query('update public.ai_jobs set failed_at = now() where link_id = $1', [failed]);
    await db.pg.query('delete from public.ai_jobs where link_id <> $1', [failed]);
    for (const id of [missed, empty, failed, deleted]) await edit(user, id, 'opened_at = now()');
    expect(await brief(user)).toEqual([['sort', failed, 0], ['embed', missed, 2], ['embed', empty, 2]]);
    expect((await jobs(user))[0]!.failed_at).not.toBeNull();
  });

  it('editing twice leaves one job; an edit during a lease keeps the job after finish', async () => {
    const user = await person();
    const id = await save(user);
    await clear();
    await edit(user, id, `title = 'one'`);
    await edit(user, id, `title = 'two'`);
    expect(await brief(user)).toEqual([['embed', id, 1]]);

    const [held] = await claim(W1);
    await edit(user, id, `title = 'three'`);
    await finish(W1, [held!.id]);
    expect(await jobs(user)).toMatchObject([{ id: held!.id, worker: null, leased_until: null, attempts: 0 }]);
    const [again] = await claim(W2);
    await finish(W1, [again!.id]);
    expect(await jobs(user)).toHaveLength(1);
    await finish(W2, [again!.id]);
    expect(await jobs(user)).toEqual([]);
  });

  it('editing a link that still waits to be sorted restarts that job instead of adding one', async () => {
    const user = await person();
    const id = await save(user);
    const [held] = await claim(W1);
    await delay(W1, [held!.id], ago(-DAY), true, 'busy');
    await db.pg.query('update public.ai_jobs set forced = true');
    await edit(user, id, `title = 'typed'`);
    const after = await jobs(user);
    expect(after).toMatchObject([
      { id: held!.id, kind: 'sort', priority: 0, forced: true, attempts: 0, last_error: null, created_at: held!.created_at },
    ]);
    expect(after[0]!.run_after.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it("the app sorting a link itself doesn't restart the waiting sort job", async () => {
    const user = await person();
    const id = await save(user);
    const [held] = await claim(W1);
    await delay(W1, [held!.id], '2099-01-01T00:00:00Z', false);
    await edit(user, id, `title = 'From Gemini', ai_meta = '{"source":"byok","outcome":"kept"}'`);
    expect(await jobs(user)).toMatchObject([
      { kind: 'sort', run_after: new Date('2099-01-01T00:00:00Z') },
      { kind: 'embed', priority: 1 },
    ]);
    // Losing the result is not a new one, so the job starts again.
    await edit(user, id, `title = 'Typed', ai_meta = null`);
    expect((await jobs(user))[0]!.run_after.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it('a new result ends a tap on that link only, whether or not the text changed', async () => {
    const user = await person();
    const [a, b, other] = [await save(user), await save(user), await save(user)];
    await queueSort(user, [a, b, other]);
    const forced = async () => Object.fromEntries((await jobs(user)).filter((j) => j.kind === 'sort').map((j) => [j.link_id, j.forced]));
    await edit(user, a, `opened_at = now()`);
    await edit(user, a, `ai_meta = null`);
    expect(await forced()).toEqual({ [a]: true, [b]: true, [other]: true });
    await edit(user, a, `ai_meta = '{"outcome":"undone"}'`);
    await edit(user, b, `title = 'By key', ai_meta = '{"outcome":"moved"}'`);
    expect(await forced()).toEqual({ [a]: false, [b]: false, [other]: true });
  });

  it('a device that never saw the result and pushes its old row has the link sorted again', async () => {
    const user = await person();
    const folder = await db.addFolder(user);
    const sorted = async (p?: Record<string, unknown>) => {
      const id = await save(user, { ai_meta: META, folder_id: folder, title: 'Named', ...p });
      await embed(user, id);
      return id;
    };
    const old = 'folder_id = user_id, ai_meta = null';
    const opened = await sorted();
    const renamed = await sorted();
    const filed = await sorted();
    const undone = await sorted({ folder_id: user, ai_meta: { ...META, outcome: 'undone' } });
    await clear();
    await edit(user, opened, `${old}, opened_at = now()`);
    await edit(user, renamed, `${old}, title = 'From YouTube'`);
    // Still in its folder; and an Undo that such a device wiped must hold.
    await edit(user, filed, 'ai_meta = null');
    await edit(user, undone, `${old}, opened_at = now()`);
    expect(await brief(user)).toEqual([['sort', opened, 1], ['sort', renamed, 1]]);
    expect((await jobs(user)).map((j) => j.forced)).toEqual([false, false]);

    // Undo keeps the result, marked as undone.
    await clear();
    const moved = await sorted();
    await clear();
    await edit(user, moved, `folder_id = user_id, ai_meta = ai_meta || '{"outcome":"undone"}'`);
    expect(await jobs(user)).toEqual([]);
    // Without an embedding either, it is still one job.
    const bare = await save(user, { ai_meta: META, folder_id: folder, title: 'Named' });
    await clear();
    await edit(user, bare, old);
    expect(await brief(user)).toEqual([['sort', bare, 1]]);
  });

  it('deleting a link removes its jobs and embedding; undo queues it again', async () => {
    const user = await person();
    const kept = await save(user);
    const id = await save(user);
    const sorted = await save(user, { ai_meta: META });
    await embed(user, id);
    await edit(user, id, 'deleted_at = now()');
    await edit(user, sorted, 'deleted_at = now()');
    expect(await brief(user)).toEqual([['sort', kept, 0]]);
    expect((await db.pg.query('select * from public.link_embeddings where link_id = $1', [id])).rows).toEqual([]);
    await edit(user, id, 'deleted_at = null');
    await edit(user, sorted, 'deleted_at = null');
    expect(await brief(user)).toEqual([['sort', kept, 0], ['sort', id, 0], ['embed', sorted, 0]]);

    await db.pg.query('delete from public.links where id = $1', [id]);
    expect(await jobs(user)).toHaveLength(2);
    await db.pg.query('delete from auth.users where id = $1', [user]);
    expect(await jobs(user)).toEqual([]);
  });

  it('queue_sort takes at most 5 of that person\'s live links and marks them forced', async () => {
    const user = await person();
    const other = await person();
    const theirs = await save(other);
    const deleted = await save(user, { deleted_at: T0 });
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push(await save(user, { ai_meta: META }));
    await clear();
    expect(await queueSort(user, [theirs, deleted, ids[0]!, ids[0]!])).toBe(1);
    expect(await jobs(user)).toMatchObject([{ kind: 'sort', link_id: ids[0], priority: 0, forced: true }]);
    expect(await queueSort(user, ids)).toBe(5);
    expect((await jobs(user)).map((j) => j.link_id).sort()).toEqual(ids.slice(0, 5).sort());
    expect(await queueSort(user, [])).toBe(0);
    expect(await jobs(other)).toEqual([]);
  });
});

describe('working through the queue', () => {
  it("claimed jobs aren't claimed again until the lease ends", async () => {
    const user = await person();
    const a = await save(user);
    const b = await save(user);
    const first = await claim(W1, 1);
    expect(first).toMatchObject([{ link_id: a, worker: W1 }]);
    const lease = first[0]!.leased_until!.getTime() - Date.now();
    expect(lease).toBeGreaterThan(170_000);
    expect(lease).toBeLessThanOrEqual(180_000);
    expect((await claim(W2)).map((j) => j.link_id)).toEqual([b]);
    expect(await claim(W2)).toEqual([]);
    await db.pg.query(`update public.ai_jobs set leased_until = now() - interval '1 second' where link_id = $1`, [a]);
    // The worker died, which counts as a failed try, so the job waits like one.
    expect(await claim(W2)).toEqual([]);
    expect((await jobs(user))[0]).toMatchObject({ link_id: a, attempts: 1, worker: null, leased_until: null });
    await pass('37 seconds');
    expect(await claim(W2)).toMatchObject([{ link_id: a, worker: W2, attempts: 1 }]);
    // The first worker comes back late: it no longer holds the job.
    await finish(W1, [first[0]!.id]);
    await delay(W1, [first[0]!.id], ago(-DAY), true, 'late');
    expect((await jobs(user))[0]).toMatchObject({ link_id: a, worker: W2, attempts: 1 });
  });

  it('claims by person, by age and only when due, most urgent first', async () => {
    const user = await person();
    const other = await person();
    const old = await save(user, { created_at: ago(30 * DAY) });
    const fresh = await save(user);
    const theirs = await save(other);
    await db.pg.query(`update public.ai_jobs set created_at = now() - interval '1 minute' where link_id = $1`, [theirs]);
    expect((await claim(W1, 50, null, '30 seconds')).map((j) => j.link_id)).toEqual([theirs]);
    expect((await claim(W1, 50, user)).map((j) => j.link_id)).toEqual([fresh, old]);
    await db.pg.query(`update public.ai_jobs set leased_until = null, run_after = now() + interval '1 hour'`);
    expect(await claim(W1)).toEqual([]);
  });

  it('never claims for someone whose AI is off, even if a job slipped through', async () => {
    const user = await person();
    const id = await save(user);
    await switchAi(user, false);
    await db.pg.query(`insert into public.ai_jobs (kind, user_id, link_id, priority) values ('sort', $1, $2, 0)`, [user, id]);
    expect(await claim(W1)).toEqual([]);
    expect(await claim(W1, 50, user)).toEqual([]);
  });

  it('five failures can be retried, the sixth marks the job failed', async () => {
    const user = await person();
    const id = await save(user);
    for (let i = 1; i <= 6; i++) {
      const [job] = await claim(W1);
      expect(job).toMatchObject({ attempts: i - 1 });
      await delay(W1, [job!.id], ago(1000), true, `failure ${i}`);
      const [after] = await jobs(user);
      expect(after).toMatchObject({ attempts: i, worker: null, leased_until: null, last_error: `failure ${i}` });
      expect(after!.failed_at === null).toBe(i < 6);
    }
    expect(await claim(W1)).toEqual([]);
    await edit(user, id, `note = 'try again'`);
    expect(await claim(W1)).toMatchObject([{ link_id: id, attempts: 0, failed_at: null }]);
  });

  it('a job whose worker never comes back waits longer each time and fails at the sixth try', async () => {
    const user = await person();
    const id = await save(user);
    const waits = [30, 120, 600, 3600, 21_600];
    for (let i = 0; i < 6; i++) {
      expect(await claim(W1)).toMatchObject([{ link_id: id, attempts: i }]);
      await pass('181 seconds');
      const next = await save(user);
      // The dead job doesn't use up the only place.
      expect((await claim(W2, 1)).map((j) => j.link_id)).toEqual([next]);
      await db.pg.query('delete from public.ai_jobs where link_id = $1', [next]);
      const [job] = await jobs(user);
      expect(job).toMatchObject({ attempts: i + 1, worker: null, leased_until: null, last_error: expect.any(String) });
      if (i === 5) {
        expect(job!.failed_at).not.toBeNull();
        break;
      }
      expect(job!.failed_at).toBeNull();
      const wait = (job!.run_after.getTime() - Date.now()) / 1000;
      expect(wait).toBeGreaterThan(waits[i]! - 5);
      expect(wait).toBeLessThanOrEqual(waits[i]! * 1.2);
      await pass(`${waits[i]! * 1.2} seconds`);
    }
    await pass('1 day');
    expect(await claim(W1)).toEqual([]);
  });

  it('healthy jobs survive an outage of 18 minutes', async () => {
    const user = await person();
    for (let i = 0; i < 10; i++) await save(user);
    for (let minute = 0; minute < 18; minute++) {
      await claim(W1);
      await pass('1 minute');
    }
    expect((await jobs(user)).map((j) => [j.attempts, j.failed_at])).toEqual(new Array(10).fill([3, null]));
    await pass('10 minutes');
    expect(await claim(W1)).toHaveLength(10);
  });

  it("delaying for a limit doesn't count as a try", async () => {
    const user = await person();
    await save(user);
    const until = '2099-01-01T00:00:00.000Z';
    for (let i = 0; i < 7; i++) {
      const [job] = await claim(W1);
      await delay(W1, [job!.id], until, false);
      expect(await jobs(user)).toMatchObject([{ attempts: 0, failed_at: null, worker: null, run_after: new Date(until) }]);
      expect(await claim(W1)).toEqual([]);
      await db.pg.exec('update public.ai_jobs set run_after = now()');
    }
  });

  it("delay_user_embeds moves only that person's embed jobs, and never earlier", async () => {
    const user = await person();
    const other = await person();
    const later = '2099-01-01T00:00:00.000Z';
    const [a, b] = [await save(user, { ai_meta: META }), await save(user, { ai_meta: META })];
    const sort = await save(user);
    const theirs = await save(other, { ai_meta: META });
    await db.pg.query('update public.ai_jobs set run_after = $2 where link_id = $1', [b, later]);
    const reset = '2098-01-01T00:00:00.000Z';
    const busy = await save(user, { ai_meta: META });
    await claim(W1);
    await db.pg.query(`update public.ai_jobs set leased_until = now() - interval '1 second' where link_id = $1`, [a]);
    await db.asService(() => db.pg.query('select public.delay_user_embeds($1, $2)', [user, reset]));
    const times = new Map([...await jobs(user), ...await jobs(other)].map((j) => [j.link_id, j.run_after.toISOString()]));
    expect(times.get(a)).toBe(reset);
    // Without a lease left behind, which would count as a failed try after the reset.
    expect((await jobs(user)).find((j) => j.link_id === a)).toMatchObject({ worker: null, leased_until: null });
    // A worker is busy with this one, and has paid for it.
    expect((await jobs(user)).find((j) => j.link_id === busy)).toMatchObject({ worker: W1 });
    expect(times.get(busy)! < reset).toBe(true);
    expect(times.get(b)).toBe(later);
    expect(times.get(sort)! < reset).toBe(true);
    expect(times.get(theirs)! < reset).toBe(true);
  });
});

describe('context for sorting', () => {
  it('sort_context lists live folders by last use, with their path and newest titles', async () => {
    const user = await person();
    const other = await person();
    await db.addFolder(user, { id: user, name: 'Inbox', is_system: true });
    const food = await db.addFolder(user, { name: 'Food', created_at: '2026-01-01T00:00:00Z' });
    const pasta = await db.addFolder(user, { name: 'Pasta', parent_id: food, created_at: '2026-01-01T00:00:00Z' });
    const unused = await db.addFolder(user, { name: 'Unused', created_at: '2026-02-01T00:00:00Z' });
    const gone = await db.addFolder(user, { name: 'Gone', deleted_at: T0 });
    const orphan = await db.addFolder(user, { name: 'Orphan', parent_id: gone, created_at: '2025-01-01T00:00:00Z' });
    await db.addFolder(other, { name: 'Private' });
    // Two folders inside each other, which two offline devices can produce.
    const x = await db.addFolder(user, { name: 'X', created_at: '2024-01-02T00:00:00Z' });
    const y = await db.addFolder(user, { name: 'Y', parent_id: x, created_at: '2024-01-01T00:00:00Z' });
    await db.pg.query('update public.folders set parent_id = $2 where id = $1', [x, y]);
    for (const [title, day] of [['one', 1], ['two', 2], [null, 6], ['three', 3], ['four', 4]] as const) {
      await db.addLink(user, { folder_id: pasta, title, created_at: `2026-03-0${day}T00:00:00Z` });
    }
    await db.addLink(user, { folder_id: pasta, title: 'deleted', created_at: '2026-03-09T00:00:00Z', deleted_at: T0 });
    const { rows } = await db.asService(() => db.pg.query('select * from public.sort_context($1)', [user]));
    expect(rows).toEqual([
      { id: pasta, path: 'Food › Pasta', examples: ['four', 'three', 'two'] },
      { id: unused, path: 'Unused', examples: [] },
      { id: food, path: 'Food', examples: [] },
      { id: orphan, path: 'Orphan', examples: [] },
      { id: x, path: 'Y › X', examples: [] },
      { id: y, path: 'X › Y', examples: [] },
    ]);

    await db.pg.query(
      `insert into public.folders (id, user_id, name, created_at)
       select gen_random_uuid(), $1, 'More', '2026-02-02' from generate_series(1, 200)`, [user]);
    const many = await db.asService(() => db.pg.query<{ id: string }>('select id from public.sort_context($1)', [user]));
    expect(many.rows).toHaveLength(150);
    expect(many.rows[0]!.id).toBe(pasta);
  });

  it('sort_neighbours returns the 8 nearest filed links of that person', async () => {
    const user = await person();
    const other = await person();
    await db.addFolder(user, { id: user, name: 'Inbox', is_system: true });
    const folder = await db.addFolder(user);
    const gone = await db.addFolder(user, { deleted_at: T0 });
    const source = await db.addLink(user);
    await embed(user, source);
    const near = async (owner: string, folder_id: string, lean: number, p = {}) =>
      embed(owner, await db.addLink(owner, { folder_id, ...p }), lean);
    await near(user, user, 0.01);
    await near(user, gone, 0.01);
    await near(user, folder, 0.01, { deleted_at: T0 });
    await near(other, await db.addFolder(other), 0.01);
    for (let i = 1; i <= 9; i++) await near(user, folder, i / 10);
    const neighbours = async (id: string) =>
      (await db.asService(() =>
        db.pg.query<{ folder_id: string; similarity: number }>('select * from public.sort_neighbours($1, $2)', [user, id]))).rows;
    const rows = await neighbours(source);
    expect(rows.map((r) => r.folder_id)).toEqual(new Array(8).fill(folder));
    rows.forEach((r, i) => expect(r.similarity).toBeCloseTo(1 / Math.sqrt(1 + ((i + 1) / 10) ** 2), 3));
    expect(await neighbours(await db.addLink(user))).toEqual([]);
  });
});

describe('apply_sort', () => {
  it('refuses when the link changed, moves by exactly 1 ms otherwise, and an older offline edit still wins', async () => {
    const user = await person();
    const folder = await db.addFolder(user);
    const id = await save(user, { updated_at: T0 });
    const before = await link(id);
    expect(await applySort(user, id, { seen: '2025-12-31T23:59:59.999Z', folder, title: 'AI' })).toBe('changed');
    expect(await link(id)).toEqual(before);

    const signals = async () => (await db.pg.query(`select 1 from realtime.messages where topic = 'sync:' || $1::text`, [user])).rows.length;
    const heard = await signals();
    expect(await applySort(user, id, { folder, title: 'AI', tags: ['a', 'b'] })).toBe('applied');
    const after = await link(id);
    expect(after).toMatchObject({
      folder_id: folder, title: 'AI', title_source: 'ai', tags: ['a', 'b'], ai_meta: META, updated_at: new Date(T0_PLUS_1MS),
    });
    expect((after.synced_at as Date).getTime()).toBeGreaterThanOrEqual((before.synced_at as Date).getTime());
    expect(await signals()).toBe(heard + 1);

    // Made offline 5 ms after the save, long before the move, and pushed only now.
    await db.asUser(user, () => db.pg.query(
      `update public.links set folder_id = $2, note = 'typed offline', updated_at = $3 where id = $1`,
      [id, user, '2026-01-01T00:00:00.005Z']));
    expect(await link(id)).toMatchObject({ folder_id: user, note: 'typed offline' });
    expect(await applySort(user, id, { seen: T0_PLUS_1MS, folder })).toBe('changed');
  });

  it("can't use another person's folder, a deleted folder or a filed link", async () => {
    const user = await person();
    const other = await person();
    const folder = await db.addFolder(user);
    const id = await save(user, { updated_at: T0 });
    const filed = await save(user, { updated_at: T0, folder_id: folder });
    const before = [await link(id), await link(filed)];
    const bad = [await db.addFolder(other), await db.addFolder(user, { deleted_at: T0 }), crypto.randomUUID(), user];
    for (const target of bad) expect(await applySort(user, id, { folder: target, title: 'AI' })).toBe('changed');
    expect(await applySort(user, filed, { folder: await db.addFolder(user), title: 'AI' })).toBe('changed');
    expect([await link(id), await link(filed)]).toEqual(before);
  });

  it("answers gone for a deleted link, a missing one and another person's", async () => {
    const user = await person();
    const folder = await db.addFolder(user);
    const deleted = await save(user, { updated_at: T0, deleted_at: T0 });
    const theirs = await save(await person(), { updated_at: T0 });
    for (const id of [deleted, theirs, crypto.randomUUID()]) {
      expect(await applySort(user, id, { folder })).toBe('gone');
      expect(await applySort(user, id)).toBe('gone');
    }
    expect((await link(theirs)).ai_meta).toBeNull();
  });

  it('writes nothing once the person has switched AI off', async () => {
    const user = await person();
    const folder = await db.addFolder(user);
    const id = await save(user, { updated_at: T0 });
    await switchAi(user, false);
    expect(await applySort(user, id, { folder, title: 'AI' })).toBe('gone');
    expect(await applySort(user, id, { title: 'AI' })).toBe('gone');
    expect(await link(id)).toMatchObject({ folder_id: user, title: null, ai_meta: null, updated_at: new Date(T0) });
  });

  it('keeps a typed title and existing tags', async () => {
    const user = await person();
    const folder = await db.addFolder(user);
    const id = await save(user, { updated_at: T0, title: 'Mine', title_source: 'user', tags: ['own'] });
    expect(await applySort(user, id, { folder, title: 'AI', tags: ['ai'] })).toBe('applied');
    expect(await link(id)).toMatchObject({ folder_id: folder, title: 'Mine', title_source: 'user', tags: ['own'] });
    const bare = await save(user, { updated_at: T0 });
    expect(await applySort(user, bare, { folder, title: ' ', tags: [] })).toBe('applied');
    expect(await link(bare)).toMatchObject({ title: null, title_source: null, tags: [] });
  });

  it('without a folder writes the title, tags and result, and never moves', async () => {
    const user = await person();
    const folder = await db.addFolder(user);
    const meta = { ...META, outcome: 'suggested' };
    for (const folder_id of [user, folder]) {
      const id = await save(user, { updated_at: T0, folder_id });
      expect(await applySort(user, id, { seen: T0_PLUS_1MS, meta })).toBe('changed');
      expect(await applySort(user, id, { title: 'AI', tags: ['t'], meta })).toBe('applied');
      expect(await link(id)).toMatchObject({
        folder_id, title: 'AI', tags: ['t'], ai_meta: meta, updated_at: new Date(T0_PLUS_1MS),
      });
    }
  });

  it('leaves its own job to be finished, and has the new text embedded', async () => {
    const user = await person();
    const id = await save(user, { updated_at: T0 });
    const [job] = await claim(W1);
    expect(await applySort(user, id, { folder: await db.addFolder(user), title: 'AI' })).toBe('applied');
    await finish(W1, [job!.id]);
    expect(await brief(user)).toEqual([['embed', id, 1]]);
  });

  it("a write the account's limits refuse is an error, and nothing is written", async () => {
    const user = await person();
    const folder = await db.addFolder(user);
    const id = await save(user, { updated_at: T0 });
    await db.pg.query(
      `update public.sync_state set change_count = 50000, change_day = (now() at time zone 'UTC')::date where user_id = $1`, [user]);
    await db.pg.query(`select set_config('request.jwt.claim.sub', $1, false)`, [user]);
    try {
      await expect(applySort(user, id, { folder })).rejects.toMatchObject({ code: 'BP002' });
    } finally {
      await db.pg.query(`select set_config('request.jwt.claim.sub', '', false)`);
    }
    expect(await link(id)).toMatchObject({ folder_id: user, ai_meta: null, updated_at: new Date(T0) });
  });
});

describe('access', () => {
  it("clients can't read or call any of it", async () => {
    const user = await person();
    const id = await save(user);
    const calls = [
      'select * from public.ai_jobs',
      `insert into public.ai_jobs (kind, user_id, link_id, priority) values ('sort', '${user}', '${id}', 0)`,
      'update public.ai_jobs set priority = 0',
      'delete from public.ai_jobs',
      `select public.claim_ai_jobs('${W1}', 1)`,
      `select public.finish_ai_jobs('${W1}', '{}')`,
      `select public.delay_ai_jobs('${W1}', '{}', now(), true, null)`,
      `select public.delay_user_embeds('${user}', now())`,
      `select public.queue_sort('${user}', '{}')`,
      `select public.sort_context('${user}')`,
      `select public.sort_neighbours('${user}', '${id}')`,
      `select public.apply_sort('${user}', '${id}', now(), null, null, null, null)`,
      `select public.bp_queue_jobs('{}', '{}', '{}', false)`,
      `select public.bp_queue_arrived('{}')`,
      `select nextval('public.ai_jobs_id_seq')`,
    ];
    await db.asUser(user, async () => {
      for (const sql of calls) await expect(db.pg.query(sql), sql).rejects.toMatchObject(DENIED);
    });
    await db.pg.exec('set role anon');
    try {
      for (const sql of calls) await expect(db.pg.query(sql), sql).rejects.toMatchObject(DENIED);
    } finally {
      await db.pg.exec('reset role');
    }
    const { rows } = await db.pg.query(`select relrowsecurity as rls from pg_class where oid = 'public.ai_jobs'::regclass`);
    expect(rows).toEqual([{ rls: true }]);
  });

  it('every function pins an empty search_path, and only triggers run as the owner', async () => {
    const { rows } = await db.pg.query<{ name: string; definer: boolean; trigger: boolean; path: boolean }>(
      `select proname as name, prosecdef as definer, prorettype = 'trigger'::regtype as trigger,
         'search_path=""' = any (proconfig) as path
       from pg_proc where pronamespace = 'public'::regnamespace
         and (proname like '%ai_jobs' or proname like 'sort\\_%' or proname like 'bp\\_queue%'
           or proname in ('queue_sort', 'delay_user_embeds', 'apply_sort', 'bp_ai_switched'))`);
    expect(rows).toHaveLength(13);
    for (const f of rows) expect(f, f.name).toMatchObject({ path: true, definer: f.trigger });
  });
});

describe('speed', () => {
  it('a full library is queued, and claiming stays fast behind 100,000 jobs', async () => {
    const big = await db.addUser();
    const other = await person();
    await addMany(big, 20_000);
    let start = performance.now();
    await agree(big);
    const backfill = performance.now() - start;
    expect(await jobs(big)).toHaveLength(20_000);

    // 80,000 more, half of them waiting for a reset at the most urgent priority.
    await db.pg.query(
      `insert into public.links (id, user_id, folder_id, url, normalized_url)
       select gen_random_uuid(), $1, $1, 'https://example.com/b', 'https://example.com/b' from generate_series(1, 80000)`,
      [await db.addUser()]);
    await db.pg.query(
      `insert into public.ai_jobs (kind, user_id, link_id, priority, run_after)
       select 'sort', $1, id, case when random() < 0.5 then 0 else 1 end, now() + interval '1 day'
       from public.links where url = 'https://example.com/b'`, [big]);
    const fresh = await save(other);
    start = performance.now();
    const all = await claim(W1, 50);
    const claimAll = performance.now() - start;
    expect(all).toHaveLength(50);
    expect(all[0]!.link_id).toBe(fresh);
    const next = await save(other);
    start = performance.now();
    expect((await claim(W2, 50, other)).map((j) => j.link_id)).toEqual([next]);
    const claimOne = performance.now() - start;
    expect(backfill).toBeLessThan(8000);
    expect(claimAll).toBeLessThan(1000);
    expect(claimOne).toBeLessThan(1000);
  }, SLOW);
});
