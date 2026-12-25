import 'fake-indexeddb/auto';
import { beforeAll, describe, expect, it, vi } from 'vitest';

// In-memory stand-in for Supabase/PostgREST with the same last-write-wins
// rule as the bp_sync_row trigger (older updated_at is ignored; a newer one
// gets a fresh synced_at; an equal one keeps it).
type Row = Record<string, unknown> & { id: string };
class FakeServer {
  tables: Record<string, Map<string, Row>> = { folders: new Map(), links: new Map(), plans: new Map() };
  private tick = Date.parse('2026-01-01T00:00:00Z');
  nextSynced(): string { this.tick += 1000; return new Date(this.tick).toISOString(); }
  /** Server time passes with no writes. */
  advance(ms: number): void { this.tick += ms; }
  /** Mirrors sync_state: bumped by every accepted write. */
  changedAt: string | null = null;
  reads = { marker: 0, rpc: 0, range: 0 };
  /** One-shot callbacks, to act while a request is in flight. */
  onUpsert: (() => void) | null = null;
  onRpc: (() => void) | null = null;
  write(table: string, row: Row): void {
    const t = this.tables[table];
    const cur = t.get(row.id);
    if (cur && String(row.updated_at) < String(cur.updated_at)) return;
    const same = cur && String(row.updated_at) === String(cur.updated_at);
    const marker = this.nextSynced();
    t.set(row.id, { ...cur, ...row, synced_at: same ? cur.synced_at : marker });
    this.changedAt = marker;
  }
  /** Mirrors pull_changes(): first page of each kind at or after its cursor. */
  rpc(name: string, a: { p_folders: string | null; p_links: string | null; p_plans: string | null; p_limit: number }) {
    const hook = this.onRpc; this.onRpc = null; hook?.();
    this.reads.rpc++;
    const since: Record<string, string | null> = { folders: a.p_folders, links: a.p_links, plans: a.p_plans };
    const out: Record<string, Row[]> = {};
    for (const kind of Object.keys(this.tables)) {
      out[kind] = [...this.tables[kind].values()]
        .filter((r) => !since[kind] || String(r.synced_at) >= since[kind]!)
        .sort((x, y) => String(x.synced_at).localeCompare(String(y.synced_at)))
        .slice(0, a.p_limit);
    }
    return Promise.resolve({ data: name === 'pull_changes' ? out : null, error: null });
  }
  from(table: string) {
    const server = this;
    if (table === 'sync_state') {
      server.reads.marker++;
      const b = { select: () => b, maybeSingle: () => Promise.resolve({ data: server.changedAt ? { changed_at: server.changedAt } : null, error: null }) };
      return b;
    }
    let since: string | null = null;
    let limit = 1000;
    const builder = {
      upsert(rows: Row[]) {
        rows.forEach((r) => server.write(table, r));
        const hook = server.onUpsert; server.onUpsert = null; hook?.();
        return Promise.resolve({ error: null });
      },
      select() { return builder; },
      order() { return builder; },
      limit(n: number) { limit = n; return builder; },
      gte(_col: string, v: string) { since = v; return builder; },
      then(resolve: (v: { data: Row[]; error: null }) => void) {
        server.reads.range++;
        const data = [...server.tables[table].values()]
          .filter((r) => !since || String(r.synced_at) >= since)
          .sort((a, b) => String(a.synced_at).localeCompare(String(b.synced_at)))
          .slice(0, limit);
        resolve({ data, error: null });
      },
    };
    return builder;
  }
}
const server = new FakeServer();
vi.mock('../cloud/supabase', () => ({ getSupabase: async () => server }));

const { store } = await import('./store');
const { openLocalDb } = await import('./localStore');
const { adoptAccount, backoffDelay, fetchAccount, pollDelay, startSync, stopSync, syncNow } = await import('./sync');
const { freshInboxSnapshot } = await import('./migrate');
const { fromServer, toServer } = await import('./supabaseStore');

const USER = '99999999-9999-4999-8999-999999999999';
const LINK_ID = '11111111-1111-4111-8111-111111111111';

beforeAll(async () => {
  await store.init(await openLocalDb('sync-test'));
  await store.replaceAll(freshInboxSnapshot(1, 'guest-inbox'));
  await adoptAccount(USER, await fetchAccount());
});

const link = (p: Record<string, unknown> = {}) => ({
  id: LINK_ID, folderId: USER, url: 'https://youtu.be/abc', platform: 'YouTube' as const, title: 'Local title',
  titleSource: 'user' as const, note: null, sharedText: null, thumbnailUrl: null, tags: ['x'], status: 'unread' as const,
  openedAt: null, aiMeta: null, createdAt: 1000, updatedAt: 1000, deletedAt: null, ...p,
});

