# Refilter design

Status: built ([refilter.ts](../src/bot/refilter.ts)).

## Why

A run writes job cards into timed run columns on the Jobs board. After the user edits the Profiles board — tightening
places, adding exclusions, raising the minimum score — they want all open run columns updated without a
new scan, and without losing jobs for good.

## Goals and non-goals

- **Goal:** one `/bot refilter` command applies the *current* Profiles board to every open run column.
  Cards that no longer match move to Irrelevant. Cards moved to Irrelevant by this bot (or placed there as below-min by
  the run) come back when the new rules accept them.
- **Goal:** nothing is lost. Irrelevant is a Trello list; the user can see and move cards back any time.
- **Non-goal:** new jobs. The command never scans the web.
- **Anti-goal:** touch a card the user moved or archived by hand, or one in To apply/Applied/Interview/Rejected/Closed.

## Behaviour

**Which cards are in scope:** cards in every open run column whose name matches `isRunColumnName` (e.g. "Nov 17 ·
01:00"). To apply, Applied, Interview, Rejected, and Closed are never touched. The ℹ️ Run status card is
skipped by `isRunSummaryTitle`.

**Inputs per card:** key, company, title, location, and description from `parseJobCard`. Rules that need employment
type (which cards don't carry) never apply and never reject. Text rules see the saved description, which may be
shorter than the original posting.

**Move-out (to Irrelevant):** a card whose location, text, or company fails the filter, or whose score is below
`min_score`, gets a comment posted before the move:
```
career-cards: moved to Irrelevant by refilter · RULE: "evidence"
[‌](https://career-cards.invalid/refilter/<originListId>)
```
The invisible ZWNJ link's URL encodes the origin list id.

The nightly run also places below-min jobs directly in Irrelevant with the same marker, so refilter can restore them if the minimum score is later lowered.

**Move-back (from Irrelevant):** a card in Irrelevant is restored to its origin list when all of these hold:
1. Its newest bot refilter comment is a move-to-Irrelevant marker.
2. The most recent list-change action into Irrelevant was by the bot, after that marker.
3. The card now passes the filter *and* scores at or above `min_score` (see re-score rule below).
4. The origin list (from the marker URL) is still open (not archived).
5. A re-read right before moving confirms the card is still in Irrelevant and not archived.

The move happens first; the comment `career-cards: moved back by refilter · passes your Config again · score n/10` is
posted after.

**Score:** a card's score is the one in its newest scored refilter comment (`SCORE_BELOW_MIN: "n/10"` on a move out,
`score n/10` on a move back), else the trace line `**Score:** n/10` in its description. It is compared with today's
`min_score`, so a changed minimum applies at once, both ways, with no model call. The model re-scores a card only when
it has no score, or a Profiles card was edited after the newer of the card's creation and its latest refilter comment.
If the Profiles history can't be read, every card is re-scored and the error is logged.

**Never touched:** archived cards; cards in To apply/Applied/Interview/Rejected/Closed; cards the user rescued — the
user's last list change came after the bot's last placement in Irrelevant — for filter and score alike; cards the user
moved into Irrelevant; cards whose origin list is archived.

**Overlap:** the command refuses while a run is active (checked via `RunStarter.isRunning`).

**Order and resume:** cards are checked in one fixed order: run columns newest first, then Irrelevant; within a list,
newest card first. Cards go in chunks of 20, each planned, scored and moved before the next. All time limits come from
one 240 s deadline: planning and scoring stop 90 s before it, moves at it. The first card is still checked when the
compile ran late, with 30 s to score it, unless under 60 s are left: then the reply says it ran out of time and the
cursor stays as it was. Everything before the first card not finished is done; the reply counts the rest ("N cards not
checked yet; ask again to continue") and its invisible marker ends `?refilter=<listId>.<cardId>`, the last finished
card. A full pass writes `?refilter=done`. Static and plain-words refilters write it alike. The next refilter reads only
the newest bot reply carrying that parameter (Jobs board and System › Runs, last 7 days) and continues right after that
card, or starts fresh on `done`, on none, or if that list is gone. Markers in other members' comments are ignored.

**Cost:** one profile compile; a scoring call only for cards that need a re-score (above).

## State

The only state is in Trello: the marker comment on each card, and the resume point in the bot's reply marker. The marker's invisible ZWNJ link `[‌](https://career-cards.invalid/refilter/<listId>)` carries the origin list id; `parseMoveMarkerOrigin` extracts it. `movedToIrrelevantByBot` double-checks both the comment and the action history to guard against a user manually moving a card while a bot marker exists.

## Decisions

- **Moves instead of archives.** The original design archived cards (hid them from view). Moving to Irrelevant is more
  transparent: the user sees the cards, can move them back manually, and the bot can restore them in one step without
  an unarchive.
- **Acts immediately without confirmation.** The scope is predictable (filter + score), and the user can undo by
  loosening the filter and running again. The old `/bot yes` step is removed.
- **Scoring applies at restore.** A card restored from Irrelevant must still score at or above `min_score`; if the
  score is too low, it stays in Irrelevant even when the filter passes.
- **The last score refilter gave wins over the trace.** Otherwise a card re-scored low after a Profiles edit would come
  back on the next refilter by its old trace score.
- **No state outside Trello.** The marker comment is the only record; no external database or file.
