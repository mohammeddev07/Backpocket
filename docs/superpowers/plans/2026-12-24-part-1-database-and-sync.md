# Part 1: Database and Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make sync and search cost depend on one user's own data, with far fewer database writes and realtime connections, and stop any one account from filling the database.

**Architecture:** One new SQL migration removes unneeded indexes and replaces per-row change signals with one signal per write, sent over private Realtime Broadcast. The app listens on that channel only while visible. SQL is tested for real in Vitest using PGlite (Postgres compiled to WebAssembly), so Docker isn't needed.

**Tech Stack:** Postgres 17 + pgvector, Supabase Realtime, TypeScript, Vitest, PGlite.

**Spec:** `docs/superpowers/specs/2026-12-24-scalable-ai-backend-design.md` (Part 1)

## Global Constraints

- Never deploy: no `supabase db push`, no `functions deploy`, no push to `release`. Hand the owner the commands.
- SQL functions set `search_path = ''` and qualify every name, including `operator(extensions.<=>)`.
- `security definer` only for triggers writing rows clients may not.
- Old cached app versions must keep syncing: `sync_state` stays in the `supabase_realtime` publication.
- The only new packages are dev dependencies: `@electric-sql/pglite` and `@electric-sql/pglite-pgvector`.
- Limits, exactly: 10,000 live links, 500 live folders and 200 live plans per user, twice that counting deleted rows, and 50,000 changed rows per user per UTC day.
- User-facing copy has no em or en dashes.
- Node 22. `npm test` and `npm run typecheck` pass after every task.
- Comments only for a non-obvious "why".

## Review Focus

1. The new app runs before the migration is applied: the channel is refused and polling carries on. (Task 4)
2. The tab is hidden, then shown again after more than 5 minutes: it reconnects and pulls once. (Task 4)
3. The user signs out or switches account while hidden: the old account's channel never comes back. (Task 4)
4. One push both inserts new links and updates existing ones: the account is signalled, with no error. (Task 3)
5. Realtime is missing or its insert fails: the person's save still succeeds. (Task 3)
6. An account hits a limit with edits waiting: it still receives changes, and the waiting edits aren't lost. (Task 5)

---

### Task 1: SQL test harness and baseline tests

**Files:**
- Create: `supabase/tests/db.ts`, `supabase/tests/sync.test.ts`
- Modify: `package.json`, `vite.config.ts` (test `include`), `tsconfig.json` (`include`)

**Interfaces:**
- Produces:
  - `createTestDb(): Promise<TestDb>`: a fresh in-memory database with every file in `supabase/migrations/` applied in name order
  - `interface TestDb { pg: PGlite; addUser(): Promise<string>; asUser<T>(userId: string, fn: () => Promise<T>): Promise<T>; addFolder(userId: string, p?: Record<string, unknown>): Promise<string>; addLink(userId: string, p?: Record<string, unknown>): Promise<string>; close(): Promise<void> }`
  - `asUser` runs `fn` with role `authenticated` and `request.jwt.claim.sub` set to the user, then resets both, even on error.

- [ ] **Step 1:** `npm i -D @electric-sql/pglite@^0.6.4 @electric-sql/pglite-pgvector@^0.2.0`. Add `supabase/tests/**/*.test.ts` to the Vitest include and `supabase/tests` to the tsconfig include.
- [ ] **Step 2: Write the failing tests** in `sync.test.ts`, starting with `// @vitest-environment node`:

```ts
it('applies every migration to an empty database')            // createTestDb() resolves
it('drops an update older than the stored row')               // title stays 'new'
it('accepts an automatic change stamped 1 ms after the stored row')
//   updated_at = old + 1 ms, folder_id = target -> folder_id is target, synced_at increased
it('a real edit made before an automatic change still wins')
//   stored T0; automatic change T0+1ms; upsert with updated_at T0+5000ms and title 'typed offline'
//   -> title is 'typed offline'
it('one user cannot read another user\'s links')              // asUser(b) selects 0 rows of a's
```

