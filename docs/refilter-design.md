# Re-filter a run's column: design

Status: built ([refilter.ts](../src/bot/refilter.ts)).

## Why

A run can write hundreds of cards into one column. The user then edits the Profiles board and wants that column
narrowed (or widened again) without a new scan, and without losing anything for good.

## Goals and non-goals

- **Goal:** one `/bot` command applies the *current* Profiles board to one run column's own cards. Cards that no longer
  match are hidden. Cards the command hid earlier come back when the new rules accept them.
- **Goal:** nothing is lost. Hiding is archiving, and the bot only restores what it hid itself.
- **Non-goal:** new jobs. The command never scans, so a column never gains a job it did not have.
- **Non-goal:** new scores or facts. Scores stay; only the filter rules run again.
- **Anti-goal:** a card the user archived or moved by hand must never be touched.

## Approaches

1. **A confirmed bot command with a dry run (chosen).** `/bot refilter` on the run's status card (System › Runs) or the
   column's ℹ️ Run card (Jobs). The bot compiles the current Profiles board, applies the filter to the column's cards,
   replies with what it would hide and restore, and does it after `/bot yes`.
2. **Re-run the pipeline for one column.** Reuses the run code, but scans the web again, so new jobs creep in and it costs
   up to an hour. Rejected: it breaks "only this column's own cards".
3. **A Trello button or label.** No bot reply to explain the effect. Rejected: the user can't see what will change.

## Behaviour

- **Which column:** the status card's run start gives the column name (`runColumnName`); on an ℹ️ Run card it is the card's
  own list. If the column is gone, the bot says so.
- **Inputs per card:** the key line, company, title, location and description from the card (`parseJobCard`). Rules that
  need data a card doesn't hold (employment type) don't apply and never reject. Text rules see the saved description,
  which can be shorter than the posting.
- **Dry run:** the reply gives "hide N, restore M, unchanged K", the top rules with counts, and up to three examples per
  rule (`dropLines`). If both numbers are 0, it says nothing would change and asks nothing.
- **Hide:** archive the card and comment `career-cards: hidden by re-filter · RULE: "evidence"`.
- **Restore:** only a card that is archived, still in that column, whose newest bot re-filter comment is such a hide
  marker, and whose newest archive was the bot's own, made after that marker. An open card with that marker was brought
  back by the user and is left alone. A failed archive gets a `career-cards: re-filter hide cancelled` comment.
  It is unarchived and gets `career-cards: restored by re-filter`.
- **Never touched:** archived cards without a hide marker, cards the user moved to another list, the ℹ️ Run card, and
  cards of other columns.
- **Dedup:** a hidden card keeps its job key, so the next run does not post that job again.
- **Overlap:** the command refuses while a run is active or its state is unknown, by the check `run` uses
  (`RunStarter.isRunning`: the platform's active job run, or locally the child and the run lock in `src/run/lock.ts`).
- **Cost:** one profile compile (one attempt, as in `/bot check`), counted as a model request. No scoring calls.

## Decisions for the owner

- **A bounded exception to "the bot never changes existing cards".** Archiving already exists for old run columns; this
  adds *un*archiving, only for cards carrying the bot's own hide marker, only after `/bot yes`. The scope guard gets a
  separate `restoreCard`, which refuses unless that marker is the newest bot comment.
- **No state outside Trello.** The hide marker comment is the only record.

## Left to the builder

The exact reply wording; whether `refilter` gets a German alias; chunking and time-boxing the archive loop (see
`archiveRunCards`); tests with a fake Trello for hide, restore, user-archived and moved cards, and the active-run refusal.

## Related, found while reading the bot

`/bot why exactly do I fit this job?` fails because `why` is a fixed verb that wants a link, so any other text gets
"Use: why <link>". Free text after a fixed verb should go to the router (as `fit why so low?` already does), which can
then pick `fit`. That is a small separate fix ("Free-text bot" in the backlog).
