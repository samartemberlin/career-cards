# Keep deferred jobs for the next run

**Problem:** jobs deferred by a cap or the time limit come back only if their source lists them again next run, because each scan starts with an empty history; and a run handles the newest jobs first ([process.ts](../../../src/run/process.ts), `newestFirst`). Fast-moving LinkedIn results can vanish in between, so good jobs are lost.

**What we want:** deferred jobs are saved (in Trello, no outside state) and handled first by the next run. First step, in [bot-actions](bot-actions.md): show deferred by reason, since raising a cap may be enough.
