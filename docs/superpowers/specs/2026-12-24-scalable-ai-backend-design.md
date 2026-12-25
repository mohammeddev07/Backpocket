# Scalable backend, shared AI and weekly Inbox sort

Status: revised to the owner's decisions of 2026-12-24 (one free plan, Cloudflare only, no home machine, sized for thousands of users). Parts 1 and 2 are built. Part 1 is live; Part 2 (shared AI and sorting on save) is not deployed yet. Part 3 (the weekly Inbox sort) is not built.

## Intent

Backpocket should serve thousands of users efficiently now, with a clear path to more, give every signed-in user AI without asking for a key, and file each person's Inbox into their folders once a week on its own. It must cost nothing today. Growing should mean raising limits and paying for capacity, not rewriting.

**Goals**
- Every signed-in user can use AI, and only signed-in users can. No email allowlist.
- Every save into the Inbox is sorted, even if the app closes, the limit is reached or Cloudflare is down.
- No person or group of accounts can use up the AI or the storage, or run up a bill.
- One free plan with the same limits for everyone.
- Inbox links are sorted weekly, even if the app is never opened.
- AI and embedding work is batched wherever nobody is waiting for it.
- No single database row or index that every user has to share.

**Non-goals:** payments or paid plans, a home machine as a worker (the owner may add one later), native apps, partitioning or sharding the database now.

**This has failed if** an automatic move loses someone's edit, a link moves again after the person undid it, someone's saves go to an AI service before they agreed, or one user can use up everyone's allowance.

**Constraints:** free tiers only. The owner runs all deploys. Guests keep everything except AI. The rules in `CLAUDE.md` apply.

## Approaches

| Approach | Trade-off |
|---|---|
| **Cloudflare Workers AI (picked by the owner)** | Always on and needs no user key. The daily allowance is small and shared. |
| Home machine (Mac or Dell) | No daily cap, but slow and offline whenever the machine is. Left out for now. |
| Users' own Gemini keys only | Costs nothing, but the server can't sort for anyone. Kept only for plans and nudges. |

## What the free tiers allow

Cloudflare gives 10,000 neurons a day (reset 00:00 UTC). Estimates, assuming about 1,600 tokens in and 100 out for a live sort, and 3,500 in and 800 out for a batch of 20:

| Work | Llama 3.1 8B (fp8-fast) | Granite 4.0 micro |
|---|---|---|
| One live sort | about 10 neurons | about 3.5 neurons |
| One link in a batch of 20 | about 2 neurons | about 0.7 neurons |
| One embedding (EmbeddingGemma 2, 100 tokens) | about 0.015 neurons | same |

- **Live AI capacity is similar to today's:** about 600 live sorts a day with Llama, or 1,700 with Granite, against today's cap of 600 calls. The gains come from batching and embeddings.
- **Enough for thousands of users, with limits:** 4,000 neurons a day of batch work sorts about 14,000 links a week with Llama, or 40,000 with Granite, before counting links the neighbour vote settles for free.
- **Database size is the tighter limit.** Measured on synthetic rows: a link and its indexes take about 1.2 KB. Its embedding adds 1.7 KB as `halfvec(768)`, 0.7 KB as `halfvec(256)`, or 4.3 KB as today's `vector(768)`, before today's vector index. 500 MB therefore holds very roughly 160,000 links at 768 or 240,000 at 256.
- Supabase Free: 500 MB database, 50,000 monthly users, 200 realtime connections, 2 million realtime messages, 500,000 function calls. Functions run for up to 150 s with 2 s of CPU.

## Part 1: database and sync

1. **Drop the shared vector index.** Remove `links_embedding_hnsw`. The existing search functions then scan one user's rows exactly, so results are complete and cost depends only on that user's library.
2. **Drop unused indexes:** `folders_user_updated`, `links_user_updated`, `plans_user_updated` and `links_user_normalized_url`. No query uses them.
3. **One sync signal per write, not per row.** The `sync_state` triggers become statement-level, so a 200-row push makes one update. Writes that don't change `synced_at`, such as storing an embedding, send no broadcast. They still update `sync_state`, which holds the counters.
4. **Private broadcast instead of `postgres_changes`.** The trigger calls `realtime.send` on `sync:<user id>`. A policy on `realtime.messages` limits each user to their own topic. The app drops its connection after 5 minutes hidden and reconnects when shown, because the free plan allows 200 at once. Polling stays as the safety net.
5. **Storage limits.** See Security and limits.
6. **Old cached apps keep working.** The `sync_state` publication stays for one release.

