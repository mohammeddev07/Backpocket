# CLAUDE.md

Features, data model, commands and file layout are in README.md. This file is only what the code and tooling won't tell you.

## Human-only

- Never deploy or touch the live Supabase project: no `npx supabase db push`, no `npx supabase functions deploy`, no merge or push to `release` (it publishes to GitHub Pages and Cloudflare Pages), no rollbacks. Write the migration or function and hand over the commands.
- Never commit `.env`, `SETUP.md` or `plan.md`, and never put a Gemini key in the bundle. CI's key scan only covers the GitHub Pages build.

## Before calling work done

- Run `npm test` and `npm run typecheck`; CI runs only on `release`, after the merge. After touching `supabase/functions/`, also run `npm run check:functions`, which CI never runs.
- Pure logic gets a small `*.test.ts` next to it. Prefer testing pure helpers over DOM.
- Schema changes need a test in `supabase/tests/`, which runs the real migrations.

## Invariants

- `src/sw.ts` reads IndexedDB directly. It must never create the DB or write user rows, only reminder bookkeeping in `meta`.
- IndexedDB `meta` keys for reminders, recap and the queue are constants in `src/data/nudge.ts`, `recap.ts` and `queue.ts`; add new ones there, not inline.
- Keep manifest and share target paths relative: the app is served from `/Backpocket/` (GitHub Pages) and `/` (Cloudflare Pages).
- To add UI to another module's surface, use its extension point (`addCardDecorator`, `addHeaderExtra`, `addLinkMenuItems`, `addRenderHook`, `addFolderMenuItems`), not an edit that makes it import yours.
- `supabase/functions/_shared/` drives both the Edge Function and the browser BYOK path. Change AI behaviour there, not in one caller.
- Backpocket's AI runs on Cloudflare and only for signed-in people who agreed. Gate it on `aiReady()`, and await `aiSettled()` before choosing an AI or non-AI path at startup. Guests get no AI.
- The person's own Gemini key is for plans and nudges (`ownKeyReady()`, no agreement needed), and for sorting and the recap only after the server reports a daily limit.
- `supabase/functions/_shared/` drives both the server and the browser's own-key path. Change AI behaviour there, not in one caller.
- Only the person's own rules and the neighbour vote (`_shared/vote.ts`) may move a link. A model's folder is only one of the choices on the Inbox card (`folderChoices`), whatever confidence it gives: in the model test they were right on fewer than half.
- Only the server writes embeddings (`link_embeddings`). Background uses (duplicate warnings, reminder picks) must fail silently.
- Everyone shares 10,000 Cloudflare neurons a day. Every Workers AI call goes through `ai_charge` first (`_server/meter.ts`); limits live in `SHARED_AI` in `_shared/config.ts`. New AI features reuse embeddings or cost about one call per user per day.
- SQL functions set an empty `search_path`, so qualify pgvector (`operator(extensions.<=>)`, `extensions.avg`). Client-callable ones are `security invoker` and filter on `auth.uid()`; use `security definer` only for triggers writing rows clients may not.
- Client-writable `jsonb` needs a `bp_json_numbers_ok` check (a tiny value can print as a huge number). `set_link_embeddings` and `match_links` are stubs for old installed apps; keep that call if you redefine them.
- Batch jobs that write for many users commit per user: ordering `sync_state` rows prevents deadlocks only within one statement.

## Conventions

- No new dependencies for what a few lines can do. Comments only for the non-obvious "why".
- Component styles go in `src/styles/app.css` only and read its tokens, never hard-coded colours. Light and dark differ only in token values. Cards 16px radius, controls 12px.
- Icons come from the sprite in `index.html` via `svgIcon('name')`, never emoji.
- User-facing copy is plain and friendly, with no em or en dashes, and never claims what the app doesn't do ("we never store your data" is only true for guests).
- Accessibility is required: 44px touch targets on coarse pointers, visible `:focus-visible`, AA contrast in both themes, `prefers-reduced-motion` honoured.
