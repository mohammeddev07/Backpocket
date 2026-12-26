import 'fake-indexeddb/auto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalDb } from './localStore';
import type { Kind, Link, RowByKind } from './types';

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
  /** Error code (and message, where it matters) for a batch the server would refuse; nothing in it is written. */
  refuse: ((table: string, rows: Row[]) => string | { code: string; message: string } | null) | null = null;
  upserts: Array<{ table: string; ids: string[] }> = [];
  lookups = 0;
  failLookup = false;
  asked: string[] = [];
  onLookup: (() => void) | null = null;
  lookGate: Promise<void> | null = null;
  /** Holds a refusal back until it resolves, to act while the request is in flight. */
  gate: Promise<void> | null = null;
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
    let only: string[] | null = null;
    const builder = {
      upsert(rows: Row[]) {
        server.upserts.push({ table, ids: rows.map((r) => r.id) });
        const no = server.refuse?.(table, rows);
        if (no) return (server.gate ?? Promise.resolve()).then(() => ({ error: typeof no === 'string' ? { code: no, message: 'raw database error' } : no }));
        rows.forEach((r) => server.write(table, r));
        const hook = server.onUpsert; server.onUpsert = null; hook?.();
        return Promise.resolve({ error: null });
      },
      select() { return builder; },
      order() { return builder; },
      limit(n: number) { limit = n; return builder; },
      in(_col: string, ids: string[]) { server.lookups++; server.asked.push(...ids); only = ids; server.onLookup?.(); return builder; },
      gte(_col: string, v: string) { since = v; return builder; },
      then(resolve: (v: { data: Row[]; error: null | { code: string } }) => void) {
        server.reads.range++;
        const data = [...server.tables[table].values()]
          .filter((r) => (!since || String(r.synced_at) >= since) && (!only || only.includes(r.id)))
          .sort((a, b) => String(a.synced_at).localeCompare(String(b.synced_at)))
          .slice(0, limit);
        if (only && server.failLookup) return resolve({ data: [], error: { code: '500' } });
        if (only && server.lookGate) return void server.lookGate.then(() => resolve({ data, error: null }));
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
const { adoptAccount, backoffDelay, fetchAccount, pollDelay, repairDelay, repairStranded, retrySync, serverCurrent, setSyncState, startSync, stopSync, syncNow, syncState } = await import('./sync');
const { freshInboxSnapshot } = await import('./migrate');
const { fromServer, isLimitError, toServer } = await import('./supabaseStore');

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

describe('storage limits', () => {
  const FULL = 'Your account is full. Delete some saves to make room.';
  const TOO_MANY = 'Too many changes today. Syncing will continue tomorrow.';
  const NOT_SYNCED = 'Some changes could not be synced. They are safe on this device.';
  const HOUR = 3_600_000;
  const waiting = async () => (await store.db.outboxAll()).map((e) => e.id).sort();
  const sent = () => server.upserts.flatMap((u) => u.ids);
  const known = (id: string) => server.tables.links.has(id);
  const newLinks = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => link({ id: `${prefix}-${i}` }));
  const newFolder = (id: string, p: Record<string, unknown> = {}) =>
    ({ id, parentId: null, name: 'Folder', color: '', isSystem: false, position: 1, createdAt: 1, updatedAt: 1, deletedAt: null, ...p });
  /** Like the real limit: only new rows are refused, once the table holds `room` more links than now. */
  const fullAfter = (room: number) => {
    const live = () => [...server.tables.links.values()].filter((r) => r.deleted_at == null).length;
    const cap = live() + room;
    server.refuse = (table, rows) => {
      if (table !== 'links') return null;
      const added = rows.filter((r) => !known(r.id));
      return added.length && live() + added.length > cap ? 'BP001' : null;
    };
  };

  beforeEach(async () => {
    await store.db.outboxClear();
    await store.setOwner(USER);
    startSync(USER); // forgets rows refused in the previous test
    await syncNow();
    await syncNow();
    server.upserts = [];
    server.lookups = 0;
  });
  afterEach(() => { server.refuse = null; vi.restoreAllMocks(); });

  it('shortens machine-made text the server would refuse', () => {
    const long = 'x'.repeat(6000);
    for (const titleSource of ['oembed', 'ai']) {
      const l = toServer('links', link({ title: long, titleSource, sharedText: long }), USER);
      expect([l.title, l.shared_text].map((v) => String(v).length)).toEqual([1000, 5000]);
    }
    const plan = { id: 'p', folderId: USER, title: long, summary: long, items: [], model: '', createdAt: 1, updatedAt: 1, deletedAt: null };
    const p = toServer('plans', plan, USER);
    expect([p.title, p.summary].map((v) => String(v).length)).toEqual([300, 4000]);
    expect(toServer('links', link({ title: null }), USER).title).toBeNull();
    expect(toServer('links', link({ platform: long }), USER).platform).toHaveLength(100);
    expect(toServer('plans', { ...plan, model: long }, USER).model).toHaveLength(100);
  });

  it('never shortens what a person typed', () => {
    const long = 'x'.repeat(6000);
    const tags = Array.from({ length: 60 }, (_, i) => 't' + i);
    expect(toServer('links', link({ title: long, note: long, tags }), USER)).toMatchObject({ title: long, note: long, tags });
    // Rows without a known source may have been typed.
    expect(toServer('links', link({ title: long, titleSource: null }), USER).title).toBe(long);
    expect(toServer('folders', newFolder('f', { name: long }), USER).name).toBe(long);
  });

  it('drops AI details over 8 KB, and never cuts plan items', () => {
    const meta = (output: string) => ({ source: 'server' as const, model: 'm', at: 1, output });
    expect(toServer('links', link({ aiMeta: meta('ok') }), USER).ai_meta).toEqual(meta('ok'));
    expect(toServer('links', link({ aiMeta: meta('é'.repeat(3100)) }), USER).ai_meta).toBeNull();
    const items = [{ id: 'i', text: 'x'.repeat(300_000), done: false, linkIds: [] }];
    const plan = { id: 'p', folderId: USER, title: 't', summary: '', items, model: '', createdAt: 1, updatedAt: 1, deletedAt: null };
    expect((toServer('plans', plan, USER).items as Array<{ text: string }>)[0].text).toHaveLength(300_000);
  });

  it('counts characters like Postgres and never cuts one in half', () => {
    const title = (t: string) => toServer('links', link({ title: t, titleSource: 'ai' }), USER).title;
    expect(title('😀'.repeat(1000))).toBe('😀'.repeat(1000));
    expect(title('a' + '😀'.repeat(1200))).toBe('a' + '😀'.repeat(999));
  });

  it('drops a thumbnail URL over 4000 characters instead of shortening it', () => {
    const thumb = (n: number) => toServer('links', link({ thumbnailUrl: 'u'.repeat(n) }), USER).thumbnail_url;
    expect(thumb(4000)).toBe('u'.repeat(4000));
    expect(thumb(4001)).toBeNull();
  });

  it('shortens a folder color the server would refuse', () => {
    expect(String(toServer('folders', newFolder('c', { color: 'c'.repeat(60) }), USER).color)).toHaveLength(40);
  });

  it('sends deleted rows without their text, within the column rules', () => {
    const full = link({ note: 'n', sharedText: 's', thumbnailUrl: 'u', aiMeta: { source: 'rule', model: 'm', at: 1, output: null }, deletedAt: 5 });
    expect(toServer('links', full, USER)).toMatchObject({ url: full.url, title: null, note: null, shared_text: null, thumbnail_url: null, tags: [], ai_meta: null });
    const plan = { id: 'p', folderId: USER, title: 't', summary: 's', items: [{ id: 'i', text: 'x', done: false, linkIds: [] }], model: 'm', createdAt: 1, updatedAt: 1, deletedAt: 5 };
    expect(toServer('plans', plan, USER)).toMatchObject({ title: '', summary: '', items: [] });
    expect(toServer('folders', newFolder('f', { name: 'Long name', color: '#abcdef', deletedAt: 5 }), USER)).toMatchObject({ name: 'x', color: '' });
  });

  it('keeps the full text on this device when the shortened row comes back', async () => {
    const title = 'y'.repeat(1500);
    store.write('links', [link({ id: 'long', title, titleSource: 'oembed' })]);
    await syncNow();
    startSync(USER); // pulls everything again
    await syncNow();
    expect(server.tables.links.get('long')!.title).toBe('y'.repeat(1000));
    expect(store.link('long')!.title).toBe(title);
    expect(await waiting()).toEqual([]);
  });

  it('holds typed text over a limit on this device, and the rest still syncs', async () => {
    store.write('folders', [newFolder('named')]);
    store.write('links', [link({ id: 'old-note', folderId: 'named' })]);
    await syncNow();
    const tooLong = (v: unknown, max: number) => [...String(v ?? '')].length > max;
    server.refuse = (table, rows) => (rows.some((r) => (table === 'folders'
      ? tooLong(r.name, 200)
      : tooLong(r.note, 5000) || tooLong(r.title, 1000) || (r.tags as string[]).length > 50)) ? '23514' : null);
    const note = 'n'.repeat(6240);
    store.patch('links', 'old-note', { note });
    store.patch('folders', 'named', { name: 'f'.repeat(201) });
    store.write('links', [
      link({ id: 'new-note', note }), link({ id: 'new-title', title: 't'.repeat(1001) }),
      link({ id: 'new-tags', tags: Array.from({ length: 51 }, (_, i) => 't' + i) }), link({ id: 'fine' }),
    ]);
    await syncNow();
    expect(await waiting()).toEqual(['named', 'new-note', 'new-tags', 'new-title', 'old-note']);
    expect(known('fine')).toBe(true);
    expect(syncState()).toMatchObject({ status: 'error', message: NOT_SYNCED });
    startSync(USER); // pulls everything again
    await syncNow();
    expect(store.link('old-note')!.note).toBe(note);
    expect(store.link('new-note')!.note).toBe(note);
    store.patch('links', 'old-note', { note: 'short' });
    await syncNow();
    expect(server.tables.links.get('old-note')!.note).toBe('short');
  });

  const RLS = { code: '42501', message: 'new row violates row-level security policy (USING expression) for table "links"' };
  const TAKEN = { code: '42501', message: 'You do not have access to this folder.' };
  for (const [what, error] of [
    ['half an emoji', '22P02'], ['a NUL character', '22P05'], ['a date out of range', '22009'],
    ["another account's row", RLS], ["another account's Inbox", TAKEN],
  ] as const) {
    it(`${what} (${typeof error === 'string' ? error : error.code}) holds one row, and push and pull go on`, async () => {
      server.write('links', toServer('links', link({ id: 'elsewhere', updatedAt: Date.now() }), USER) as Row);
      server.refuse = (_table, rows) => (rows.some((r) => r.id === 'bad-row') ? error : null);
      store.write('links', [link({ id: 'bad-row' }), ...newLinks('ok', 3)]);
      await syncNow();
      expect(await waiting()).toEqual(['bad-row']);
      expect(store.link('elsewhere')).toBeDefined();
      expect(syncState()).toMatchObject({ status: 'error', refused: 'invalid', message: NOT_SYNCED });
    });
  }

  it('a missing session (42501, permission denied) stays an ordinary error', async () => {
    server.refuse = () => ({ code: '42501', message: 'permission denied for table links' });
    store.write('links', newLinks('session', 3));
    await syncNow();
    expect(server.upserts).toHaveLength(1);
    expect(await waiting()).toHaveLength(3);
    expect(syncState()).toMatchObject({ status: 'error', message: 'permission denied for table links' });
    expect(syncState().refused).toBeUndefined();
  });

  it('a date that is not a date never throws, and is never sent as another time', async () => {
    const row = (p: Record<string, unknown>) => toServer('links', link({ updatedAt: 2000, ...p }), USER);
    const second = new Date(2000).toISOString();
    for (const bad of [NaN, Infinity, 1.7e18, 8.64e15, -8.64e15]) {
      expect(row({ createdAt: bad }).created_at).toBe(second); // only shown and sorted by
      // These two decide which version wins, so the server has to refuse them.
      expect(row({ updatedAt: bad }).updated_at).toBe('not a date');
      expect(row({ deletedAt: bad }).deleted_at).toBe('not a date');
    }
    store.write('links', [link({ id: 'odd-date', createdAt: 1.7e18 }), link({ id: 'by-it' })]);
    await syncNow();
    expect([known('odd-date'), known('by-it')]).toEqual([true, true]);
  });

  it('recognises the limit errors', () => {
    expect(['BP001', 'BP002', '23514'].map((code) => isLimitError({ code }))).toEqual(['rows', 'changes', null]);
    expect(isLimitError(null)).toBeNull();
  });

  it('a full account still pulls changes, keeps its outbox and explains why', async () => {
    server.write('links', toServer('links', link({ id: 'far', title: 'before', updatedAt: Date.now() }), USER) as Row);
    await syncNow();
    fullAfter(0);
    store.write('links', [link({ id: 'no-room' })]);
    const edit = (title: string, ms: number) => server.write('links', { ...server.tables.links.get('far')!, title, updated_at: new Date(Date.now() + ms).toISOString() });
    edit('after', 1000);
    await syncNow();
    expect(store.link('far')!.title).toBe('after');
    expect(await waiting()).toEqual(['no-room']);
    expect(syncState()).toMatchObject({ status: 'error', message: FULL });
    // The next poll has nothing to send, but still pulls and still explains.
    server.upserts = [];
    edit('later', 2000);
    await syncNow();
    expect(store.link('far')!.title).toBe('later');
    expect(store.link('no-room')).toBeDefined();
    expect(server.upserts).toEqual([]);
    expect(syncState()).toMatchObject({ status: 'error', message: FULL });
  });

  it('deletes go up first, so a full account can make room', async () => {
    store.write('links', [link({ id: 'old' })]);
    await syncNow();
    fullAfter(0);
    server.upserts = [];
    store.write('folders', [{ id: 'new-folder', parentId: null, name: 'New', color: '', isSystem: false, position: 1, createdAt: 1, updatedAt: 1, deletedAt: null }]);
    store.write('links', [link({ id: 'new', folderId: 'new-folder' })]);
    store.softDelete('links', ['old']);
    await syncNow();
    expect(sent()).toEqual(['old', 'new-folder', 'new']);
    expect(await waiting()).toEqual([]);
    expect(syncState().status).toBe('synced');
  });

  it('one refused new link does not hold back the other edits in its batch', async () => {
    store.write('links', newLinks('kept', 5));
    await syncNow();
    fullAfter(0);
    for (let i = 0; i < 5; i++) store.patch('links', `kept-${i}`, { title: 'edited' });
    store.write('links', [link({ id: 'refused' })]);
    await syncNow();
    for (let i = 0; i < 5; i++) expect(server.tables.links.get(`kept-${i}`)!.title).toBe('edited');
    expect(await waiting()).toEqual(['refused']);
  });

  it('fills the room that is left', async () => {
    fullAfter(7);
    store.write('links', newLinks('some', 20));
    await syncNow();
    expect(store.liveLinks().filter((l) => l.id.startsWith('some-') && known(l.id))).toHaveLength(7);
    expect(await waiting()).toHaveLength(13);
  });

  it('a full account with many new links sends few requests, then waits an hour', async () => {
    store.write('links', [link({ id: 'mine' })]);
    await syncNow();
    fullAfter(0);
    server.upserts = [];
    store.write('links', newLinks('many', 450));
    store.patch('links', 'mine', { title: 'still syncs' }); // last in line
    await syncNow();
    expect(server.tables.links.get('mine')!.title).toBe('still syncs');
    expect(await waiting()).toHaveLength(450);
    expect(server.upserts.length + server.lookups).toBeLessThan(20);

    server.upserts = [];
    server.lookups = 0;
    await syncNow();
    expect(server.upserts.length + server.lookups).toBe(0);

    // Another edit goes up on its own, without dragging the refused rows along.
    store.patch('links', 'mine', { title: 'again' });
    await syncNow();
    expect(sent()).toEqual(['mine']);

    server.upserts = [];
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + HOUR + 1000);
    await syncNow();
    expect(server.upserts.length).toBeGreaterThan(0);
    expect(server.upserts.length + server.lookups).toBeLessThan(20);
  });

  it('deleting something lets the refused links try again right away', async () => {
    store.write('links', [link({ id: 'spare' })]);
    await syncNow();
    fullAfter(0);
    store.write('links', [link({ id: 'hopeful' })]);
    await syncNow();
    expect(await waiting()).toEqual(['hopeful']);
    store.softDelete('links', ['spare']);
    await syncNow();
    expect(known('hopeful')).toBe(true);
    expect(await waiting()).toEqual([]);
    expect(syncState().status).toBe('synced');
  });

  /** Like the real size limit: refuses a batch that grows the account's text past `room` more than now. */
  const sizeLimit = (room: number) => {
    const size = (r?: Row) => (r ? [r.url, r.title, r.note, r.shared_text].join('').length : 0);
    const total = () => [...server.tables.links.values()].reduce((n, r) => n + size(r), 0);
    const cap = total() + room;
    server.refuse = (table, rows) => {
      if (table !== 'links') return null;
      const growth = rows.reduce((n, r) => n + size(r) - size(server.tables.links.get(r.id)), 0);
      return growth > 0 && total() + growth > cap ? 'BP001' : null;
    };
  };

  it('an edit refused for its size holds back neither other edits nor new links', async () => {
    store.write('links', newLinks('text', 6));
    await syncNow();
    sizeLimit(60);
    store.patch('links', 'text-0', { title: 'g'.repeat(500) });
    for (let i = 1; i < 6; i++) store.patch('links', `text-${i}`, { title: 'short' });
    store.write('links', [link({ id: 'small-new' })]);
    await syncNow();
    expect(await waiting()).toEqual(['text-0']);
    expect(server.tables.links.get('text-5')!.title).toBe('short');
    expect(known('small-new')).toBe(true);
    expect(syncState()).toMatchObject({ status: 'error', message: FULL });

    server.upserts = [];
    await syncNow();
    expect(server.upserts).toEqual([]);
    store.patch('links', 'text-0', { title: 'fits' });
    await syncNow();
    expect(await waiting()).toEqual([]);
    expect(syncState().status).toBe('synced');
  });

  it('a new link that is too big does not keep smaller ones out', async () => {
    sizeLimit(200);
    store.write('links', [link({ id: 'a-big', title: 'b'.repeat(500) }), ...newLinks('b-small', 5)]);
    await syncNow();
    expect(await waiting()).toEqual(['a-big']);
  });

  it('a refused edit can be deleted on a full account, and Undo brings the full text back', async () => {
    store.write('links', [link({ id: 'grown' })]);
    await syncNow();
    sizeLimit(0);
    store.patch('links', 'grown', { note: 'n'.repeat(500) });
    await syncNow();
    expect(await waiting()).toEqual(['grown']);
    store.softDelete('links', ['grown']);
    await syncNow();
    expect(server.tables.links.get('grown')!.deleted_at).not.toBeNull();
    expect(await waiting()).toEqual([]);
    expect(syncState().status).toBe('synced');
    server.refuse = null;
    store.restore('links', ['grown']);
    await syncNow();
    expect(server.tables.links.get('grown')).toMatchObject({ deleted_at: null, title: 'Local title', note: 'n'.repeat(500) });
  });

  it('deleting a refused new link forgets it, and Undo queues it again', async () => {
    server.refuse = (table, rows) => (table === 'links' && rows.some((r) => !known(r.id)) ? 'BP001' : null);
    store.write('links', [link({ id: 'never', note: 'keep me' })]);
    await syncNow();
    expect(await waiting()).toEqual(['never']);
    store.softDelete('links', ['never']);
    await syncNow();
    expect(await waiting()).toEqual([]);
    expect(known('never')).toBe(false);
    expect(syncState().status).toBe('synced');
    server.refuse = null;
    store.restore('links', ['never']);
    await syncNow();
    expect(server.tables.links.get('never')).toMatchObject({ deleted_at: null, note: 'keep me' });
  });

  it('a delete from another device keeps the text here, so Undo of the same delete still has it', async () => {
    store.write('links', [link({ id: 'twice', note: 'mine' })]);
    await syncNow();
    store.softDelete('links', ['twice']);
    await syncNow();
    const at = new Date(Date.now() + 1000).toISOString();
    server.write('links', { ...server.tables.links.get('twice')!, title: null, note: null, deleted_at: at, updated_at: at });
    await syncNow();
    store.restore('links', ['twice']);
    expect(store.link('twice')).toMatchObject({ title: 'Local title', note: 'mine' });
  });

  it('links wait for a new folder that fails a check', async () => {
    server.refuse = (table, rows) => (table === 'folders' && rows.some((r) => r.id === 'odd') ? '23514' : null);
    store.write('folders', [newFolder('odd')]);
    store.write('links', [link({ id: 'in-odd', folderId: 'odd' })]);
    await syncNow();
    expect(await waiting()).toEqual(['in-odd', 'odd']);
  });

  it('links wait for new folders the sync did not get to', async () => {
    server.refuse = (table) => (table === 'folders' ? '23514' : null);
    const ids = Array.from({ length: 120 }, (_, i) => `f-${i}`);
    store.write('folders', ids.map((id) => newFolder(id)));
    store.write('links', ids.map((id) => link({ id: 'in-' + id, folderId: id })));
    await syncNow();
    expect(server.upserts.some((u) => u.table === 'links')).toBe(false);
    expect(await waiting()).toHaveLength(240);
  });

  it('new folders go up parent first, and a child waits for its refused parent', async () => {
    // Room for one more folder: the parent takes it, though the child is smaller and comes first.
    const cap = server.tables.folders.size + 1;
    server.refuse = (table, rows) => (table === 'folders' && server.tables.folders.size + rows.filter((r) => !server.tables.folders.has(r.id)).length > cap ? 'BP001' : null);
    store.write('folders', [newFolder('a-child', { parentId: 'parent', name: 'c' }), newFolder('parent', { name: 'A much longer parent name' })]);
    store.write('links', [link({ id: 'deep', folderId: 'a-child' })]);
    await syncNow();
    expect(server.tables.folders.has('parent')).toBe(true);
    expect(await waiting()).toEqual(['a-child', 'deep']);

    server.upserts = [];
    server.refuse = (table, rows) => (table === 'folders' && rows.some((r) => r.id === 'top') ? 'BP001' : null);
    store.write('folders', [newFolder('b-kid', { parentId: 'top' }), newFolder('top')]);
    store.write('links', [link({ id: 'deeper', folderId: 'b-kid' })]);
    await syncNow();
    expect(server.tables.folders.has('b-kid')).toBe(false);
    expect(sent()).not.toContain('deeper');
    // Deleting inside a refused folder is not held back.
    store.softDelete('links', ['deeper']);
    server.upserts = [];
    await syncNow();
    expect(sent()).toContain('deeper');
  });

  it('a folder the server has keeps syncing its links while its move into a refused folder waits', async () => {
    store.write('folders', [newFolder('settled')]);
    store.write('links', [link({ id: 'in-settled', folderId: 'settled' })]);
    await syncNow();
    server.refuse = (table, rows) => (table === 'folders' && rows.some((r) => r.id === 'no-space') ? 'BP001' : null);
    store.write('folders', [newFolder('no-space')]);
    store.patch('folders', 'settled', { parentId: 'no-space' });
    store.patch('links', 'in-settled', { title: 'edited' });
    store.write('links', [link({ id: 'added', folderId: 'settled' })]);
    await syncNow();
    expect(server.tables.links.get('in-settled')!.title).toBe('edited');
    expect(known('added')).toBe(true);
    expect(server.tables.folders.get('settled')!.parent_id).toBeNull();
    expect(await waiting()).toEqual(['no-space', 'settled']);
  });

  it('asks the server again before forgetting a delete', async () => {
    fullAfter(0);
    store.write('links', [link({ id: 'other-tab' })]);
    await syncNow();
    expect(await waiting()).toEqual(['other-tab']);
    // Another tab gets it through after this one was told the server lacks it.
    server.write('links', toServer('links', store.link('other-tab')!, USER) as Row);
    store.softDelete('links', ['other-tab']);
    await syncNow();
    expect(server.tables.links.get('other-tab')!.deleted_at).not.toBeNull();
  });

  it('a refused edit replaced by a newer version from another device stops being reported', async () => {
    store.write('links', [link({ id: 'replaced' })]);
    await syncNow();
    server.refuse = (_table, rows) => (rows.some((r) => r.title === 'refused') ? 'BP001' : null);
    store.patch('links', 'replaced', { title: 'refused' });
    await syncNow();
    server.write('links', { ...server.tables.links.get('replaced')!, title: 'newer', updated_at: new Date(Date.now() + 5000).toISOString() });
    await syncNow();
    await syncNow();
    expect(store.link('replaced')!.title).toBe('newer');
    expect(await waiting()).toEqual([]);
    expect(syncState().status).toBe('synced');
  });

  it('an account switch during a refused request leaves nothing behind', async () => {
    server.refuse = () => 'BP002';
    let open = () => {};
    server.gate = new Promise((done) => { open = done; });
    store.write('links', [link({ id: 'theirs' })]);
    const run = syncNow();
    await vi.waitFor(() => expect(server.upserts).toHaveLength(1));
    server.refuse = null;
    await store.setOwner('another-user');
    startSync('another-user');
    setSyncState({ status: 'syncing', message: 'Connecting' });
    open();
    await run;
    server.gate = null;
    expect(syncState()).toMatchObject({ status: 'syncing', message: 'Connecting' });
    await syncNow();
    expect(await waiting()).toEqual([]); // no pause carried over
    expect(syncState().status).toBe('synced');
  });

  it('rows left over at the split cap wait a little, not until every edit', async () => {
    server.refuse = (_table, rows) => (rows.some((r) => r.id.startsWith('left')) ? '23514' : null);
    store.write('links', newLinks('left', 200));
    await syncNow();
    server.upserts = [];
    store.write('links', [link({ id: 'other' })]);
    await syncNow();
    expect(sent()).toEqual(['other']);
    server.upserts = [];
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    await syncNow();
    expect(server.upserts.length).toBeGreaterThan(0);
  });

  it('a refused edit to a folder the server has does not hold its links back', async () => {
    const folder = { id: 'mine-too', parentId: null, name: 'Mine', color: '', isSystem: false, position: 1, createdAt: 1, updatedAt: 1, deletedAt: null };
    store.write('folders', [folder]);
    await syncNow();
    server.refuse = (table) => (table === 'folders' ? 'BP001' : null);
    store.patch('folders', 'mine-too', { name: 'Longer name' });
    store.write('links', [link({ id: 'in-mine', folderId: 'mine-too' })]);
    await syncNow();
    expect(await waiting()).toEqual(['mine-too']);
  });

  for (const code of ['BP001', '23514']) {
    it(`many edits refused with ${code} send a bounded number of requests, and good ones still get through`, async () => {
      store.write('links', newLinks(code, 200));
      await syncNow();
      server.refuse = (_table, rows) => (rows.some((r) => r.title === 'refused') ? code : null);
      for (let i = 0; i < 200; i++) store.patch('links', `${code}-${i}`, { title: i % 4 === 3 ? 'fine' : 'refused' });
      const start = Date.now();
      const clock = vi.spyOn(Date, 'now');
      for (let run = 0; run < 12; run++) {
        clock.mockReturnValue(start + run * 90_000); // the normal poll
        server.upserts = [];
        server.lookups = 0;
        await syncNow();
        expect(server.upserts.length + server.lookups).toBeLessThan(100);
      }
      expect(await waiting()).toHaveLength(150);
      expect(server.upserts).toEqual([]);
    });
  }

  it('Retry sends the refused rows once more, then automatic syncs hold them again', async () => {
    fullAfter(0);
    store.write('links', [link({ id: 'again' })]);
    await syncNow();
    server.upserts = [];
    await syncNow();
    expect(sent()).toEqual([]);
    retrySync();
    await syncNow();
    expect(sent()).toEqual(['again']);
    await syncNow();
    expect(sent()).toEqual(['again']);
    server.refuse = null;
    retrySync();
    await syncNow();
    expect(await waiting()).toEqual([]);
  });

  it('embedding goes on while rows are refused, but not past the day limit', async () => {
    for (const [code, embeds] of [['BP001', true], ['23514', true], ['BP002', false]] as const) {
      server.refuse = () => code;
      store.write('links', [link({ id: 'embed' })]);
      await syncNow();
      expect(serverCurrent(syncState())).toBe(embeds);
    }
    server.refuse = null;
    retrySync();
    await syncNow();
    expect(serverCurrent(syncState())).toBe(true);
    setSyncState({ status: 'offline' });
    expect(serverCurrent(syncState())).toBe(false);
  });

  it('Retry also tries once after the day limit', async () => {
    server.refuse = () => 'BP002';
    store.write('links', [link({ id: 'today' })]);
    await syncNow();
    retrySync();
    await syncNow();
    await syncNow();
    expect(server.upserts).toHaveLength(2);
    // Once a retry is accepted, later edits go up as usual.
    server.refuse = null;
    retrySync();
    await syncNow();
    store.patch('links', 'today', { title: 'later edit' });
    await syncNow();
    expect(await waiting()).toEqual([]);
  });

  it('flags a sync that worked except for refused rows, and nothing else', async () => {
    fullAfter(0);
    store.write('links', [link({ id: 'flagged' })]);
    await syncNow();
    expect(syncState()).toMatchObject({ status: 'error', refused: 'rows' });
    setSyncState({ status: 'offline' });
    expect(syncState().refused).toBeUndefined();
    server.refuse = () => '500';
    retrySync();
    await syncNow();
    expect(syncState().status).toBe('error');
    expect(syncState().refused).toBeUndefined();
    server.refuse = null;
    retrySync();
    await syncNow();
    expect(syncState().status).toBe('synced');
    expect(syncState().refused).toBeUndefined();
  });

  it('a row that fails a check is isolated, and goes up once it is fixed', async () => {
    server.refuse = (_table, rows) => (rows.some((r) => String(r.url).length > 4000) ? '23514' : null);
    store.write('links', [...newLinks('good', 9), link({ id: 'bad', url: 'https://a.test/' + 'x'.repeat(4000) })]);
    await syncNow();
    expect(await waiting()).toEqual(['bad']);
    expect(syncState()).toMatchObject({ status: 'error', message: NOT_SYNCED });
    server.upserts = [];
    await syncNow();
    expect(server.upserts).toEqual([]);
    store.patch('links', 'bad', { url: 'https://a.test/' });
    await syncNow();
    expect(known('bad')).toBe(true);
    expect(syncState().status).toBe('synced');
  });

  it('an edit made while its refused batch is being split still reaches the server', async () => {
    fullAfter(1);
    store.write('links', newLinks('busy', 2));
    server.onUpsert = () => { store.patch('links', 'busy-0', { title: 'edited meanwhile' }); };
    await syncNow();
    expect(await waiting()).toEqual(['busy-0', 'busy-1']);
    await syncNow();
    expect(server.tables.links.get('busy-0')!.title).toBe('edited meanwhile');
    expect(await waiting()).toEqual(['busy-1']);
  });

  it('links wait for a new folder that was refused, so none points at an unknown folder', async () => {
    const folder = { id: 'extra', parentId: null, name: 'Extra', color: '', isSystem: false, position: 1, createdAt: 1, updatedAt: 1, deletedAt: null };
    server.refuse = (table, rows) => (table === 'folders' && rows.some((r) => r.id === 'extra') ? 'BP001' : null);
    store.write('folders', [folder]);
    store.write('links', [link({ id: 'inside', folderId: 'extra' }), link({ id: 'outside' })]);
    await syncNow();
    expect(await waiting()).toEqual(['extra', 'inside']);
    expect(known('outside')).toBe(true);
    server.upserts = [];
    await syncNow();
    expect(server.upserts).toEqual([]);
    expect(syncState()).toMatchObject({ status: 'error', message: FULL });
    server.refuse = null;
    store.patch('folders', 'extra', { name: 'Extra again' });
    await syncNow();
    expect(await waiting()).toEqual([]);
    expect(server.tables.links.get('inside')!.folder_id).toBe('extra');
  });

  it('a day limit retries later instead of every few seconds', async () => {
    server.refuse = () => 'BP002';
    store.write('links', newLinks('day', 10));
    await syncNow();
    expect(server.upserts).toHaveLength(1); // no splitting
    expect(await waiting()).toHaveLength(10);
    expect(syncState()).toMatchObject({ status: 'error', message: TOO_MANY });

    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start + HOUR - 5000);
    store.patch('links', 'day-0', { title: 'one more' });
    await syncNow();
    expect(server.upserts).toHaveLength(1);
    expect(syncState()).toMatchObject({ status: 'error', message: TOO_MANY });

    server.refuse = null;
    clock.mockReturnValue(start + HOUR + 5000);
    await syncNow();
    expect(await waiting()).toEqual([]);
    expect(syncState().status).toBe('synced');
  });

  it('an ordinary error keeps the outbox and backs off as before', async () => {
    server.refuse = () => '500';
    store.write('links', newLinks('later', 3));
    await syncNow();
    expect(server.upserts).toHaveLength(1);
    expect(await waiting()).toHaveLength(3);
    expect(syncState()).toMatchObject({ status: 'error', message: 'raw database error' });
  });

  it('a refused first upload fails as a whole with a friendly message', async () => {
    const account = await fetchAccount();
    const before = store.snapshot(true);
    const upload = { folders: [], links: [link({ id: 'guest' })], plans: [] };
    const merged = { ...account.snapshot, links: [...account.snapshot.links, ...upload.links] };
    for (const [code, message] of [['BP001', FULL], ['BP002', TOO_MANY], ['23514', NOT_SYNCED]]) {
      server.refuse = () => code;
      await expect(adoptAccount(USER, account, { merged, upload, addedLinks: 1, skippedDuplicates: 0 })).rejects.toThrow(message);
    }
    expect(store.snapshot(true)).toEqual(before);
  });
});

