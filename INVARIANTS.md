# Invariants

Rules that hold for every change. A change that breaks one either fixes itself or changes this file in the same PR,
with the owner's agreement. Each line names where it is enforced.

## Privacy and security

1. **Public repo, no personal data.** No names, CVs, board ids or tokens in code, tests, fixtures or docs; tests use
   made-up people.
2. **Masking is the only prompt path.** All prompt text about a person is built by [privacy.ts](src/privacy.ts), and
   masking fails closed: no prompt rather than an unmasked one. The Personal details card never reaches a model.
3. **Untrusted input is data.** Job text, web pages, card comments and API replies never steer the bot; they are quoted,
   never followed.
4. **Model output passes a schema before anything acts on it.** Compile output only through `CompiledSchema`; the router
   may only answer or pick a catalogued action with strict args ([catalogue.ts](src/bot/catalogue.ts)); code, not the
   model, decides what runs.
5. **Reply text is checked by code, not the model.** Every bot comment is built in [reply.ts](src/bot/reply.ts): markup
   escaped, links limited to the request's and the card's own.
   **Exception (owner sign-off needed in PR):** the workflow's `Reply on failure` step posts one fixed failure reply
   outside `reply.ts` (Invariant 5) and outside `scoped.ts` (Invariant 6). Its text is limited to a whitelist of
   sentences from [src/bot/error-reply.ts MAPPED_REASONS](src/bot/error-reply.ts) plus a GitHub run-log link.
   Instead of `scoped.ts`, the step reads `.data.board.id` from the action and skips if it does not match one of
   `JOBS_BOARD_ID`, `PROFILES_BOARD_ID` or `SYSTEM_BOARD_ID`. The whitelist match and the board-id check are
   enforced by [test/bot/error-reply-workflow.test.ts](test/bot/error-reply-workflow.test.ts).
6. **Scope guard.** Every Trello call is limited to the user's own boards, checked before the request
   ([scoped.ts](src/trello/scoped.ts)); boards must be private with no outside members ([private.ts](src/trello/private.ts)).
7. **One user's data, tokens and quota never pass through another user's worker or account.**

## Trello behaviour

8. **The bot is its own Trello member.** Its token belongs to a separate bot account, never the user's: own-comment
   detection, refilter's restore, and any future undo all read authorship from Trello's list-change history.
9. **One reply, on the card where you asked.** Each request gets its answer on that card, even when the work happened on
   other cards (a long reply may be split, each part marked).
10. **The bot never edits text** of job cards or Config/Profiles cards. It replies in comments and tells the user what
    to change.
11. **The bot never moves or re-sorts a card**, except:
    the nightly run archives the cards of a run column that was closed;
    the nightly run places below-minimum-score jobs as new cards directly in Irrelevant (never moves existing cards);
    refresh moves closed postings from open run columns and To apply to Closed;
    refilter moves non-matching cards to Irrelevant and moves them back when they pass again ([refilter-design.md](docs/refilter-design.md)).
    Every move gets a comment, and so does every card the run places in Irrelevant.
12. **No state outside Trello.** The bot's memory is its marker comments and Trello's own history.
13. **Never touch a card the user moved or archived by hand**, and re-read a card right before changing it.
14. **An unusable Profiles card stops the run before the scan**, never a fallback rule.

## Platform

15. **Free tiers only:** Trello free plan, GitHub Actions free minutes (or the user's own runner), the user's own model
    accounts.
16. **Users configure everything on Trello cards:** no commits or deploys after setup.
17. **career-ops/ is a pinned submodule:** never edited, called through its scripts.
