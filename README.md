# Backpocket

**Stop losing the good stuff.** That recipe reel, the 20-minute workout, the thread you swore you'd read later. Backpocket catches everything you find on Instagram, TikTok, YouTube, X and the rest of the web, keeps it tidy, and actually gets you to come back to it.

Free, private by default, and it installs like an app in a few seconds: **<https://backpocketapp.pages.dev/>**

<p align="center">
  <img src="docs/screenshots/desktop.jpg" alt="Backpocket on a computer: a sidebar with Save a link, Daily Queue, Inbox, Library and Revisit; the Library with view chips, folder cards and a grid of saved links with previews and tags" width="760">
  &nbsp;
  <img src="docs/screenshots/mobile.jpg" alt="Backpocket on a phone: the Daily Queue with a catch streak, today's focus video with Start watching and Done, and the bottom tab bar" width="200">
</p>

## See it in action

Two short videos, both with sound. Click a cover to open the video.

<p align="center">
  <a href="docs/vid/film.mp4"><img src="docs/vid/film-cover.jpg" alt="Play the 35-second Backpocket film. Cover: an Order up! reminder saying a saved video, Job interview answers that work, has been ready for 9 days, with Open it and Later buttons" height="300"></a>
  &nbsp;
  <a href="docs/vid/reel.mp4"><img src="docs/vid/reel-cover.jpg" alt="Play the 18-second vertical reel. Cover: the words POV: your saved videos start chasing you, above a Library grid of saved videos" height="300"></a>
</p>

- **[The film](docs/vid/film.mp4)** (35 seconds, landscape). It's 9:14 pm, the interview is tomorrow and the perfect video is lost somewhere in your saves. Then the reminder turns up.
- **[The reel](docs/vid/reel.mp4)** (18 seconds, vertical). POV: your saved videos start chasing you, one a day, Monday to Friday.

The saves, titles and thumbnails in both are made up for the videos, and the timing is edited. The reminder wording and the screens are from the real app.

## Why people use it

**Save from anywhere, in one tap.** Share straight from Instagram, TikTok, YouTube, Facebook or X on Android. Use a ready-to-go Shortcut on iPhone, or a bookmarklet on your computer. Or just paste a link anywhere in the app. No account needed.

**It organises itself.** Nested, colour-coded folders keep things neat, and anything you don't file lands in your Inbox. Sign in and turn on AI and it files new saves for you, writes a title when there is none and adds tags, without ever overriding what you typed.

**You'll actually come back to it.** This is the part other bookmark apps forget:
- **Cheeky reminders.** Opt in and Backpocket nudges you about saves you never opened, food-delivery style: *"Order up! "One-pan lemon orzo" has been ready for 9 days. Come and get it."* With AI on, it picks the forgotten save that matches what you're into lately, and with your own free Gemini key each nudge is written for that link.
- **A weekly recap.** Once a week you get a short summary of what you saved and the three things most worth opening first.
- **Daily Queue.** Five saves a day to actually get through: one to focus on, four up next. Mark them done to keep your catch streak going.
- **Revisit.** One tap shows everything you saved over a week ago and never opened, with a shuffle button for when you can't decide.

**Find anything in seconds.** Instant search across titles, notes, captions, tags and folders. With AI, search by meaning ("that chess opening video", "tiktok from last week"). On any save, **More like this** finds its closest matches, and you get a heads-up when you save something very similar to what you already have.

**Turn a folder into a plan.** Saved ten videos about learning to cook? With your own free Gemini key, **Make a plan** turns them into a step-by-step checklist, with every step linked back to the saves it came from.

**Private by default.** Without an account, your saves live only in your browser on your device. Backpocket has no copy of them, and Settings says so plainly. Sign in only if you want sync across devices.

**Looks great, works everywhere.** A calm dark "obsidian" design with warm amber accents, plus a light mode. It works offline, installs on your phone or computer, and is built for real thumbs and real eyes: 44px tap targets, visible keyboard focus, readable contrast and reduced-motion support.

## Get started in 30 seconds

1. Open **<https://backpocketapp.pages.dev/>**.
2. Tap **+**, paste a link and tap **Save to Backpocket**. That's it, you're using it.
3. Optional: install it (☰ menu → **Install app**) so it appears in your phone's share sheet.
4. Optional: **Sign in with Google** to sync across devices. Then turn on AI if you want it. It is free, with a daily limit.
5. Optional: **Settings → Reminders** to get nudged about forgotten saves.