describe('a pull still running at sign-out', () => {
  it('stores nothing from the old account', async () => {
    startSync(USER);
    await syncNow();
    server.write('links', toServer('links', link({ id: 'too-late', updatedAt: Date.now() }), USER) as Row);
    server.onRpc = () => stopSync('signed-out');
    await syncNow();
    expect(store.link('too-late')).toBeUndefined();
    expect(syncState().status).toBe('signed-out');
  });
});

describe('a push still running at sign-out', () => {
  it('leaves the outbox alone, which may hold the next account\'s edits', async () => {
    startSync(USER);
    await syncNow();
    await store.db.putRows(USER, 'links', [], [{ key: 'links:next-edit', kind: 'links', id: 'next-edit', at: 1 }]);
    const read = store.db.outboxRows;
    const spy = vi.spyOn(store.db, 'outboxRows').mockImplementationOnce(async (key) => {
      const all = await read(key);
      stopSync('signed-out');
      return all;
    });
    await syncNow();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
    expect((await store.db.outboxAll()).map((e) => e.id)).toEqual(['next-edit']);
    await store.db.outboxClear();
  });
});

describe('two tabs on one account', () => {
  let tabB: LocalDb;
  /** Tab B writes a row and queues it, as its store would. */
  const inTabB = <K extends Kind>(kind: K, ...rows: RowByKind[K][]) =>
    tabB.putRows(USER, kind, rows, rows.map((r) => ({ key: kind + ':' + r.id, kind, id: r.id, at: r.updatedAt })));
  const waiting = async () => (await tabB.outboxAll()).map((e) => e.id).sort();
  const onServer = (id: string) => server.tables.links.get(id);

  beforeEach(async () => {
    tabB = await openLocalDb('sync-test');
    await tabB.outboxClear();
    startSync(USER);
    await syncNow();
    await syncNow();
    server.upserts = [];
  });

  it('a link just saved in the other tab goes up, and shows here', async () => {
    await inTabB('links', link({ id: 'b-new', title: 'Saved in B', updatedAt: Date.now() }));
    await syncNow();
    expect(onServer('b-new')?.title).toBe('Saved in B');
    expect(store.link('b-new')?.title).toBe('Saved in B');
    expect(await waiting()).toEqual([]);
  });

  it('new nested folders from the other tab go up parent first, then what is in them', async () => {
    const folder = (id: string, parentId: string | null) => ({ id, parentId, name: id, color: '', isSystem: false, position: 1, createdAt: 1, updatedAt: Date.now(), deletedAt: null });
    await inTabB('folders', folder('b-a-child', 'b-parent'), folder('b-parent', null));
    await inTabB('links', link({ id: 'b-inside', folderId: 'b-a-child', updatedAt: Date.now() }));
    await syncNow();
    expect(server.upserts.map((u) => u.ids)).toEqual([['b-parent'], ['b-a-child'], ['b-inside']]);
  });

  it('a newer edit from the other tab goes up instead of the older copy here', async () => {
    const [mine] = store.write('links', [link({ id: 'b-edit', title: 'old' })]);
    await syncNow();
    await inTabB('links', { ...mine!, title: 'Edited in B', updatedAt: mine!.updatedAt + 5 });
    await syncNow();
    expect(onServer('b-edit')?.title).toBe('Edited in B');
    expect(store.link('b-edit')?.title).toBe('Edited in B');
    expect(await waiting()).toEqual([]);
  });

  it('a delete in the other tab goes up', async () => {
    const [mine] = store.write('links', [link({ id: 'b-delete' })]);
    await syncNow();
    await inTabB('links', { ...mine!, deletedAt: mine!.updatedAt + 5, updatedAt: mine!.updatedAt + 5 });
    await syncNow();
    expect(onServer('b-delete')?.deleted_at).toBeTruthy();
    expect(store.link('b-delete')).toBeUndefined();
    expect(await waiting()).toEqual([]);
  });

  it('an entry the other tab rewrites during the push stays, and goes up next', async () => {
    const [mine] = store.write('links', [link({ id: 'b-during', title: 'first' })]);
    let written: Promise<unknown> | undefined;
    server.onUpsert = () => { written = inTabB('links', { ...mine!, title: 'second', updatedAt: mine!.updatedAt + 5 }); };
    await syncNow();
    await written;
    expect(await waiting()).toEqual(['b-during']);
    await syncNow();
    expect(onServer('b-during')?.title).toBe('second');
    expect(await waiting()).toEqual([]);
  });

  it('an entry for a row that exists nowhere is dropped, unless its row turns up meanwhile', async () => {
    const entry = (id: string) => ({ key: 'links:' + id, kind: 'links' as const, id, at: 1 });
    await tabB.putRows(USER, 'links', [], [entry('nowhere'), entry('late')]);
    const remove = store.db.outboxRemove;
    const spy = vi.spyOn(store.db, 'outboxRemove').mockImplementationOnce(async (entries) => {
      await inTabB('links', link({ id: 'late', updatedAt: Date.now() }));
      return remove(entries);
    });
    await syncNow();
    spy.mockRestore();
    expect(await waiting()).toEqual(['late']);
    await syncNow();
    expect(onServer('nowhere')).toBeUndefined();
    expect(onServer('late')).toBeDefined();
  });

  it('a pull does not overwrite a newer edit the other tab stored', async () => {
    const [mine] = store.write('links', [link({ id: 'b-race', title: 'v1' })]);
    await syncNow();
    await syncNow();
    server.write('links', toServer('links', { ...mine!, title: 'phone', updatedAt: mine!.updatedAt + 2000 }, USER) as Row);
    let written: Promise<unknown> | undefined;
    server.onRpc = () => { written = inTabB('links', { ...mine!, title: 'Edited in B', updatedAt: mine!.updatedAt + 5000 }); };
    await syncNow();
    await written;
    expect((await tabB.loadSnapshot()).links.find((l) => l.id === 'b-race')?.title).toBe('Edited in B');
    await vi.waitFor(() => expect(store.link('b-race')?.title).toBe('Edited in B'));
    await syncNow();
    expect(onServer('b-race')?.title).toBe('Edited in B');
  });

  it('nor while the daily change limit pauses uploads', async () => {
    const [mine] = store.write('links', [link({ id: 'b-paused', title: 'v1' })]);
    await syncNow();
    await syncNow();
    server.refuse = () => 'BP002';
    store.write('links', [link({ id: 'filler' })]);
    await syncNow();
    await inTabB('links', { ...mine!, title: 'Edited in B', updatedAt: mine!.updatedAt + 5000 });
    server.write('links', toServer('links', { ...mine!, title: 'phone', updatedAt: mine!.updatedAt + 2000 }, USER) as Row);
    await syncNow();
    expect((await tabB.loadSnapshot()).links.find((l) => l.id === 'b-paused')?.title).toBe('Edited in B');
    await vi.waitFor(() => expect(store.link('b-paused')?.title).toBe('Edited in B'));
    server.refuse = null;
    startSync(USER);
    await syncNow();
    expect(onServer('b-paused')?.title).toBe('Edited in B');
  });

  it('a second Inbox the server refuses does not stop other saves', async () => {
    server.refuse = (_table, rows) => (rows.some((r) => r.id === 'second-inbox') ? { code: '23505', message: 'duplicate key value violates unique constraint "folders_one_inbox"' } : null);
    store.write('folders', [{ id: 'second-inbox', parentId: null, name: 'Inbox', color: '', isSystem: true, position: 0, createdAt: 1, updatedAt: 1, deletedAt: null }]);
    store.write('links', [link({ id: 'after-inbox' })]);
    await syncNow();
    expect(onServer('after-inbox')).toBeDefined();
    expect(syncState()).toMatchObject({ status: 'error', refused: 'invalid' });
    server.refuse = null;
  });

  it('sends nothing once another tab gave this device to another account', async () => {
    await tabB.setMeta('linkedUserId', 'someone-else');
    await tabB.putRows('someone-else', 'links', [link({ id: 'not-yours' })], [{ key: 'links:not-yours', kind: 'links', id: 'not-yours', at: 1000 }]);
    const moved = vi.fn();
    store.onAccountMoved = moved;
    await syncNow();
    store.onAccountMoved = () => {};
    expect(moved).toHaveBeenCalledWith(null);
    expect(syncState().message).toBeUndefined();
    await tabB.setMeta('linkedUserId', USER);
    expect(server.upserts).toEqual([]);
    expect(store.link('not-yours')).toBeUndefined();
    expect(await waiting()).toEqual(['not-yours']);
    await tabB.outboxClear();
  });
});