### Automatic moves never beat a person's edit

Sync keeps the row with the newest `updated_at`. An automatic move therefore sets `updated_at` to the **old value plus 1 ms**, never to now:
- Devices with no local change see a newer row and accept the move.
- Any real edit, even one made offline before the move, has a later time and wins. The link may return to the Inbox, but nothing typed is lost.

The write also requires that the link is still in the Inbox, its `updated_at` is unchanged since it was read, and the target folder still exists.

## Part 2: shared AI

**Embeddings get their own table.** `link_embeddings(user_id, link_id, embedding, hash, model, sort_tried_at)`, primary key `(user_id, link_id)`, cascade from `links`, plain storage. Users can read their own rows; only the service role writes. The model is EmbeddingGemma 2, which costs about a seventh of BGE-M3 and uses the text format the prompts already have. The size is `halfvec(768)`, or `halfvec(256)` if the test below shows at most 2 points lower accuracy. The old column is dropped, and `set_link_embeddings` and the `embed` action accept old calls and do nothing.

**Check the change limit first.** The `embed` action must check the daily change limit before calling the AI.

**No global counter rows.** Replace `ai_admit`. Each user has their own bucket and daily row. Total spend is added to one of 16 random shard rows per UTC day and read as a sum. A small overshoot is fine because Cloudflare enforces the real limit.

**Provider.** A server-only Workers AI client sits in `supabase/functions/_server/`, called over Cloudflare's REST API with an account ID and token stored as function secrets. Prompts, schemas and validators stay in `_shared/`. The browser keeps its Gemini client for own keys. The project's Gemini key and the allowlist are retired.

**Choosing the model.** A script tests Granite 4.0 micro, Llama 3.1 8B and GLM-4.7-Flash (thinking off) and both embedding sizes on links the owner has already filed, from a backup file that is never committed. The first run, on 87 links, found no model right on 90% of its confident moves (38 to 44%), so the owner decided on 2026-12-25 that a model only suggests and the neighbour vote alone moves links. The second run kept Granite and 768 dimensions: with three folders offered, a model costing three times as much added 4 points. Now the vote has to be right on 90% of its moves, and the model is the cheapest one with good suggestions. Only some models officially support JSON mode, so validators must handle bad output from any of them.

**Who uses what**

| Person | Sorting, search, similar saves, recap | Make a plan, AI-written nudges |
|---|---|---|
| Guest | None. The app offers sign-in | None |
| Signed in | Cloudflare | Own Gemini key only |

Guests lose AI even with their own key, as the owner decided. The on-device AI code (`localVectors.ts`, the `vectors` store and the Gemini paths for sorting and search) is removed. Signed-in embeddings always come from Cloudflare, because vectors from different models can't be compared. A guest's saved key stays in their browser and works again for plans and nudges after sign-in.

**Agreement first.** `user_ai(user_id, agreed_at, ai_enabled, weekly_sort, next_sort_at)`. No signed-in user's data goes to Cloudflare until they accept a short notice, including current allowlist users. After that, weekly sort is on, with its own switch. These choices live on the server, since today's AI switch is stored per device. Users can change their choices but not `next_sort_at`. Turning AI off stops all server AI for that account and deletes its waiting jobs. Someone who hasn't agreed gets a distinct error code, which old app versions treat as "add your own key".

**Budget split.** 6,000 neurons for live use and 4,000 for batch. From 20:00 UTC, batch may use whatever is left. When live runs out, saving still works and the link waits for the next day.

### Every save is sorted

The server does the sorting, so nothing depends on the app staying open.
1. When a link arrives in the Inbox, a database trigger adds a `sort` job in the same transaction as the save.
2. After syncing, the app asks the `ai` function to run its own waiting jobs now. If it doesn't, the scheduler does within about a minute.
3. The server embeds the link and checks its nearest filed neighbours. This is nearly free and has no daily limit. It calls the model only if that is unclear or the link has no title.
4. The result reaches every device through sync. The app shows today's "Moved to X" message with Undo and Change if it happened in the last 2 minutes.
5. If the person or the whole service is over its limit, the job waits until 00:00 UTC. It is never dropped.

Links saved straight into a folder are never moved. They only get a missing title or tags.

### Limit reached pop-up

When someone passes their daily limit, a small warning pop-up appears and disappears after 5 seconds:

> You've reached today's AI limit. New saves will be sorted after it resets at 6:00 PM.