- [ ] **Step 3:** Run `npx vitest run supabase/tests`. Expected: FAIL, `createTestDb` not found.
- [ ] **Step 4: Implement `supabase/tests/db.ts`.** Before the migrations, create only what Supabase provides: roles `anon`, `authenticated`, `service_role` (bypassrls); schemas `auth`, `extensions`, `realtime`; table `auth.users(id uuid primary key)`; `auth.uid()` reading `current_setting('request.jwt.claim.sub', true)`; publication `supabase_realtime`; table `realtime.messages(id bigint identity, topic text, extension text, event text, payload jsonb, private boolean)` with RLS on; `realtime.topic()` reading `current_setting('realtime.topic', true)`; `realtime.send(payload jsonb, event text, topic text, private boolean default true)` inserting a `broadcast` row. Grant `authenticated` usage on `public`, `extensions` and `realtime`, select on `realtime.messages`, and Supabase's default table privileges on `public`.
- [ ] **Step 5:** Run `npx vitest run supabase/tests`. Expected: PASS, 5 tests.
- [ ] **Step 6:** Commit: `test: run the real migrations in Vitest with PGlite`

### Task 2: Drop the shared vector index and unused indexes

**Files:**
- Create: `supabase/migrations/20261224000001_leaner_indexes.sql`, `supabase/tests/search.test.ts`

**Interfaces:**
- Consumes: `createTestDb`, `TestDb`
- Produces: `match_links`, `related_links` and `revisit_picks` with unchanged signatures

- [ ] **Step 1: Write the failing tests:**

```ts
it('has no index shared across users or left unused')
//   pg_indexes contains none of: links_embedding_hnsw, folders_user_updated,
//   links_user_updated, plans_user_updated, links_user_normalized_url
it('finds all of a user\'s matches when other users have closer ones')
//   user a: 30 links; user b: 500 links with embeddings nearer the query
//   asUser(a) match_links(query, a, '{}', 30) -> exactly a's 30 ids
it('related_links and revisit_picks return only the caller\'s links')
```

- [ ] **Step 2:** Run `npx vitest run supabase/tests/search.test.ts`. Expected: the index test FAILS.
- [ ] **Step 3: Write the migration:** `drop index if exists public.<name>` for those five indexes, with a comment saying why an exact per-user scan is better than one index over everyone. Keep the `*_user_synced`, `links_user_folder` and `plans_user_folder` indexes: sync uses the first, and Part 3 needs the Inbox lookup.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit: `perf: search one user's links exactly and drop unused indexes`

### Task 3: One private signal per write

**Files:**
- Create: `supabase/migrations/20261224000002_sync_signal.sql`, `supabase/tests/signal.test.ts`

**Interfaces:**
- Produces: Broadcast on private topic `sync:<user id>`, event `changed`, payload `{}`. `sync_state` keeps its shape.

- [ ] **Step 1: Write the failing tests** (count rows in `realtime.messages`):

```ts
it('a 200-row push sends one signal')                         // 1 message, topic 'sync:' + user
it('a push that inserts and updates still signals the account')
//   upsert of 1 existing + 1 new link -> 1 or 2 messages, sync_state.changed_at increased
it('a write that does not change synced_at sends nothing')
//   update links set embedding_hash = 'x' -> 0 messages, changed_at unchanged
it('a dropped stale update sends nothing')
it('rows of two users in one statement signal both')          // 1 message per user
it('a save succeeds when realtime.send raises')               // replace the stub with one that raises
it('a user can only listen to their own topic')
//   asUser(a), realtime.topic = 'sync:' + a -> own rows; = 'sync:' + b -> 0 rows
it('sync_state is still published for older app versions')
```