## Everything it does

- **Folders**: nested and colour-tagged, shown as cards in the Library. **Inbox** catches unfiled saves. **Revisit** and **Favorites** (star any save from its menu) are smart views. Saves show as a list or a two-column grid.
- **Beautiful cards**: a real thumbnail when one is available (YouTube, TikTok), otherwise a colourful tile in the platform's colours with the title's first letter. Every card shows the title, folder path, when you saved it and your tags.
- **Unread and done**: opening a link records it; mark things done when you're finished.
- **Tags** with autocomplete.
- **Duplicate detection**: links are normalised (tracking junk like `utm_*`, `igsh` and `si` is stripped, `youtu.be` expanded), so re-saving shows "Already saved in X · Open / Save anyway". With AI on, near-duplicates from different links get flagged too.
- **Search, sort and filters**: instant keyword search, a sort menu (newest, oldest, title, platform), and filters for folder scope, status, platform, tags and dates, shown as removable chips.
- **Bulk select**: move, mark done or delete many at once, with undo.
- **Reminders** (opt-in) and a **weekly recap** card that appears by itself: in the app on every device. Notifications while the app is closed work in Chrome on Android or a computer once the app is installed.
- **Backup & import**: export a JSON backup or a bookmarks HTML file (the format every browser imports), and import either one.
- **Sync** (signed in): offline-first. Every change saves on the device first and syncs when you're online.
- **AI** (optional, needs an account): sort on save, search by meaning, More like this, near-duplicate warnings, smarter reminder picks and a weekly recap, plus folder plans and AI-written nudges with your own free Gemini key. See [AI](#ai).

## Share from other apps

### Android

Once installed from Chrome, Backpocket appears in the Android share sheet.

1. Open the site in Chrome on Android.
2. Open the menu (☰) and tap **Install app**. Or use Chrome's menu (⋮) → **Add to Home screen** → **Install**. Don't pick **Create shortcut**: a shortcut never appears in the share sheet.
3. In Instagram, YouTube, TikTok, Facebook, X (or any app), tap **Share** → **Backpocket**.
4. Backpocket opens with the link filled in and the shared caption kept with it. Pick a folder, add tags if you like, and tap **Save**. Nothing is saved until you tap Save.

If the shared content has no `http(s)` link, Backpocket shows an error under the link field so you can paste the link yourself.

> **Installed Backpocket before share support was added?** Uninstall it (long-press the icon → **Uninstall**, or Chrome → Settings → Apps), then reinstall it from the site. Android only registers share targets at install time. Your saves aren't affected: they live in Chrome's storage for the site, not in the installed app. Don't clear the site's data while doing this.

#### Browser support

| | Chrome | Brave |
|---|---|---|
| App (desktop and Android) | ✅ | ✅ |
| Install as an app | ✅ desktop and Android | ✅ desktop. On Android it's a home-screen shortcut only |
| Appears in the Android share sheet | ✅ | ❌ Brave on Android can't create WebAPKs ([brave-browser#7357](https://github.com/brave/brave-browser/issues/7357)), and Android only registers share targets for WebAPKs |
| Works with Shields / ad blockers on | n/a | ✅ Fonts fall back to system fonts and favicons fall back to platform icons if they're blocked |

To use the share sheet on Android, install Backpocket from **Chrome**, even if Brave is your everyday browser. Each browser keeps its own storage, so saves in Brave don't show up in the Chrome-installed app. Sign in to the same account in both and they sync, or use **Backup & import** to move them across without an account.

#### Backpocket isn't in the share sheet?

1. **Check that it's really installed and not a shortcut.** Open `chrome://webapks` in Chrome on the phone. Backpocket should be listed, with **Manifest URL** ending in `/manifest.webmanifest`.
   - **Not listed:** you have a shortcut (Brave's home-screen icon, or Chrome's **Create shortcut**). Delete it and install from Chrome as above.
   - **Listed, but Manifest URL ends in `manifest.json`:** the install came from an older version of the page. Uninstall it, open the site in Chrome, reload once, then install again.
2. **Open Android's full share sheet.** Instagram, TikTok and X show their own share panel first. Tap **More**, **Share to…** or **Other** to reach Android's list, and scroll it: new apps usually aren't in the top row.
3. **Install from Chrome.** Brave on Android can't register share targets (see above).

### iPhone

iOS doesn't let web apps join the share sheet, so Backpocket uses a free Apple Shortcut instead (no App Store). Follow the [step-by-step guide](https://backpocketapp.pages.dev/iphone), also linked from **Settings → iPhone share sheet**. Backpocket suggests it once the first time you open it on an iPhone. The Shortcut opens `https://backpocketapp.pages.dev/?url=<link>`, which goes through the same path as an Android share.

The Shortcut opens **Safari**, not the home-screen app, and iOS keeps their storage separate. Sign in to the same account in both so saves made through the Shortcut sync to the home-screen app.

### Desktop

**Settings → Save from anywhere** has a bookmarklet. Drag it to your bookmarks bar, then click it on any page to save that page. Pasting a link anywhere in the app (outside a text field) opens it in the Save sheet, **N** starts a new save, and **/** jumps to search.

## Reminders and weekly recap

Turn reminders on in **Settings → Reminders**. At most one nudge a day. The weekly recap needs no setting.

- **Which link:** a save you never opened, haven't marked done, and saved at least 7 days ago. With AI on, it's the one closest to what you've saved recently; otherwise the pick rotates daily. Links you were nudged about in the last week are skipped.
- **What it says:** with your own Gemini key, a short joke written for that link. Otherwise one of the built-in lines, with special ones for YouTube, Instagram, TikTok, X and Facebook.
- **When:** in the app, a toast when you open or return to Backpocket. In the background, a notification about once a day when the app is installed from Chrome on Android or a computer, notifications are allowed, and Chrome grants background sync (it decides based on how much you use the app). iPhone web apps can't do background notifications without a push server, so iPhone gets the in-app nudge only.
- **Weekly recap:** a card at the top of All saves on the first open 7+ days after the last one, for weeks with at least 3 saves. AI users get a written summary and three picks; everyone else gets the numbers ("You saved 14 links this week, mostly in Recipes and Travel. 3 are still unopened."). With reminders on, the recap is that day's nudge and can also arrive as a notification.

## AI

AI is optional and needs an account. Backpocket's AI is off until you choose **Turn on AI**, and one switch in Settings turns it off again. Your own Gemini key needs only a signed-in account. Guests have no AI; everything else, including the reminder and recap rules, works without it.

Backpocket's AI runs on [Cloudflare Workers AI](https://developers.cloudflare.com/workers-ai/), on the server. Your own free Gemini key (from [Google AI Studio](https://aistudio.google.com/apikey)) is optional and works from your browser.

| Feature | Who runs it |
|---|---|
| Sort on save, search by meaning, weekly recap | Cloudflare. After a daily limit, sorting and the recap use your own Gemini key, if you added one and the app is open. |
| More like this, near-duplicate warnings, smarter reminder picks | Database lookups over the stored embeddings. No AI call. |
| Folder plans, AI-written nudges | Your own Gemini key only. They need an account. You don't have to turn on Backpocket's AI. To stop using your key, remove it in Settings; if you turned on Backpocket's AI, turning it off stops your key too. |

- **Sort on save.** Saving never waits for AI. The server embeds the new link and compares it with the links already filed. When enough of the most similar ones share a folder, the link moves ("Moved to Job › Interview · Undo · Change"). Otherwise the card offers up to three folders to file it in with one tap: any folder whose name is written in the link, the folder of its closest saves, the one a small model names, and the next closest. The model never moves a link by itself, because on real links it was sure of nearly every answer and right on fewer than half. Only links saved in the last 7 days are sorted by themselves, and only in the Inbox or without a title. A title or tags you typed are never replaced, and a link you moved or edited meanwhile wins.
- **Background work.** Saves go into a queue that the server works through, so sorting continues with the app closed. Turning AI off deletes what is waiting.
- **Search by meaning.** Keyword results appear as you type. Press Enter or tap **Ask** to search by meaning. When that isn't possible you keep the keyword results.
- **Plans.** In a folder with at least two links, **Make a plan** turns them into a 5-15 step checklist. Each step links back to the saves it came from.

The Cloudflare models, limits and timeouts are in `SHARED_AI` in `supabase/functions/_shared/config.ts`; the Gemini ones are in `AI_CONFIG` there. Prompts and reply checks in `_shared/` are used by both the server and the browser.

### Limits

Days are UTC. Over a limit on sorting, search or the recap, the app shows when it resets, and waiting saves are sorted after that. The limit on newly embedded links shows no message.

| Limit | Amount |
|---|---|
| Model calls (sorting and recap) per person | 30 a day, a burst of 5 and then one every 6 seconds |
| Searches by meaning per person | 200 a day |
| Newly embedded links per person | 500 a day; the rest wait |
| Accounts under 24 hours old | 10 model calls a day, and 25% of the live budget all together |
| Everyone together | 10,000 Cloudflare neurons a day: 6,000 for live work and 4,000 for waiting work, which from 20:00 UTC may use what is left |

A titled save that the vote of similar links settles costs no model call. A failed job is retried after 30 seconds, 2 minutes, 10 minutes, 1 hour and 6 hours. After 5 failures in a row from Cloudflare all calls pause for 5 minutes. Requests made with your own Gemini key are limited in the browser to protect your quota.

## Privacy

- **Guests:** your saves are stored only in your browser. Nothing is sent to a Backpocket server, because guests never talk to one, and guests have no AI. Next to Backup & import, Settings warns that clearing site data deletes the saves on the device.
- **Signed in:** your folders, links and plans sync to a Supabase database (settings stay on the device). [privacy.html](privacy.html) says where everything is kept. Row-level security means each account can only read its own rows.
- **AI:** only for signed-in people. With Backpocket's AI turned on, link text and folder names go to Cloudflare. With your own Gemini key, which needs no Turn on AI, some go to Google. [privacy.html](privacy.html) lists what is sent and when.
- **Your own Gemini key** is stored only on that device (`localStorage`) and is only ever sent to Google.
- **Third parties the page talks to:** Google Fonts, Google's favicon service, and YouTube/TikTok oEmbed for thumbnails and titles. Turning off **Settings → Site icons and thumbnails** stops the favicon, thumbnail and title lookups, so the links you save are never sent to them.
- **Deleting your account** (Settings → Delete my account and cloud data) removes the account and all its cloud rows. You can choose to keep a local copy on the device.
- The website bundle holds no server secret. The GitHub Pages deploy fails if a Google API key, a Cloudflare token or the name `CLOUDFLARE_API_TOKEN` or `JOBS_TOKEN` shows up in `dist/`.

## Data

**On the device**, everything lives in the IndexedDB database `backpocket`:

| Store | Holds |
|---|---|
| `folders` | id, parentId, name, color, isSystem (Inbox), position, timestamps |
| `links` | id, folderId, url, platform, title, note, sharedText (the shared caption), thumbnailUrl, tags, status, openedAt, aiMeta, timestamps |
| `plans` | id, folderId, title, summary, items (`{text, done, linkIds}`), timestamps |
| `meta` | settings, schema version, sync cursors, reminder state (`nudgeAt`, `nudgeNext`, `nudgeHistory`, `recap`, `recapNotifiedAt`) and Daily Queue state (`queue`, `queueStreak`, `queueActivePlan`) |
| `outbox` | rows changed locally that haven't been pushed to Supabase yet |
| `vectors` | no longer used; emptied after upgrading |

Deletes are soft (`deletedAt`) so they can sync. A few small things stay in `localStorage`: `backpocket_theme` (read before first paint), `backpocket-auth` (the Supabase session), the account's cached AI choice, and `backpocket_gemini_key` plus its rate-limit counters if you bring your own key.

**Upgrading from v1:** on first load, v2 copies everything from the old `localStorage` key `backpocket_data_v1` into IndexedDB. Links at the root move into Inbox and every id becomes a UUID. The old key is left untouched, and a raw copy is also kept as `backpocket_data_v1_backup`.

**In the cloud** (signed in), the Supabase tables `folders`, `links` and `plans` mirror the local stores. Sync pulls rows changed since the last sync and pushes the outbox. If two devices edit the same row, the last write wins. Sync runs on load, when the app regains focus, when it comes back online, and shortly after each change. While the app is open, a private channel also tells it when another device has saved something. Settings (tap your avatar, top right) shows the status at the top ("Synced · 2 min ago" / "Offline - changes will sync"). On first sign-in with local saves, the app offers to upload them, skipping duplicates and merging folders by path.

Each account can hold 10,000 links, 500 folders and 200 plans (twice that counting deleted ones) and 30 MB in all, and can change up to 50,000 rows and write 100 MB a day (UTC). Each write counts as at least 10 of those 50,000 changes, and the 30 MB does not count search data (embeddings). Past a limit, Settings says the account is full or that there were too many changes today, and the refused changes stay on the device.

AI adds tables the app does not sync:

| Table | Holds |
|---|---|
| `user_ai` | who agreed to AI, when, and whether it is on |
| `link_embeddings` | one 768-number embedding per link, with a hash of the embedded text. Written only by the server |
| `ai_jobs` | waiting and failed AI work: one row per link and kind, with no link text |
| `ai_usage`, `ai_budget`, `ai_breaker` | each person's daily counts, everyone's neurons per day, and the pause after Cloudflare failures |

**Backup & import** exports a JSON backup (`backpocket-backup-YYYY-MM-DD.json`) or a bookmarks HTML file, and imports either one, or a v1 backup. Clearing site data removes the local copy. If you're signed in, it comes back from your account on the next sync. If you're a guest, only a backup brings it back.

## Development

Vite + TypeScript, with no UI framework. Also `idb` for IndexedDB, `@supabase/supabase-js`, a hand-written service worker built with `vite-plugin-pwa` (`injectManifest`), and Vitest. The backend is Supabase (Postgres + pgvector, Auth, Edge Functions in Deno), with Cloudflare Workers AI for the models. See [CLAUDE.md](CLAUDE.md) for conventions and gotchas.

```bash
npm i
npm run dev              # http://localhost:5173/Backpocket/ (guest mode unless .env is set)
npm test                 # Vitest, including the SQL tests
npm run build            # type-check + production build into dist/
npm run preview          # serve dist/ with the service worker on
npm run check:functions  # type-check the Edge Functions with Deno
```

SQL tests live in `supabase/tests/` and run the real migrations in an in-memory Postgres (PGlite), so they need no Supabase project.

Merging `develop` into `release` runs `.github/workflows/release.yml`, which tests, builds, publishes to GitHub Pages and tags the next version (`v2.0.1`, ...). Cloudflare Pages builds the same branch on its own. To roll back GitHub Pages, run that workflow by hand with an older tag; it waits for approval. Roll back Cloudflare from its dashboard (Deployments, Rollback). Backend changes deploy separately:

```bash
npx supabase db push --remote --dry-run               # check what would be applied
npx supabase db push --remote                         # apply new migrations
npx supabase functions deploy ai jobs --use-api       # redeploy the AI functions
npx supabase functions deploy delete-account --use-api
```

### Setting up shared AI

Do these once, in this order.

1. Create a free Cloudflare account and an API token with only the Workers AI permissions. Check that Cloudflare and Supabase are both on their free plans, or have a spending limit.
2. Last done on 2026-12-25 with 87 links: keep Granite (`SHARED_AI.chatModel`) and 768 numbers. The vote was right on 11 of 13 moves, too few to judge, and one of the three folders on the card was right for 79% of the rest. Run it again after changing the prompt: it also counts how often the card offers a new folder when the right one is hidden (77%), and when it is there (62%). To repeat it: test the models on your own filed links, from a backup file, with Node 22.18 or newer: set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` in your shell, then `npm run ai:eval -- <backup file>`. Links move by the vote alone, so that has to be right on 90% of its moves; if it isn't, stop here. Under 20 moves is too few to tell: use a newer backup with more filed links, or accept that and rely on Undo. The last lines name the cheapest model with good suggestions, for `SHARED_AI.chatModel`. If 256 numbers cost at most 2 points of accuracy, change `embedDims` and `halfvec(768)` before step 3, because it can't be changed cheaply afterwards.
3. `npx supabase db push --remote --dry-run`, expect the four `20261225` migrations, then `npx supabase db push --remote`. Do it at a quiet hour: it locks `links` for a moment, and saves wait for that. AI in installed older app versions stops here and returns with the new app.
4. In the Supabase dashboard, under Authentication, check that Google is the only way to sign in: email and anonymous sign-ups off. The limits count per account, so accounts must not be free to make in bulk. Then set the function secrets `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` and `JOBS_TOKEN` (a long random string), with `npx supabase secrets set` or in the dashboard. `AI_SHARED_ENABLED` must be unset, or anything but `false`.
5. `npx supabase functions deploy ai jobs delete-account --use-api`. A POST to `/functions/v1/jobs` without a token should answer `{"code":"unauthorized"}`.
6. Add the Vault secrets `project_url` (the project's URL) and `jobs_token` (the same string as `JOBS_TOKEN`). Sorting in the background starts here.
7. Release the app.
8. Check it: turn on AI on a phone, save a link and watch it get a folder or a choice of folders. In the SQL editor, `select public.ai_status();` shows the waiting and failed jobs, the oldest wait, the last error, today's neurons and the breaker. `select * from cron.job;` and `select * from cron.job_run_details order by start_time desc limit 5;` show the schedule, and `select * from net._http_response order by created desc limit 1;` shows the last wake-up of `jobs`. Its `status_code` should be 202. 401 means that `jobs_token` and `JOBS_TOKEN` differ or `JOBS_TOKEN` is missing, 503 that a Cloudflare secret is missing or shared AI is switched off.
9. On the first day, compare `neurons_today` in `ai_status()` with the neurons Cloudflare's dashboard shows for Workers AI. They should be close.
10. Once you are sure you won't go back, remove the old `GEMINI_API_KEY` secret.

**Way back.** No saves are lost by any of this.

1. Set the function secret `AI_SHARED_ENABLED=false`. That stops all shared AI: jobs wait and saving still works.
2. Optional: `select cron.unschedule('backpocket-ai-jobs');` stops the wake-ups too. To start them again, run the last block of `20261225000003_ai_limits.sql`.
3. Roll the app back to the release before. Keep `GEMINI_API_KEY` until you are sure you won't need the old functions.

```
src/
  main.ts, actions.ts, config.ts, platform.ts, sw.ts
  styles/   app.css: the whole design system (tokens for light + dark, then components)
  data/     IndexedDB store, v1 migration, sync, backup, URL normalisation, reminders (nudge.ts), weekly recap (recap.ts)
  cloud/    Supabase client and auth
  ai/       who may use AI, server and bring-your-own-key clients, sort on save, search, related.ts
  search/   keyword filters and query parsing
  share/    share-target URL extraction (+ tests against the v1 code)
  ui/       tab bar, settings page, library, queue, list, sheets, modals, settings, reminders, recap
public/     manifest.webmanifest, icons/ (all rendered from icons/mark.svg)
docs/       screenshots/ and vid/ (the launch film, the reel and their covers) for this README; not part of the app build
supabase/
  migrations/           schema, RLS, sync, pgvector search, the AI job queue and limits
  functions/ai/         sort / search / recap, for signed-in people who turned AI on
  functions/jobs/       works through waiting AI jobs, woken by pg_cron
  functions/delete-account/
  functions/_server/    the server's AI code: worker, Cloudflare client, metering
  functions/_shared/    config, prompts and schemas shared with the browser
  tests/                SQL tests that run the real migrations
```

### How the share target works

- `public/manifest.webmanifest` declares a GET `share_target` pointing at `./index.html`, with `title`, `text` and `url` params. All paths are relative, so it works under `/Backpocket/` without hardcoding the repo name.
- Apps are inconsistent about where they put the link. Chrome maps Android's shared text to `text`, so most social apps send the link there, sometimes inside a caption ("Check out … https://vm.tiktok.com/…"). `src/share/extractSharedUrl.ts` checks `url`, then `text`, then `title`, and takes the first valid `http`/`https` URL. It drops trailing punctuation but keeps balanced parentheses. The iPhone Shortcut and the bookmarklet use the same `?url=` path.
- Once the form is filled in, the share params are removed from the address bar with `history.replaceState`, so a reload or Back doesn't apply them again.
- The service worker (`src/sw.ts`, built to `sw.js`, the same URL as v1) fetches the page and manifest from the network first and uses the cache only offline, so the first visit after a deploy never installs last release's manifest. Page loads are cached by path, ignoring the query string, so a share launch still opens offline. Fonts and YouTube/TikTok thumbnails are cached at runtime. Supabase, Gemini and oEmbed calls are never served from the cache. The cache name is derived from the build's file list, so every deploy refreshes the offline copy automatically. The same worker handles the background reminder (`periodicsync`) and notification taps.
- Icons are in `public/icons/`, all rendered from `mark.svg` (also `#brand-mark` in `index.html`). Every icon sits on the same light tile (`#F2EFE9`, `--icon-paper` in `app.css`), whatever the theme: `favicon.svg` for the browser tab, `icon-192.png` and `icon-512.png` (`purpose: any`), plus `icon-512-maskable.png`, which keeps the artwork inside the 80% safe zone on an opaque background so Android's adaptive-icon masks don't clip it.
