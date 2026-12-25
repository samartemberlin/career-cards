# Refilter design

Status: built ([refilter.ts](../src/bot/refilter.ts)).

## Why

A run writes job cards into timed run columns on the Jobs board. After the user edits the Profiles board — tightening
places, adding exclusions, raising the minimum score — they want all open run columns (and To apply) updated without a
new scan, and without losing jobs for good.

## Goals and non-goals

- **Goal:** one `/bot refilter` command applies the *current* Profiles board to every open run column.
  Cards that no longer match move to Irrelevant. Cards moved to Irrelevant by this bot (or placed there as below-min by
  the run) come back when the new rules accept them.
- **Goal:** nothing is lost. Irrelevant is a Trello list; the user can see and move cards back any time.
- **Non-goal:** new jobs. The command never scans the web.
- **Anti-goal:** touch a card the user moved or archived by hand, or one in Applied/Interview/Rejected/Closed.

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

The move happens first; the comment `career-cards: moved back by refilter · passes your Config again` is posted after.

**Re-score rule:** refilter calls the LLM for a card only if a Config card on the Profiles board was edited after the card was created (for pass items) or after the card was last moved by refilter (for Irrelevant candidates). If no Config card was edited since then, the stored score stands. This prevents 3↔4 wobble when nothing changed, and makes reruns cheap — already-current cards cost nothing.

**Never touched:** archived cards, cards the user moved after the bot (the most recent list-change into Irrelevant is
by the user, not the bot), cards whose origin list is archived, and cards in Applied/Interview/Rejected/Closed.

**Partial apply:** if the apply budget (`APPLY_BUDGET_MS`) is exhausted or the signal is aborted, the reply says how
many planned moves were not done and asks the user to run refilter again.

**Overlap:** the command refuses while a run is active (checked via `RunStarter.isRunning`).

**Partial scan of Irrelevant:** Irrelevant is scanned newest-first. When the plan budget runs out before all cards are
checked, the reply says how many cards remain and asks to ask again. The next run picks up where the last stopped:
the bot embeds the last-processed card ID as a cursor in the reply marker; the next run reads board comments to find
it and skips newer cards that were already processed.

**Cost:** one profile compile; a scoring batch only for cards without a stored score or whose Config card changed
since creation/last-move. Cards with stored scores and no Config change since are compared directly, making reruns
cheap when nothing has changed.

## State

The only state outside Trello is the marker comment on each card. The marker's invisible ZWNJ link `[‌](https://career-cards.invalid/refilter/<listId>)` carries the origin list id; `parseMoveMarkerOrigin` extracts it. `movedToIrrelevantByBot` double-checks both the comment and the action history to guard against a user manually moving a card while a bot marker exists.

## Decisions

- **Moves instead of archives.** The original design archived cards (hid them from view). Moving to Irrelevant is more
  transparent: the user sees the cards, can move them back manually, and the bot can restore them in one step without
  an unarchive.
- **Acts immediately without confirmation.** The scope is predictable (filter + score), and the user can undo by
  loosening the filter and running again. The old `/bot yes` step is removed.
- **Scoring applies at restore.** A card restored from Irrelevant must still score at or above `min_score`; if the
  score is too low, it stays in Irrelevant even when the filter passes.
- **No state outside Trello.** The marker comment is the only record; no external database or file.