- [ ] **Step 2:** Run `npx vitest run supabase/tests/signal.test.ts`. Expected: FAIL, 200 `sync_state` updates and no messages.
- [ ] **Step 3: Write the migration.** Drop `folders_touch`, `links_touch`, `plans_touch` and `bp_touch_sync_state()`. Create, for each table, an `after insert ... referencing new table as new_rows for each statement` trigger and an `after update ... referencing old table as old_rows new table as new_rows for each statement` trigger, because Postgres doesn't allow one trigger with transition tables to cover both events. Functions, both `security definer`, `search_path = ''`, execute revoked from `public, anon, authenticated`:
  - `public.bp_signal_users(p_users uuid[]) returns void`: upserts `sync_state` in one statement ordered by user id (a fixed order avoids deadlocks), then calls `realtime.send('{}'::jsonb, 'changed', 'sync:' || u, true)` per user inside `begin ... exception when others then null; end`
  - `public.bp_touch_inserted() returns trigger`: distinct `user_id` from `new_rows`
  - `public.bp_touch_updated() returns trigger`: distinct `user_id` from `new_rows` joined to `old_rows` on `id` where `synced_at is distinct from`
  - Do nothing when no users are found.
  - Policy `"own sync signal"` on `realtime.messages` for select to `authenticated`: `extension = 'broadcast' and (select realtime.topic()) = 'sync:' || (select auth.uid())::text`
- [ ] **Step 4:** Run `npx vitest run supabase/tests`. Expected: PASS.
- [ ] **Step 5:** Commit: `perf: send one private sync signal per write instead of one per row`

### Task 4: Listen only while the app is visible

**Files:**
- Create: `src/data/liveChannel.ts`, `src/data/liveChannel.test.ts`
- Modify: `src/data/sync.ts` (`listen`, `unlisten`, `startSync`, `stopSync`, `live`), `src/data/sync.test.ts`

**Interfaces:**
- Consumes: topic, event and payload from Task 3
- Produces:

```ts
export const HIDDEN_RELEASE_MS = 5 * 60_000;
export interface LiveChannel { start(userId: string): void; stop(): void; isLive(): boolean }
export function createLiveChannel(deps: {
  client: () => Promise<Pick<SupabaseClient, 'channel' | 'removeChannel'>>;
  doc: Pick<Document, 'visibilityState' | 'addEventListener'>;
  onSignal: (delayMs: number) => void;
}): LiveChannel
```

- [ ] **Step 1: Write the failing tests** with fake timers and a fake client:

```ts
it('joins the private channel for the account')      // channel('sync:u1', { config: { private: true } })
it('asks for a pull on connect and on each signal')  // connect: 0-1000 ms; signal: 200-1000 ms
it('releases the connection after 5 minutes hidden') // removeChannel called once, isLive() false
it('keeps it when hidden for less than 5 minutes')
it('reconnects once when shown again, and pulls')
it('does not reconnect after stop() while hidden')
it('switching account leaves only the new channel')  // start('u1'), start('u2') before client resolves
it('stays not live when the server refuses the channel') // CHANNEL_ERROR -> isLive() false, no throw
```

- [ ] **Step 2:** Run `npx vitest run src/data/liveChannel.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement `createLiveChannel`.** Use `removeChannel`, not `unsubscribe`, so the client can close the socket once no channels are left. That frees one of the 200 connections. Check `userId` again after awaiting the client.
- [ ] **Step 4:** Replace the channel code in `sync.ts` with it: `onSignal` calls `requestSync`, and the poll uses `isLive()`. Behaviour of `requestSync`, `pollDelay` and backoff stays the same.
- [ ] **Step 5:** Add to `sync.test.ts`:

```ts
it('accepts an automatic move stamped 1 ms after our copy')   // folderId becomes the target
it('an offline edit survives an automatic move made meanwhile')
//   edit queued locally, server moves the row at old + 1 ms, syncNow()
//   -> server and device both have the typed title, outbox is empty
```

- [ ] **Step 6:** Run `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 7:** Commit: `feat: hold a live sync connection only while the app is visible`

### Task 5: Storage limits and safe pushes

**Files:**
- Create: `supabase/migrations/20261224000003_storage_limits.sql`, `supabase/tests/limits.test.ts`
- Modify: `src/data/supabaseStore.ts` (`toServer`), `src/data/sync.ts` (`runOnce`, `push`), `src/data/sync.test.ts`

**Interfaces:**
- Consumes: the statement-level trigger functions from Task 3
- Produces: Postgres errors with SQLSTATE `BP001` (too many rows) and `BP002` (too many changes today); `isLimitError(e: unknown): 'rows' | 'changes' | null` exported from `supabaseStore.ts`