It shows the reset time in local time. For search, recap and the other actions the second sentence is "It resets at 6:00 PM." It uses the existing toast with the alert role, so it doesn't block the screen and screen readers announce it. For saves it shows once a day; for an action the person tapped it shows every time. If the whole service is out of allowance, it says "Backpocket's AI is busy today" instead of blaming the person.

## Security and limits

**What protects the owner's money.** While both Cloudflare and Supabase stay on free plans, use past the allowance fails instead of being billed. The daily budget below is a second stop. Before moving either to a paid plan, set its spending limit first.

| Limit | Value | Stops |
|---|---|---|
| Model calls per person | 30 a day, burst of 5, then 1 every 6 s | One heavy user |
| Weekly sort per person | 40 model-sorted links a week | Huge Inbox imports |
| Searches per person | 200 a day | Scripted searching |
| Embeddings per person | 500 links a day; the rest wait | Bulk re-embedding |
| Accounts under 24 hours old | 10 model calls a day each, and 25% of the live budget together | Farms of new accounts |
| Everyone together | The daily neuron budget | Everything else |
| Stored rows per person | 10,000 live links, 500 live folders, 200 live plans, and twice that counting deleted rows | Filling the database |
| Stored size per person | 30 MB, with each plan's items at most 256 KB. Search data (embeddings) is not counted | Filling the database |
| Changes per person | 50,000 rows a day, each write costing at least 10, and 100 MB written a day | Write floods |

- **Counting:** one database call checks and charges the limits before any model call, with that person's row locked, so parallel requests can't slip past. A retry isn't charged to the person again but does count toward the global budget.
- **The client is never trusted.** `sort` and `embed` jobs read links and folders from the database for the verified user. The app can't send text to be sorted, so the AI can't be used as a free chatbot. Request size is capped.
- **Link text is treated as data.** Model output can only name one of that person's own folders, and its title, tags and new folder name are length-limited.
- **Secrets** (Cloudflare token, worker token) live only in function secrets and Vault. The Cloudflare token allows Workers AI only. The release check that blocks Google keys in the bundle also blocks the names of these secrets.
- **Private tables:** jobs, budgets and limits have RLS on and no policies, so only the service role can reach them.
- **Off switch:** `AI_SHARED_ENABLED=false` stops all shared AI at once. Jobs wait.
- **Dashboard settings the owner must check:** Google is the only sign-in method, and email and anonymous sign-ups are off. Otherwise anyone can create accounts in bulk with the public key.

**What this doesn't fully stop:** someone can still flood the free service with plain requests and use up Supabase's monthly function calls or data transfer. That could slow or pause Backpocket, but it can't create a bill on the free plan.

## Reliability

| Failure | What happens |
|---|---|
| Network error, timeout or 5xx from Cloudflare | Up to 5 tries: after 30 s, 2 min, 10 min, 1 h, then 6 h, with some randomness |
| Bad reply from the model | One retry, then the link stays in the Inbox for the weekly sort |
| Cloudflare down (5 failures in a row) | All calls pause for 5 minutes, then one test call |
| Daily allowance used up | Jobs wait until 00:00 UTC and don't use up a try |
| Worker crashes | Its lease ends after 3 minutes and another worker picks the job up |
| Same job run twice | The move only applies if the link is unchanged, so the second run does nothing |
| App request fails | Up to 2 quick retries for network errors and 5xx, never for limits |

After 5 failed tries a job is marked failed, and the weekly sort tries the link again. A small view shows waiting jobs, the oldest job, failures and neurons used today.

## Part 3: jobs and the weekly sort

**Queue.** One table: `ai_jobs(id, kind, user_id, link_ids, dedupe_key unique, run_after, attempts, leased_until, worker)`. Workers claim rows with `for update skip locked` and a lease, so a crashed worker's jobs return to the queue. A plain table is used instead of Supabase Queues because jobs need de-duplication.

| Job | Made by | Work |
|---|---|---|
| `embed` | Trigger when a link's title, note, caption, tags or URL changes, for users who agreed | Up to 50 links per call, mixed across users. Agreeing also queues that person's existing links, behind new saves |
| `sort` | A new Inbox link (runs at once), and the scheduler once a week per user | Neighbour vote, then the model for one new link, or `classify` jobs for a weekly batch |
| `classify` | `sort`, for unclear links | Up to 20 links of one user per model call |

