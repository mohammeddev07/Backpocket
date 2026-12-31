# Labelling rule: what counts as the right folder

Version 1, 2026-12-30. Used to label the golden set for folder sorting.

## The question

For each saved link: **if I went looking for this in a month, which folder would I open first?**

Answer for how you would use the link, not for what it is about on paper.

## What you label

| Field | Value |
|---|---|
| `expected` | The one folder that answers the question. Empty for `new` and `unclear`. |
| `also_ok` | Other folders you would not call a mistake. Usually empty. |
| `case` | One of the four below. |
| `why` | One short line, for anything that is not `clear`. |

| `case` | When | A correct answer from the app |
|---|---|---|
| `clear` | One folder is plainly right | That folder |
| `either` | Two or more are equally fine | `expected` or any in `also_ok` |
| `new` | No folder you have fits | Offers a new folder and does not move it |
| `unclear` | What the app can see does not say what the link is | Leaves it in the Inbox |

## Deciding between folders

Apply these in order and stop at the first that settles it.

1. **Your note wins.** If your note says why you saved it, file by that.
2. **Purpose beats topic.** A recipe video saved to cook goes with recipes, not with videos.
3. **The narrower folder wins.** If a subfolder fits, choose it over its parent.
4. **Still tied:** mark it `either`. Do not flip a coin and call it `clear`.

## What you may look at

Label from what the app is given: web address, site name, title, your note, the shared caption and tags.

- If you have to open the link or remember it to know what it is, and none of those say so, it is `unclear`.
- Ignore titles and tags the AI wrote.
- Do not look at what the app suggested before you decide.
- Do not treat the folder a link sits in now as proof. Check it against this rule.

## Which links go in

- Saved links only, one per web address. The Inbox is not an answer.
- Keep some of every case. A set with only `clear` links will score too well.
- Put aside about 30% as the **test** part. The rest is the **dev** part. Tune on dev only, and look at test only to confirm a change.

## Checking the rule itself

After labelling, wait a few days, then relabel 30 links without looking at your first answers. Count how often `expected` matches.

Below 27 of 30, the rule or the folders are unclear. Fix that before blaming the model: the app cannot be expected to agree with you more than you agree with yourself.

## Changing the rule

Raise the version number, note what changed, and recheck the links the change touches. Scores from different versions are not comparable.