describe('repairing what an older version left behind', () => {
  const REPAIR = 'strandedRepair:' + USER;
  const queued = async () => (await store.db.outboxAll()).map((e) => e.id).sort();
  /** Puts rows in the database that this tab may not know about, unqueued. */
  const strand = (...rows: Link[]) => store.db.putRows(USER, 'links', rows);
  const onServerToo = (id: string, p: Record<string, unknown> = {}) =>
    server.tables.links.set(id, { ...toServer('links', link({ id, updatedAt: 2000, ...p }), USER), synced_at: '2020-01-01T00:00:00Z' } as unknown as Row);

  beforeEach(async () => {
    stopSync('signed-out');
    await adoptAccount(USER, await fetchAccount());
    await syncNow();
    server.asked = [];
    await store.db.setMeta(REPAIR, null);
  });
  afterEach(() => { server.failLookup = false; server.lookGate = null; server.onLookup = null; });

  it('waits a random 1 to 5 minutes, and never runs on a device that just downloaded the account', async () => {
    expect([repairDelay(() => 0), repairDelay(() => 1)]).toEqual([60_000, 300_000]);
    await syncNow();
    expect(server.asked).toEqual([]);
    await adoptAccount(USER, await fetchAccount());
    await strand(link({ id: 'after-adopt', updatedAt: 2000 }));
    await repairStranded();
    expect(server.asked).toEqual([]);
  });

  it('keeps its due time across starts, so short sessions still reach it', async () => {
    const due = async () => (await store.db.getMeta<{ due: number }>(REPAIR))?.due;
    const before = Date.now();
    startSync(USER);
    await vi.waitFor(async () => expect(await due()).toBeGreaterThanOrEqual(before + 60_000));
    const first = await due();
    const timers = vi.spyOn(globalThis, 'setTimeout');
    startSync(USER);
    await vi.waitFor(() => expect(timers.mock.calls.some(([, ms]) => ms! > 50_000 && ms! <= first! - before)).toBe(true));
    expect(await due()).toBe(first);
    await store.db.setMeta(REPAIR, { kind: 1, after: 'x', due: 1 });
    timers.mockClear();
    startSync(USER);
    await vi.waitFor(() => expect(timers.mock.calls.some(([, ms]) => ms === 10_000)).toBe(true));
    expect(await store.db.getMeta(REPAIR)).toEqual({ kind: 1, after: 'x', due: 1 });
    timers.mockRestore();
    stopSync('signed-out');
  });

  it('queues live saves the server never got, read from the database, but no deleted ones or system folders', async () => {
    onServerToo('gone-elsewhere', { deletedAt: 3000 });
    await strand(link({ id: 'stranded', updatedAt: 2000 }), link({ id: 'gone-elsewhere', updatedAt: 2000 }), link({ id: 'deleted-here', updatedAt: 2000, deletedAt: 2000 }));
    await store.db.putRows(USER, 'folders', [{ id: 'old-inbox', parentId: null, name: 'Inbox', color: '', isSystem: true, position: 0, createdAt: 1, updatedAt: 2000, deletedAt: null }]);
    expect(store.link('stranded')).toBeUndefined();
    await repairStranded();
    expect(await queued()).toEqual(['stranded']);
    await syncNow();
    expect(server.tables.links.get('stranded')).toBeDefined();
    expect(server.tables.links.get('gone-elsewhere')?.deleted_at).toBeTruthy();
    // Once is enough.
    await strand(link({ id: 'later', updatedAt: Date.now() }));
    server.asked = [];
    await repairStranded();
    expect(server.asked).toEqual([]);
  });

  it('goes on where it stopped after a failure, which nobody sees', async () => {
    const rows = Array.from({ length: 250 }, (_, i) => link({ id: 'zz' + String(i).padStart(3, '0'), updatedAt: 2000 }));
    rows.forEach((r) => onServerToo(r.id));
    await strand(...rows);
    server.onLookup = () => { if (server.asked.includes('zz150')) server.failLookup = true; };
    const before = syncState();
    await repairStranded();
    expect(syncState()).toBe(before);
    server.onLookup = null;
    server.failLookup = false;
    server.asked = [];
    await repairStranded();
    expect(server.asked).not.toContain('zz000');
    expect(server.asked).toContain('zz249');
  });

  it('saves go on syncing meanwhile, and an edit made meanwhile keeps its own place in the queue', async () => {
    await strand(link({ id: 'edited', updatedAt: 2000 }));
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    server.onLookup = () => { if (server.asked.includes('edited')) server.lookGate = gate; };
    const repair = repairStranded();
    await vi.waitFor(() => expect(server.asked).toContain('edited'));
    store.write('links', [link({ id: 'saved-meanwhile' })]);
    await syncNow();
    expect(server.tables.links.get('saved-meanwhile')).toBeDefined();
    expect(syncState().status).toBe('synced');
    await store.db.putRows(USER, 'links', [link({ id: 'edited', title: 'newer', updatedAt: 9000 })], [{ key: 'links:edited', kind: 'links', id: 'edited', at: 9000 }]);
    open();
    await repair;
    expect((await store.db.outboxAll()).filter((e) => e.id === 'edited').map((e) => e.at)).toEqual([9000]);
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