- [ ] **Step 1: Write the failing SQL tests:**

```ts
it('refuses the 10,001st link with BP001 and keeps the first 10,000')
it('deleting a link makes room for a new one')
it('refuses the 20,001st row counting deleted ones')
it('still allows edits and deletes when the account is full')
it('refuses more than 50,000 changed rows in a day with BP002, and allows them the next day')
it('one user\'s limit never affects another user')
it('a user cannot change their own counter')            // asUser update sync_state -> permission denied
it('the service role is not limited')
it('refuses oversized tags, ai_meta and plan items')    // 51 tags; ai_meta over 8 KB; items over 100 KB
```

- [ ] **Step 2:** Run `npx vitest run supabase/tests/limits.test.ts`. Expected: FAIL, nothing is refused.
- [ ] **Step 3: Write the migration.** Add `change_day date` and `change_count integer not null default 0` to `sync_state`. Extend `bp_signal_users` to `(p_users uuid[], p_counts integer[])` so the upsert that already runs also adds to the counter, starting again when the UTC day changes, and raises `BP002` past 50,000. In `bp_touch_inserted`, count that user's live and total rows in `tg_table_name` and raise `BP001` past either limit. Apply limits only when `auth.uid()` is not null. Add check constraints as `not valid`, so existing rows can't block the deploy: at most 50 tags and 2,000 characters of tags, `pg_column_size(ai_meta) <= 8192`, `pg_column_size(items) <= 102400`.
- [ ] **Step 4:** Run `npx vitest run supabase/tests`. Expected: PASS.
- [ ] **Step 5: Write the failing client tests** in `sync.test.ts`:

```ts
it('shortens text the server would refuse')
//   toServer: title 1000, note 5000, shared_text 5000, 50 tags; plan title 300, summary 4000
it('drops a thumbnail URL over 4000 characters instead of shortening it')
it('a full account still pulls changes, keeps its outbox and explains why')
//   upsert returns { code: 'BP001' } -> remote edit applied, outbox unchanged, status 'error',
//   message 'Your account is full. Delete some saves to make room.'
it('deletes go up first, so a full account can make room')
it('one refused new link does not hold back the other edits in its batch')
it('a day limit retries later instead of every few seconds')
//   BP002 -> message 'Too many changes today. Syncing will continue tomorrow.', next try in 1 hour or more
```

- [ ] **Step 6:** Run `npx vitest run src/data/sync.test.ts`. Expected: FAIL.
- [ ] **Step 7: Implement.** `toServer` shortens fields to the column limits, because one refused row blocks everything behind it. `push` sends deleted rows first. When a batch is refused with `BP001`, split it in half and retry until only the rows that don't fit are left in the outbox. `runOnce` catches a limit error from `push`, still pulls, then reports it.
- [ ] **Step 8:** Run `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 9:** Commit: `feat: limit how much one account can store and change`

### Task 6: Final checks, docs and handover

**Files:**
- Modify: `README.md` (Data and Development sections), `CLAUDE.md`

- [ ] **Step 1:** README: sync signals arrive over a private channel while the app is open, and SQL tests live in `supabase/tests/`. CLAUDE.md, one line under "Before calling work done": schema changes need a test in `supabase/tests/`, which runs the real migrations.
- [ ] **Step 2:** Run at the same time: `npm test`, `npm run typecheck`, `npm run check:functions`, `npm run build`. Expected: all pass, and no `pglite` file in `dist/`.
- [ ] **Step 3:** Commit: `docs: describe private sync signals and SQL tests`
- [ ] **Step 4:** Give the owner these steps, in order: check no account is already over a limit with `select user_id, count(*) from links group by 1 having count(*) > 10000`; run `npx supabase db push`; in the dashboard under Authentication, confirm Google is the only provider and that email and anonymous sign-ups are off; in the dashboard under Realtime settings, check that private channels work with "Allow public access" on or off; release the app; open it on two devices and confirm that a save on one appears on the other within a few seconds. Undo: `create index` statements for the five indexes and the old trigger from `20261017000001_cheap_pull.sql`.
