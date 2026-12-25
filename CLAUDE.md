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
- The user's own Gemini key takes priority over the shared server key and works for guests too. Gate AI on `aiReady()`, and await `aiSettled()` before choosing an AI or non-AI path at startup.
- Embedding features call `related_links` / `revisit_picks` when signed in and fall back to local vectors. Background uses (duplicate warnings, reminder picks) must fail silently.
- The shared AI budget is about 600 calls a day across all users. New AI features reuse embeddings or cost about one call per user per day; set costs in `_shared/config.ts`.
- SQL functions set an empty `search_path`, so qualify pgvector (`operator(extensions.<=>)`, `extensions.avg`). Client-callable ones are `security invoker` and filter on `auth.uid()`; use `security definer` only for triggers writing rows clients may not.
- Client-writable `jsonb` needs a `bp_json_numbers_ok` check (a tiny value can print as a huge number). Keep that call in `set_link_embeddings` and `match_links` if you redefine them.
- Batch jobs that write for many users commit per user: ordering `sync_state` rows prevents deadlocks only within one statement.

## Conventions

- No new dependencies for what a few lines can do. Comments only for the non-obvious "why".
- Component styles go in `src/styles/app.css` only and read its tokens, never hard-coded colours. Light and dark differ only in token values. Cards 16px radius, controls 12px.
- Icons come from the sprite in `index.html` via `svgIcon('name')`, never emoji.
- User-facing copy is plain and friendly, with no em or en dashes, and never claims what the app doesn't do ("we never store your data" is only true for guests).
- Accessibility is required: 44px touch targets on coarse pointers, visible `:focus-visible`, AA contrast in both themes, `prefers-reduced-motion` honoured.
