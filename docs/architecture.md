# Architecture

Status marks as in [product.md](product.md).

## Components and data flow

```
Trello automation ─POST /trigger/run─┐
Trello webhook (@bot comment) ───────┴─▶ serve (always on, stateless)
                                          ├─ gate → static verb or router → stage → reply comment
                                          └─ starts ─▶ run (job, one run, then exits)
run:  lock → config cards → compile cards → job keys → scan → dedup → filter → JD → filter → facts → score → run column → status card
```

| Component | Code |
|---|---|
| `serve`: webhooks, `/trigger/run`, gate, caps, job start | [serve.ts](../src/serve.ts), [app.ts](../src/serve/app.ts), [gate.ts](../src/serve/gate.ts), [dispatch.ts](../src/bot/dispatch.ts), [runs.ts](../src/serve/runs.ts), [northflank.ts](../src/serve/northflank.ts), [metrics.ts](../src/serve/metrics.ts) |
| `run`: one run end to end; below-min jobs go to Irrelevant | [run-once.ts](../src/run/run-once.ts) |
| `refresh`: checks whether posted jobs are still live; moves closed ones to Closed; runs To apply first, then run columns oldest-first | [refresh.ts](../src/run/refresh.ts) |
| `refilter`: re-applies Config to run columns (never To apply); moves non-matching cards to Irrelevant and bot-moved ones back when they pass; compares each card's stored score (newest refilter comment, else trace) with today's `min_score`, re-scoring only after a Profiles edit; resumes from the cursor in its last reply ([design](refilter-design.md)) | [refilter.ts](../src/bot/refilter.ts), [refilter-marker.ts](../src/trello/refilter-marker.ts) |
| Pipeline (ported from samjobs) | [src/pipeline/](../src/pipeline/) |
| Trello: card formats, paced client | [cards.ts](../src/trello/cards.ts), [api.ts](../src/trello/api.ts), [client.ts](../src/trello/client.ts) |
| Trello: scope guard | every Trello call is scoped to the user's boards (two in single-board mode, three in legacy mode); writes into `Originals` throw — [scoped.ts](../src/trello/scoped.ts) |
| Trello: private-board check | boards must be private, open and have no unexpected members — [private.ts](../src/trello/private.ts) |
| Trello: card writer | job cards in score order, label resolver, JD attachment, archiving — [writer.ts](../src/trello/writer.ts) |
| Config schema, config cards reader | [schema.ts](../src/config/schema.ts), [trello/config.ts](../src/trello/config.ts), [profiles-board.ts](../src/trello/profiles-board.ts), card catalogue [cards.ts](../src/config/cards.ts) |
| Compile: free-text cards → filters, search terms, rubric, reading | [src/compile/](../src/compile/), one call for the run and `why`: `compileUser` in [profiles.ts](../src/run/profiles.ts) |
| Bot: router and stages | [catalogue.ts](../src/bot/catalogue.ts), [router.ts](../src/bot/router.ts), [prompt.ts](../src/bot/prompt.ts), [stages/](../src/bot/stages/) |
| Masking | [privacy.ts](../src/privacy.ts) |
| Model child process | `runModelProcess` in [llm.ts](../src/pipeline/llm.ts) |
| career-ops (scan, liveness, providers) | [career-ops/](../career-ops/) |

## Stage and security model

No stage gets untrusted content, private data and a way out at once. Stage runners: [router.ts](../src/bot/router.ts), [reader.ts](../src/bot/stages/reader.ts).

