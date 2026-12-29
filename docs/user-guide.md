# User guide

Every night the bot searches for jobs that fit what you wrote on your **Settings** board and adds them to your **Jobs**
board as cards, best first, each with a short summary. You sort them. When the results look wrong, you ask the bot why,
fix your Settings, and re-apply it.

## Your boards

**Settings** has one list per profile (one kind of job you're looking for), named `👤 Profile: My profile`,
with fixed cards you answer in your own words: where you work, roles you'd take,
words to avoid, your dream job, and so on. Notes in brackets are fine: `Avoid: Werkstudent (unless it's a paid
internship for fresh graduates)`. The shared lists — `👤 Deal-breakers`, `👤 Nice to have`, `👤 About me` — hold
cards used by every profile. Its **⚙️ System** list holds the Settings and Sources cards; its **⚙️ Runs** list shows
whether each run worked.

**Jobs**, left to right:

| List | What it holds | Who puts cards there |
|---|---|---|
| `Nov 17 · 12:12` (one per run) | the jobs one run found, best first, under its `ℹ️ Run` card | the bot |
| To apply | jobs you want to apply for | you |
| Applied | you sent the application | you |
| Interview | you were invited to any next stage | you |
| Rejected | they said no after you applied | you |
| Closed | the posting stopped taking applications before you applied | the bot, when it checks |
| Irrelevant | no longer fits your Settings, or scored below your minimum | the bot — below-min jobs on each run; other jobs when you refilter |

Every card that ever enters **To apply** gets the **Interesting** label, and keeps it wherever it goes next, so later
you can still see which jobs you wanted, even ones you were too late for.

This is a Trello automation rule you set up once (the bot can't create it):
1. On any Jobs card: **Labels** → **Create a new label** named `Interesting`.
2. Jobs board → **Automation** (lightning icon) → **Rules** → **Create rule**.
3. **Add trigger** → **Card move** → "when a card is added to list `To apply` by anyone" → **+**.
4. **Add action** → **Add/remove** → "add the `Interesting` label to the card" → **+** → **Save**.

Cards already past To apply don't get it retroactively; add it by hand once. The rule runs only when a card enters To
apply, well within the free plan's 250 automation runs a month.

The `ℹ️ Run · 252 new · 3 below min · 1907 filtered · 120 deferred` card says: 252 cards written, 3 jobs scored below minimum and placed in Irrelevant, 1907 jobs filtered out before scoring, 120 good candidates not reached this time (the card says why). The two most common reasons for deferred:

- **LinkedIn description cap** — raise `linkedin_descriptions` in Settings. Also raise `scoring_cap` to at least that value: the effective LinkedIn fetch count is `min(linkedin_descriptions, 2 × scoring_cap)`, and scoring is capped at `scoring_cap`. Raising `linkedin_descriptions` alone moves the cap; it does not reduce total deferred unless `scoring_cap` keeps up.
- **Out of time** — raise `run_minutes` in Settings, up to 85 on a self-hosted runner; keep 55 on GitHub's free minutes.

## Talking to the bot

Write a comment starting with `/bot` on a card, in plain words. The answer appears as a comment on the **same card**,
usually within half a minute. The bot does what you asked and then tells you what it did; it doesn't ask "are you
sure?".

### Keep the board current

| Write | Where | The bot |
|---|---|---|
| `/bot search again` | anywhere | starts a search now; new jobs get a new column |
| `/bot refresh` | anywhere | moves cards whose posting has closed to **Closed** (from run columns and To apply) |
| `/bot is this still open?` | a job card | checks; moves it to Closed if it closed (cards in Applied and later only get the answer) |
| `/bot what did the last run find?` | anywhere | the latest run's numbers and a link |

The nightly run also refreshes the board, so closed postings leave your run columns on their own.

### Understand and fix the search

| Write | Where | The bot |
|---|---|---|
| `/bot why do I see this card?` | a job card | which profile it matched, the filters it passed, its score, and what to change if you don't want jobs like it |
| `/bot not for me, too senior` | a job card | tells you which Settings card to change and what to write |
| `/bot would this card stay if I refilter?` | a job card | checks it against your Settings as it is now; changes nothing |
| `/bot why didn't I get https://…?` | anywhere | whether we search that site, which filter dropped the job, and what to change |
| `/bot what other titles should I search?` | anywhere | job titles close to yours, to add to *Role names I'd take* |
| `/bot refilter` | any Jobs card | applies your current Settings and minimum score to all run columns (never To apply): cards that no longer fit move to **Irrelevant**, cards it moved there earlier that fit again move back. A card you dragged out of Irrelevant stays where you put it. The reply sums up what moved and why; if time ran out it says how many cards are left, and asking again continues from there |

A typical loop: ask *why do I see this card?* or say *not for me, …* → edit the Settings card the bot names →
`/bot refilter` → read the summary.

### Anything else

Ask anything about a card, your Settings, your filters or a run: `/bot what does deferred mean?`. The bot answers without changing anything, with one exception: `/bot is this still open?` moves a card to Closed if the posting has closed. `/bot help` shows example sentences.

If something breaks, the bot still replies on your card with what went wrong and a link to the run log; write the request again as a new comment to retry.

## What the bot won't do

- **Edit your cards or your Settings.** It tells you what to change; you change it.
- **Move cards when you tell it what happened** (*"I applied"*): drag the card yourself.
- **Apply for you**, write CVs or cover letters: use career-ops in Claude Code for that.
- **Undo.** Cards it moves stay visible in Closed or Irrelevant; drag one back if needed. After you fix your Settings,
  `refilter` brings back the ones it moved to Irrelevant.

## Migrating from three boards to two

If you set up before this change, you have three boards: Jobs, Profiles, System. Here are the steps to merge to two:

1. On the System board, open each list menu (⋯) → **Move list** → Board = **Profiles**, position = last. Do this for
   the **System** list (holds Settings and Sources cards) and the **Runs** list.
2. Rename the moved System list to **⚙️ System** and the Runs list to **⚙️ Runs** (if they don't have those names).
3. Rename each shared list: **Deal-breakers** → `👤 Deal-breakers`, **Nice to have** → `👤 Nice to have`,
   **About me** → `👤 About me`.
4. Rename each profile list to `👤 Profile: <name>` (e.g. `👤 Profile: My profile`).
5. Rename the Profiles board to **Settings** (optional, cosmetic).
6. Close the old System board (Board menu → **Close board**).
7. In your repo **Settings → Secrets and variables → Actions → Variables**, delete `SYSTEM_BOARD_ID` (or set it to
   the same value as `PROFILES_BOARD_ID`).