Every minute, `pg_cron` calls a `jobs` Edge Function if work is due. It works for up to 100 seconds. It uses its own random token, not the Supabase secret key, because `pg_net` briefly stores request headers in the database.

**Weekly flow.** This is the safety net for links that sorting on save left unclear, such as those saved before a fitting folder existed.
1. `next_sort_at` starts at a random point in the week, so load is spread evenly. Each run adds 7 days.
2. **Eligible links:** live, in the Inbox, saved over an hour ago, with no AI result or a result of `kept`, and not tried by the weekly sort in the last 28 days (`sort_tried_at`, kept off `links` so it never triggers a sync). Links that were undone, rejected, changed or have a suggestion waiting are never touched.
3. Missing embeddings are made first. Embedding text leaves out the folder path, so the current folder doesn't bias the result.
4. **Neighbour vote:** compare with the 8 nearest filed links. Move if at least 3 are in the same folder and it holds at least 70% of the similarity weight. These numbers are tuned with the model test above.
5. **Model:** unclear links go in batches. Folders and links are numbered in the prompt instead of using long IDs, which cuts output cost.
6. Never move on the model's word: show up to three folders to tap: the closest saves', the model's and the next closest. One of the three was right for 76% of the owner's links, the model's alone for 34%. (Changed on 2026-12-25. In the first test on the owner's 87 filed links the models were at least 0.8 sure of 95% or more and right on 38 to 44%, while the vote was right on 12 of 14.) Folders are never created automatically. Typed titles and tags are never replaced.

**What people see**, at the top of the Inbox after a sort:

```
Sorted 14 saves into 5 folders this week
[Review]  [Undo all]                    [x]
```

This comes from `ai_meta` on the links (`source: 'weekly'` and a run ID), so it needs no new table and works on every device. Undo returns a link to the Inbox and marks it `undone`. Settings gets a "Sort my Inbox every week" switch.

**Duplicate warnings** now check when the sorted link comes back through sync, since the server makes the embedding.

## Privacy and copy

`privacy.html`, `index.html`, `README.md` and the AI notice must say that AI needs an account and uses Cloudflare. Cloudflare states that it doesn't train on this content or keep it after standard requests. Update the affected rules in `CLAUDE.md`. Deleting an account removes all new rows.

## Growing

| When | Change |
|---|---|
| Near 500 MB, or 200 devices live at once | Supabase Pro, from $25 a month |
| Batch work regularly waits over a week | Pay Cloudflare $0.011 per 1,000 neurons |
| One job run a minute isn't enough | Start several `jobs` calls a minute; leases already make this safe |
| Tens of millions of links | Partition `links` and `link_embeddings` by user, purge old deleted rows, add read replicas |

**Follow-ups**
- Purge old deleted rows. They count toward the total cap, so a full account can reach 20,000 links by using "Replace library" repeatedly.
- The app's one-time repair, which uploads rows the server never got, relies on the server never purging deleted rows. Before any purge, remove that repair, or it would bring purged rows back.
- Let a guest connect an account when the server refuses some of their rows, with those rows left waiting on the device. Today one refused row stops the whole first upload.
- When a first upload starts over because another tab saved something, send only the rows that changed since the last pass, and the deletion of any row that was already sent. Today the whole library goes again, which counts toward the daily change limit, and a link deleted in those seconds comes back.

Rough scale check: 1 million users with 10 new Inbox links a week, all sent to Llama in batches, is about 21 million neurons, or $230 a week. The neighbour vote should lower that.

## Done when

- Tests cover the +1 ms rule, eligibility, neighbour vote, batch validation, budget split and limits.
- Against a local Supabase: an offline edit survives an automatic move, an undone link never moves again, one user can't read another's embeddings or sync channel, two workers never process the same job, and nothing is sent for a guest or a user who hasn't agreed. 50 parallel requests from one person never get more than 30 model calls. A save made while Cloudflare is failing is sorted after it recovers. A link over the limit is sorted after the reset.
- With 5,000 synthetic users and 250,000 links, claiming jobs and searching a 5,000-link library each take under 100 ms at the 95th percentile.
- `npm test`, `npm run typecheck` and `npm run check:functions` pass.

## Order

Three separate plans, each shippable alone: Part 1, then Part 2, then Part 3. The queue, `embed` jobs, sort on save, limits and retries are all in Part 2. Part 3 adds only the weekly schedule and its Inbox card. The owner gets the exact deploy commands with each part.

## Left to the builder

Function and file names, exact SQL, retry timings, card styling within existing tokens, and the wording of the notice.