| Stage | Inputs | Tools | Private data | Network |
|---|---|---|---|---|
| router | request; conversation, card text (untrusted); masked profile; catalogue | none | masked | none |
| reader | job text (untrusted) | none | none | none |
| compile | Profiles cards (the user's own words) | none | masked | none |
| code | the action's typed args | Trello, page fetch for `check` | as needed | `check`: posting URL only, no private addresses |

- Stage output is posted, never fed to the router or a stage with tools.
- Replies keep only links from the card, the user's boards, or pages the stage fetched; they are masked too.
- Signed webhooks (HMAC-SHA1 of body + callback URL, constant-time); `/trigger/run` checks a secret; boards must be private.

## Decisions

- Config lives on the user's Trello cards — edits apply next run without a commit; the repo holds no user data. [schema.ts](../src/config/schema.ts)
- Memory is the key line on a card, open or archived — re-runs never duplicate, and no other state exists. [cards.ts](../src/trello/cards.ts)
- Key derivation and the `samjobs-key:` prefix are kept — migrated history keeps deduplicating. [keys.ts](../src/pipeline/keys.ts)
- Score is in the title (always visible on the board) and in a `**Score:** n/10` trace line in the description head (read by refilter, see [design](refilter-design.md)). [cards.ts](../src/trello/cards.ts)
- Jobs at or above `min_score` get a card in the run column; below-minimum jobs go directly into Irrelevant with a refilter marker. Refilter restores them without a model call once `min_score` is lowered to their score. [process.ts](../src/run/process.ts), [refilter-marker.ts](../src/trello/refilter-marker.ts)
- `run_minutes` (default 55, max 85) sets the per-run time budget. `linkedin_descriptions` (default 40, max 500) is the per-run LinkedIn description fetch cap; LinkedIn jobs are scored first so a cap or deadline cuts non-LinkedIn jobs first. See [user guide](user-guide.md) for tuning guidance. [run-once.ts](../src/run/run-once.ts), [process.ts](../src/run/process.ts)
- List moves and title edits are not feedback; `@bot` questions never change cards. [catalogue.ts](../src/bot/catalogue.ts)
- A Trello automation rule triggers the run — nothing polls, and the user edits the schedule in Trello. [app.ts](../src/serve/app.ts)
- Each user runs from a private repo created from the public template — separation of data, tokens and quota; code stays cloud-neutral. [template/README.md](../template/README.md), [relay/README.md](../relay/README.md), [DEPLOY.md](../DEPLOY.md)
- One run at a time: a lock file locally; via GitHub Actions, the bot checks for queued/in-progress runs before dispatching, with a 1 h job timeout. [lock.ts](../src/run/lock.ts), [gh/runs.ts](../src/gh/runs.ts)
- A broken config card, or a Profiles card the compile step cannot use, fails the run before scanning, no stale fallback — the user sees the exact card. [schema.ts](../src/config/schema.ts), [compile.ts](../src/compile/compile.ts)
- The user writes free text, a model turns it into rules once per run, code applies them — the model's output is checked by a strict schema and shown back as the run's reading; the bot's own prompts use the cards' words without a model call. [src/compile/](../src/compile/)
- Masking with placeholders replaces samjobs' employer rewriting — users score on their own accounts; employers matter for fit. [privacy.ts](../src/privacy.ts)
- Router output is a strict zod union of catalogue ids with closed args — a forged action fails validation. [catalogue.ts](../src/bot/catalogue.ts)
- When the bot fails to handle a comment, it writes a plain-language reason to `BOT_ERROR_FILE` (a file path the workflow sets). The GitHub Actions workflow's `if: failure() || cancelled()` step reads that file, checks for an existing marker so it never doubles a real reply, and posts one error reply with the reason and a link to the run log. This covers both process-level failures (the reason file has the detail) and runner-level failures like checkout errors or OOM (the step falls back to a generic message). [error-reply.ts](../src/bot/error-reply.ts), [dispatch.ts](../src/bot/dispatch.ts), [bot.yml](../.github/workflows/bot.yml)
- A typed `@bot <verb>` counts as confirmation — the user named the action; router picks act immediately without a `yes` step. [catalogue.ts](../src/bot/catalogue.ts)
- Model calls run `claude` as a child with an explicit env, own cwd and fixed tool flags — no secret or tool leaks in. [llm.ts](../src/pipeline/llm.ts)
- No prompt-injection classifier — containment by stage capabilities is the defence. [injection.test.ts](../test/bot/injection.test.ts)
- zod at data boundaries (config cards, model JSON) — one schema is both runtime check and type. [schema.ts](../src/config/schema.ts)
- Every Trello call in `src/` goes through `scopeUserBoards` — the guard prevents our own code (and model-driven actions) from writing to boards or lists outside the allowed scope; `src/` sees `BotApi`: create, archive, move, comment; no call can unarchive, edit, or add checklists or attachments to an existing card; a leaked token bypasses it entirely. [scoped.ts](../src/trello/scoped.ts), [api.ts](../src/trello/api.ts)
