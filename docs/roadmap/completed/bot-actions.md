# Bot actions: tune the search from Trello

User-facing version: [user-guide.md](../../user-guide.md). This file is the design: decisions, rules and corner cases.

**Problem:** the bot has many narrow commands (`cv`, `needs`, `legit`, `open`, …) that answer one question and stop.
*"Is this still open?"* reports "looks closed" and leaves the card where it is. *"Why do I see this card?"* reads only
the card, so it repeats the card's own summary. The users are not technical; they want the board kept current and the
search explained and fixed.

**What we want:** a small set of actions, triggered by plain words, built around what the boards are for: **finding**
jobs (nightly runs with ranked, summarised cards), **organising** them (lists), and **tuning the search** (explain with
the real filters, say what to change, re-apply).

## Out of scope

- **Applying:** tailored CVs, cover letters, application answers, interview prep, company research. These are done
  with career-ops in Claude Code ([application-help](application-help.md), [MCP](mcp-for-claude-code.md)).
- **Editing the Config board:** the bot never edits Profiles or settings cards. It says what to change.
- **Moving cards when told what happened** (*"I applied"*, *"they rejected me"*): that is a Trello drag, done by you.
- **Undo** ([undo](undo.md)). Follow-up drafts (dropped).

## Boards

Two boards ([config-board](config-board.md) merges today's Profiles and System boards):

- **Config:** one list per profile with its fixed cards ([cards.ts](../../../src/config/cards.ts)), plus a **Config**
  list (settings, sources) and a **Runs** list (run status cards).
  - Profiles keep their fixed cards for now: deterministic, controllable filters. Free-form notes in brackets are fine
    inside any answer (`Avoid: Werkstudent (unless it's a paid internship for fresh graduates)`); the compile model
    reads them. Numbers like `(10)` after an example are plain text.
  - The Feedback card is removed; feedback happens on job cards (*not for me*).
- **Jobs**, left to right:
  - **Run columns**, one per run, named by start time (`Nov 17 · 12:12`), each headed by its `ℹ️ Run · 252 new ·
    1907 filtered · 120 deferred` card. A second run on the same day makes a second column.
  - **To apply**, **Applied**, **Interview** (any later stage; a rejection after an interview goes to Rejected),
    **Rejected** (an explicit no after applying), **Closed** (stopped accepting applications before you applied),
    **Irrelevant** (refilter moved it: it no longer passes your Config).
  - The bot creates any missing list of these, in this order, on first use. `Dismissed` is removed from onboarding.
- **`Interesting` label:** on every card that ever entered To apply; a Trello automation rule, not bot code
  ([interesting-label](interesting-label.md)).

## Rules

1. **One reply, on the card where you asked.** Each card's comments are their own conversation (a reply takes 10–30
   s, so many run in parallel). Work done elsewhere is summarised in that reply, with links.
2. **Act first, then explain.** No `yes`/`no` confirmation step: every action runs at once. The bot only does things a
   person can reverse by hand: move cards between lists, add comments. The `yes`/`no` builtins and the proposal
   machinery are removed.
3. **Never edit text** of job cards or Config cards.
4. **Moves happen only in refresh and refilter.** Every moved card gets a comment saying why.
5. **"Why" answers see the filters.** Context for every answer on a job card: the card, its filter trace (below), the
   profile it matched, the current compiled filters and rubric, the cut-off, and whether the Config changed since the
   card was made:
   - The card's creation time comes from its Trello id (exact to the second); Config edits from the Config cards'
     Trello action history.
   - **No Config edit since:** past and present are the same. The bot reasons with today's filters: which words matched,
     what to add or remove, on which card.
   - **Config edited since:** the reply names the edited cards, explains the card from its trace (the past), then says
     what today's filters would do (the present, as in *would this pass?*).
   - No trace (older cards): today's filters, and the reply says so.
6. **Plain words.** Free text goes to the router, which picks one action, answers, or asks one clarifying question.
   Shortcut words exist; help shows example sentences, not verbs. English only.