describe('sync engine', () => {
  it('an empty account gets an Inbox whose id is the user id', () => {
    expect(server.tables.folders.get(USER)?.is_system).toBe(true);
    expect(store.liveFolders().map((f) => f.id)).toEqual([USER]);
  });

  it('pushes local writes from the outbox', async () => {
    store.write('links', [link()]);
    await syncNow();
    const row = server.tables.links.get(LINK_ID)!;
    expect(row.title).toBe('Local title');
    expect(row.normalized_url).toBe('youtube.com/watch?v=abc');
    expect(await store.db.outboxAll()).toHaveLength(0);
  });

  it('pulls a newer edit made on another device', async () => {
    const cur = server.tables.links.get(LINK_ID)!;
    server.write('links', { ...cur, title: 'Edited elsewhere', updated_at: new Date(Date.now() + 60_000).toISOString() });
    await syncNow();
    expect(store.link(LINK_ID)!.title).toBe('Edited elsewhere');
  });

  it('last write wins: an older remote edit never overwrites a newer local one', async () => {
    store.patch('links', LINK_ID, { title: 'Newest local' });
    const local = store.link(LINK_ID)!;
    // Another device pushes an edit stamped before ours; the server keeps ours.
    server.write('links', { ...server.tables.links.get(LINK_ID)!, title: 'Stale', updated_at: new Date(local.updatedAt - 5).toISOString() });
    await syncNow();
    expect(store.link(LINK_ID)!.title).toBe('Newest local');
    expect(server.tables.links.get(LINK_ID)!.title).toBe('Newest local');
  });

  it('deletes are soft and sync', async () => {
    store.softDelete('links', [LINK_ID]);
    await syncNow();
    expect(server.tables.links.get(LINK_ID)!.deleted_at).not.toBeNull();
    expect(store.link(LINK_ID)).toBeUndefined();
  });

  it('re-pushes a newer local row the server missed (no outbox entry)', async () => {
    const id = '22222222-2222-4222-8222-222222222222';
    server.write('links', toServer('links', link({ id, title: 'server copy', updatedAt: 2000 }), USER) as Row);
    // A newer local version that never got queued (e.g. edited while signed out).
    store.applyRemote('links', [link({ id, title: 'local newer', updatedAt: Date.now() + 120_000 })]);
    await syncNow(); // pull notices the server copy is older and re-queues ours
    await vi.waitFor(async () => expect((await store.db.outboxAll()).some((e) => e.id === id)).toBe(true));
    await syncNow();
    expect(server.tables.links.get(id)!.title).toBe('local newer');
  });

  it('two devices converge: a device joining later sees the same data', async () => {
    const other = await fetchAccount();
    const live = other.snapshot.links.filter((l) => l.deletedAt == null).map((l) => [l.id, l.title]);
    const mine = store.liveLinks().map((l) => [l.id, l.title]);
    expect(live.sort()).toEqual(mine.sort());
  });

  it('an idle poll is one marker read: no data queries', async () => {
    await syncNow(); // settle (pushes, re-reads own writes)
    await syncNow();
    server.reads = { marker: 0, rpc: 0, range: 0 };
    await syncNow();
    expect(server.reads).toEqual({ marker: 1, rpc: 0, range: 0 });
  });

  it('a change on the server is picked up through one RPC for all kinds', async () => {
    server.reads = { marker: 0, rpc: 0, range: 0 };
    server.write('links', toServer('links', link({ id: '33333333-3333-4333-8333-333333333333', title: 'from another device', updatedAt: Date.now() }), USER) as Row);
    await syncNow();
    expect(store.link('33333333-3333-4333-8333-333333333333')!.title).toBe('from another device');
    expect(server.reads.rpc).toBe(1);
    expect(server.reads.range).toBe(0);
  });

  // Replays the TLA+ bug path (EditReachesServer): the outbox drops a newer
  // edit because its `at` came from a clock that was set back mid-upload.
  it('an edit made after the clock is set back during an upload still reaches the server', async () => {
    const id = '44444444-4444-4444-8444-444444444444';
    store.write('links', [link({ id, title: 'mine v1' })]);
    await syncNow();
    await syncNow();
    // Your other device edits the row; another row lands over 30 s later, so
    // this device's pull cursor ends up past the edited row's synced_at.
    const cur = server.tables.links.get(id)!;
    const otherAt = Date.now() + 60_000;
    server.write('links', { ...cur, title: 'from other device', updated_at: new Date(otherAt).toISOString() });
    server.advance(60_000);
    server.write('links', toServer('links', link({ id: '55555555-5555-4555-8555-555555555555', updatedAt: Date.now() }), USER) as Row);
    // You edit while that pull is in flight: the entry stays queued, the newer remote row wins locally.
    server.onRpc = () => { store.patch('links', id, { title: 'mine v2' }); };
    await syncNow();
    expect(store.link(id)!.title).toBe('from other device');
    const [entry] = (await store.db.outboxAll()).filter((e) => e.id === id);
    // Next push re-uploads that same version; meanwhile the clock is set back and you edit again.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(entry.at - 5_000);
    server.onUpsert = () => { store.patch('links', id, { title: 'mine v3' }); };
    await syncNow();
    clock.mockRestore();
    await syncNow();
    await syncNow();
    expect(store.link(id)!.title).toBe('mine v3');
    expect(server.tables.links.get(id)!.title).toBe('mine v3');
  });

  // The weekly tidy moves links on the server, stamped just after the copy it read.
  const FOLDER_ID = '66666666-6666-4666-8666-666666666666';
  const moveOnServer = (id: string) => {
    const cur = server.tables.links.get(id)!;
    server.write('links', { ...cur, folder_id: FOLDER_ID, updated_at: new Date(Date.parse(String(cur.updated_at)) + 1).toISOString() });
  };

  it('accepts an automatic move stamped 1 ms after our copy', async () => {
    const id = '77777777-7777-4777-8777-777777777777';
    store.write('links', [link({ id })]);
    await syncNow();
    moveOnServer(id);
    await syncNow();
    expect(store.link(id)!.folderId).toBe(FOLDER_ID);
  });

  it('an offline edit survives an automatic move made meanwhile', async () => {
    const id = '88888888-8888-4888-8888-888888888888';
    store.write('links', [link({ id })]);
    await syncNow();
    store.patch('links', id, { title: 'Typed offline' });
    moveOnServer(id);
    await syncNow();
    expect(server.tables.links.get(id)!.title).toBe('Typed offline');
    expect(store.link(id)!.title).toBe('Typed offline');
    expect(await store.db.outboxAll()).toHaveLength(0);
  });

  it('favorite maps both ways, and rows saved before Favorites go up as false', () => {
    expect(toServer('links', link(), USER).favorite).toBe(false);
    expect(fromServer('links', toServer('links', link({ favorite: true }), USER)).favorite).toBe(true);
  });
});

