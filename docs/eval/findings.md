# Folder sorting eval: how to run it and what it showed

First round, 30 and 31 December 2026. The labelling rule is in [labelling-rule.md](labelling-rule.md).

## How it fits together

| Piece | What it is |
|---|---|
| Golden set | `eval-data/labels.csv`, one hand-checked row per link. Git ignores `eval-data/`. |
| Dataset | `backpocket-folder-sorting` in Phoenix, split into `dev` (about two thirds) and `test`. |
| Task | The shipped sorting code: the vote moves a link, otherwise the Inbox card offers folders. |
| Scores | `correct`, `move_right`, `card_has_it`, `new_folder_offered`. |

Phoenix runs on this computer only, and keeps its data in `~/.phoenix/`.

## Running it

Start Phoenix and leave it running:

```bash
PHOENIX_TELEMETRY_ENABLED=false uvx --python 3.12 arize-phoenix serve
```

Load or update the golden set. A changed label becomes a new dataset version:

```bash
fnm exec --using=24 node scripts/eval-dataset.ts <backup.json> eval-data/labels.csv
```

Run today's sorting over it. Set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` in the same terminal first:

```bash
fnm exec --using=24 node scripts/eval-run.ts <backup.json> <run-name>
```

A run makes `<run-name>-dev` and `<run-name>-test`, and prints scores for `dev` only. It uses the account's daily Workers AI allowance.

`scripts/eval-replay.ts` records the one card change tried this round against an older baseline. It needs no model calls, and only works while the dataset version matches that baseline.

## Current baseline

Run `relabelled`, 162 links, including the named folder rule.

| Score | dev | test |
|---|---|---|
| `correct` | 87 of 104 (84%) | 46 of 58 (79%) |
| `move_right` | 19 of 19 | 6 of 8 |
| `card_has_it` | 58 of 73 (79%) | 34 of 41 (83%) |
| `new_folder_offered` | 8 of 10 | 4 of 7 |

Do not compare these with runs made before the relabelling.

## What was tried

| Idea | Result | Decision |
|---|---|---|
| A folder named in the link goes first on the card | Fixed 3 `dev` and 2 `test` links, broke none (first labels) | Kept |
| Skip folder names made only of words under four letters | Totals unchanged on both parts (87 of 104, 45 of 58, on older cards with the current labels) | Kept, to stop everyday words matching |
| Rank the closest saves another way (best match, average, adjusted for folder size) | No better than adding up similarity, on an older neighbour run | Dropped |
| Compare links without their web address | Right folder in the top three fell from 72 to 55 of 92 | Dropped |
| Give saved links their folder name in the comparison text | Top three 72 to 74 of 92, but moves right fell from 19 of 19 to 26 of 29 (89.7%) | Dropped, below the 90% bar |

## Lessons

- One overall score hides problems. Read each case separately: links labelled `unclear` passed just by staying in the Inbox.
- `unclear` means the link cannot be told from what the app sees, not that the folder is hard to pick.
- A perfect `dev` score on a few moves proved little: `test` got 6 of 8.
- Set the bar before running a change.
- Change one thing at a time. A test that changed two needed running again.

## Open

- **Automatic moves are unproven.** 25 of 27 across both parts is too few to say they clear 90%. Add filed links over time and run again.
- **32 labels were picked by Claude,** agreed as a batch and marked in the `why` column. Check them before relying on a small difference.
- **`test` has been used once** to confirm a change. Add fresh links to it as the library grows.
- **A large folder often takes the first card slot when the card misses.** The likely cause, that short titles give the comparison too little to go on, is untested.