7. **Untrusted input stays data:** job text, web pages and comments never steer the bot (unchanged security model).
8. **The reply's marker line is invisible** ([hide-reply-marker](hide-reply-marker.md)).

## Minimum score

A **Minimum score** setting on the Config list, default 4 (of 10).
- The nightly run writes no card for a job scoring below it; such jobs count as `filtered`, with the rule
  `SCORE_BELOW_MIN`.
- Refilter moves a card to Irrelevant only when its new score is at least 1 below the minimum, so model wobble on a
  borderline card does not move it back and forth.

## Filter trace

Each new card stores, in its description head, how it got there. Example:

```
**Profile:** Climate projects
**Found by:** LinkedIn search "Projektmanager Klimaschutz", Berlin
**Passed:** place "Berlin" (kept) · title "Projektmanager" (role) · no excluded words · full-time (accepted)
**Score:** 7/10 (minimum 4)
```

- Written by the run from the filter results it already has; no extra model call.
- One line each, like the other head lines, so posting text cannot fake them.
- No migration: cards from before have no trace, and the bot says it is using today's filters instead.

## Actions

Status: **built**, **change** (built, behaves differently), **new**. Shortcut word in brackets.

### Search and board upkeep

| Action | You write, where | What happens | Status |
|---|---|---|---|
| Search now (`run`) | *"search again"*; anywhere | Starts a run now: new column with its ℹ️ Run card, then refresh. | built; refresh added |
| Nightly run | none | New column, then refresh. Refresh gets a fixed share of the run's time budget. | change |
| Last run (`last`) | *"what did the last run find?"*; anywhere | The latest run's numbers and a link to its column, with the deferred reasons (below). | change |
| Refresh (`refresh`) | *"refresh"*, *"tidy the board"*; anywhere | Checks each card in open run columns and To apply: is the posting still accepting applications? Closed ones move to Closed with *"Posting closed on Dec 21"*. Reply: how many moved, with links. | new |
| Is this still open? | *"is this still open?"*; a job card | Same check for this card. In a run column or To apply, a closed posting moves to Closed. In Applied, Interview, Rejected: report only. | change (today `check`, report only) |

Refresh corner cases:
- Unknown answer (site down, blocked): the card stays, counted as "couldn't check".
- LinkedIn postings use the quick-retry fetch; the time budget stops cleanly and the next refresh continues.
- Archived run columns are skipped.

### Tune the search