describe('poll pacing', () => {
  it('retry delays double to a 5 minute cap and are jittered within [cap/2, cap]', () => {
    expect(backoffDelay(1, () => 0)).toBe(7_500);
    expect(backoffDelay(1, () => 1)).toBe(15_000);
    expect(backoffDelay(3, () => 1)).toBe(60_000);
    expect(backoffDelay(20, () => 1)).toBe(300_000);
    expect(backoffDelay(20, () => 0)).toBe(150_000);
  });

  it('the poll stretches while idle, is capped at 10 minutes, and is jittered +-20%', () => {
    expect(pollDelay(0, () => 0.5)).toBe(90_000);
    expect(pollDelay(0, () => 0)).toBe(72_000);
    expect(pollDelay(0, () => 1)).toBe(108_000);
    expect(pollDelay(3, () => 0.5)).toBeGreaterThan(pollDelay(0, () => 0.5));
    expect(pollDelay(50, () => 1)).toBe(720_000);
  });

  it('with the push channel up, polling is just a 10 minute safety net', () => {
    expect(pollDelay(0, () => 0.5, true)).toBe(600_000);
    expect(pollDelay(0, () => 0.5, true)).toBeGreaterThan(pollDelay(0, () => 0.5));
  });
});

describe('live connection', () => {
  // A private topic is refused if the join goes out before the token is set.
  it('sets the Realtime token before joining the channel', async () => {
    const calls: string[] = [];
    const channel = { on: () => channel, subscribe: () => channel };
    Object.assign(server, {
      realtime: { setAuth: async () => { await new Promise((r) => setTimeout(r, 5)); calls.push('token set'); } },
      channel: () => { calls.push('channel'); return channel; },
      removeChannel: async () => 'ok',
    });
    startSync(USER);
    await vi.waitFor(() => expect(calls).toContain('channel'));
    expect(calls).toEqual(['token set', 'channel']);
    stopSync('signed-out');
  });
});
