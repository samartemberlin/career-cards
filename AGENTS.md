# career-cards: notes for agents

Bot that scores jobs and creates Trello cards. Architecture and product docs are in `docs/`.

## Rules of the road

- **[INVARIANTS.md](INVARIANTS.md) holds the rules every change must keep** (privacy, security, Trello behaviour,
  platform). Before finishing a change, check it against that file. If a change has to break or add an invariant,
  update INVARIANTS.md in the same PR and say so in the PR description; the owner agrees to every change there.
- **Profiles board = free text.** The user answers fixed cards ([cards.ts](src/config/cards.ts)); one model call
  turns them into filters, search terms and the rubric ([src/compile/](src/compile/), via `compileUser` in
  [profiles.ts](src/run/profiles.ts)).
- **KISS.** Docs are minimal and never repetitive. Code comments only for motivation, outside constraints, or
  non-obvious invariants — never restating the code.

## Commands

Node 24 runs `.ts` directly (type stripping). No build step.

```sh
export PATH=~/.local/node24/bin:$PATH   # dev machine; CI uses the system node
npm run typecheck                        # tsc --noEmit
npm test                                 # node --test "test/**/*.test.ts"
node --env-file=<secrets> tools/sample-boards.ts setup|capture   # sample boards only: bot's own boards, fixtures
node --env-file=<secrets> tools/onboard.ts [--dry-run] --workspace <id> [--url <https base>]   # a user's boards; never lists boards
node --env-file=<secrets> src/run.ts [--dry-run] [--trigger scheduled|manual] [--boards <file>] [--cap <n>]
node --env-file=<secrets> src/serve.ts      # webhook service and /trigger/run on $PORT (default 8080)
docker build -t career-cards . && docker run --rm career-cards check
```

## Workflow

- One PR per task; tests use real captured fixtures where possible.
- `npm run typecheck && npm test` must be green before every commit.