| Action | You write, where | What happens | Status |
|---|---|---|---|
| Why is this here? | *"why do I see this card?"*; a job card | From the trace: profile, search, filters passed with the matched text, score vs minimum. Then what would keep jobs like it out: which Config card, what to write. | change |
| Why didn't I get this? (`why <link>`) | *"why didn't I get https://…?"*; anywhere | Investigation, in order: already on the board (link)? Is the site in Sources, and does the title match any search term? If not, which source or term to add. Which filter drops it today, with matched text and the Config card it came from. | change |
| Would this pass? | *"would this card stay if I refilter?"* on a job card, or *"would https://… pass?"* | Today's filters and score on this one job: stays or goes to Irrelevant, and why. Changes nothing. | new |
| Not for me | *"not for me, too senior"*; a job card | Reply with the exact change: which Config card (link), which line to add or edit, in the user's words. Nothing written elsewhere. | new |
| Similar titles | *"what other titles should I search?"*; anywhere | Titles close to "Role names I'd take" and to cards in To apply, one line why each. | new |
| Refilter (`refilter`) | *"refilter"*, *"I changed my profile, apply it"*; any Jobs card or a ℹ️ Run card | Compiles the current Config; applies filters and the score to the saved descriptions of every card in open run columns (not To apply). Cards that no longer pass move to Irrelevant with a comment naming the rule or score. Cards refilter moved there that pass again move back to their column. Reply: moved out / back per column, top reasons with counts and examples. | change (#106 archives and asks first) |

Refilter corner cases (most carry over from #106):
- Never touched: cards you moved into Irrelevant yourself, cards in Applied/Interview/Rejected/Closed, ℹ️ Run cards,
  archived columns.
- Moving back: only cards whose newest refilter comment is the bot's own move, and whose last move into Irrelevant was
  the bot's. If the original column is archived, the card stays in Irrelevant.
- Each card is re-read right before the move; one the user moved or archived meanwhile is skipped.
- Refuses while a run is active.
- One overall time limit inside the reply timeout (300 s); partial work is reported and asking again continues.
- Comment history read up to 1000 comments per card.
- Counts once against the daily request limit. Cost: one compile plus one scoring call per card. Old jobs are rescored, which drops the product rule "old jobs are
  never rescored".

### Talk to it

| Action | You write, where | What happens | Status |
|---|---|---|---|
| Questions | anything about this card, the Config, filters, settings, runs; anywhere | An answer, with rule 5's context. Off-topic: says what it can help with. Never acts. | built; context widened |
| Help (`help`) | *"help"*, *"what can you do?"* | Example sentences per group above. | change |

## Deferred jobs

`deferred` counts jobs that passed the first filters but were not reached this run. They come back only if their
source lists them again next run (each scan starts with an empty history), so some are lost.
- The ℹ️ Run card and *last run* split deferred by reason: LinkedIn description cap, fetch cap, scoring cap, out of
  time. If one reason dominates (say the LinkedIn cap), the fix is a setting, not code.
- Keeping deferred jobs for the next run: [deferred-first](deferred-first.md).

## Removed

`cv`, `needs`, `company`, `legit`/`open` (merged into refresh), `deep`, `feedback`, the Profiles-card `check`, the
`yes`/`no` confirmation step, the Feedback card. Profiles card changes (Active, naming) wait for
[profiles-cleanup](profiles-cleanup.md).

## What changes elsewhere

- INVARIANTS.md rule 11 becomes: the bot never edits card text, and moves cards only in refresh and refilter.
- product.md "old jobs are never rescored" is dropped.
- The scope guard ([scoped.ts](../../../src/trello/scoped.ts)) gains a list move, limited to the moves above.

## Left to the builder

- How refilter marks its moves (a marker comment plus Trello's action history works, as in #106).
- Reply wording; how much filter and rubric context fits a model call.
- The refresh share of the nightly budget.

## Result

Built in nine PRs on branch `bot-actions` (#108–#115 plus this docs PR).

**Built as designed:** filter trace on new cards (head lines); `why-here`, `would-pass`, `not-for-me`, `similar-titles`, `explain_filter` (`why <link>`); `refresh`/`check` (liveness); `run`, `last`, `refilter`; router dispatches plain-word requests; `help` shows example sentences; below-minimum jobs become cards directly in Irrelevant; refilter returns them when they pass again; reply marker hidden with ZWNJ link (#112).

**Changed from design:** refilter no longer touches To apply. refilter re-scores a card only when a Config card was edited since the card was created or last moved by refilter; for cards with a stored score, the stored value is compared directly against `min_score` without a model call. This handles `min_score` changes without a Profiles edit and makes reruns cheap. When the Irrelevant scan is cut short, the bot embeds the last-processed card ID as a resume cursor in its reply marker; the next refilter reads board comments to find it and skips already-processed cards. User-dragged cards (last list change to Irrelevant was by the user, not the bot) are never moved back. refresh checks To apply first, then run columns oldest-first.

**Dropped from design:** `cv`, `needs`, `company`, `feedback` application commands; `yes`/`no` confirmation step. `check` is liveness only (no score report on the card). Side-effect actions run only when the user's words are an instruction, not a question.

**Edge case added:** when the marker comment fails twice on an Irrelevant card, the card stays visible and a warning names it; `refilter` cannot restore it. If a bot-placed Irrelevant card has an unreadable marker, the reply mentions it in an aggregate line.
