import type { CommentAction } from '../serve/gate.ts';
import { startRun } from '../serve/runs.ts';
import type { RunStarter } from '../serve/runs.ts';
import { findRunsList, parseStatusCard } from '../run/status.ts';
import type { ProcessDeps } from '../run/process.ts';
import type { BotApi, TComment, TMember } from '../trello/api.ts';
import type { UserBoards } from '../trello/scoped.ts';
import { isGuardError } from '../trello/scoped.ts';
import type { Settings, UserConfig } from '../config/schema.ts';
import { explainFilter } from './why.ts';
import { refilterColumn } from './refilter.ts';
import { whyHere, wouldPass, notForMe, similarTitles } from './tune.ts';
import { parseJobKey, parseJobLink, isRunColumnName, normalizeListName } from '../trello/cards.ts';
import { ensureJobLists } from '../trello/job-lists.ts';
import { refreshBoard, closedDateLabel } from '../run/refresh.ts';
import { makeCardCheck } from './net.ts';
import type { UrlGuard } from '../net/safe-fetch.ts';
import type { CallOpts, Env } from '../pipeline/llm.ts';

export type OpenResult = { verdict: 'open' | 'closed' | 'unknown'; reason: string; blocked?: true };
export type NetDeps = {
  fetchJd: ProcessDeps['fetchJd'];
  checkOpen: (url: string) => Promise<OpenResult>;
  /** Tests only: lets loopback pass the address checks. */
  urlGuard?: UrlGuard;
};

export type CommandCtx = {
  /** Its writes throw once `signal` is aborted. */
  api: BotApi;
  boards: UserBoards;
  me: TMember;
  settings: Settings;
  action: CommentAction;
  now: Date;
  /** Read once per comment, on first use. */
  config: () => Promise<UserConfig>;
  starter: RunStarter;
  net: NetDeps;
  log: (s: string) => void;
  env: Env;
  /** Tests only: the model transports. */
  call?: CallOpts;
  /** Aborted when the comment times out: pass it to every model call. */
  signal: AbortSignal;
  /** The card's newest 50 comments, as the gate read them. */
  comments: TComment[];
};

/** `uncounted`: no model call was made, so the reply does not count against a cap. */
export type HandlerResult = { text: string; links?: string[]; uncounted?: true; refilter?: string };
export type Handler = (ctx: CommandCtx, args: unknown) => Promise<HandlerResult>;

/** Parses the deferred line written by statusDesc, e.g. "Deferred: 3 (LinkedIn description cap: 2 · fetch cap: 1)". */
function parseDeferredLine(desc: string): string | null {
  const m = /^(Deferred: \d+ \(.+\))$/m.exec(desc);
  return m ? m[1]! : null;
}

async function showLastRun(ctx: CommandCtx): Promise<HandlerResult> {
  const runs = await findRunsList(ctx.api, ctx.boards.system, { create: false });
  if (!runs) return { text: 'No runs yet.' };
  const cards = (await ctx.api.cards(ctx.boards.system, { filter: 'open' }))
    .filter((c) => c.idList === runs.id)
    .sort((a, b) => a.pos - b.pos);
  const last = cards.find((c) => parseStatusCard(c) !== null);
  if (!last) return { text: 'No runs yet.' };

  const deferredLine = parseDeferredLine(last.desc);
  const text = deferredLine ? `Last run: ${last.name}\n${last.shortUrl}\n${deferredLine}` : `Last run: ${last.name}\n${last.shortUrl}`;
  return { text, links: [last.shortUrl] };
}

const START_COPY = {
  started: 'Run started. Its status card will appear on top of System › Runs.',
  busy: 'A run is already in progress. Its status card will appear when it ends.',
  unknown: "I couldn't check whether a run is in progress, so I didn't start one. Try again in a few minutes.",
  failed: "The run couldn't be started. The service log has details.",
} as const;

async function runNow(ctx: CommandCtx): Promise<HandlerResult> {
  return { text: START_COPY[await startRun(ctx.starter, 'manual', ctx.log)] };
}

async function checkPosting(ctx: CommandCtx, _args: unknown): Promise<HandlerResult> {
  const card = await ctx.api.card(ctx.action.cardId);
  const key = parseJobKey(card.desc);
  const link = parseJobLink(card.desc);
  if (!key || !link) return { text: '`check` works on a job card.', uncounted: true };

  const result = await ctx.net.checkOpen(link);

  if (result.verdict === 'closed') {
    // Re-read before moving (invariant 13).
    const fresh = await ctx.api.card(ctx.action.cardId);
    if (fresh.closed) return { text: `Looks closed: ${result.reason}.` };
    const freshListName = fresh.list.name;
    const inRunCol = isRunColumnName(freshListName);
    const inToApply = normalizeListName(freshListName) === 'to apply';

    if (inRunCol || inToApply) {
      const label = closedDateLabel(ctx.now, ctx.settings.timezone);
      let moved = false;
      try {
        const jobLists = await ensureJobLists(ctx.api, fresh.idBoard);
        await ctx.api.comment(card.id, `Posting closed on ${label}`);
        await ctx.api.moveCard(card.id, jobLists['Closed']);
        moved = true;
      } catch (e) {
        if (isGuardError(e)) throw e;
      }
      return { text: `Looks closed: ${result.reason}.${moved ? ' Card moved to Closed.' : ''}` };
    }

    return { text: `Looks closed: ${result.reason}.` };
  }

  if (result.verdict === 'open') return { text: `Still open: ${result.reason}.` };
  return { text: `Couldn't verify if still open: ${result.reason}. Check it yourself: ${link}`, links: [link] };
}

/** How long the /bot refresh command is allowed to run, measured from when the comment arrived. */
const REFRESH_HANDLER_BUDGET_MS = 240_000;
/** Minimum time before the deadline to skip starting a /bot refresh pass. */
const REFRESH_HANDLER_MIN_REMAINING_MS = 45_000;

async function refreshBoardHandler(ctx: CommandCtx, _args: unknown): Promise<HandlerResult> {
  const arrivedAt = new Date(ctx.action.date).getTime();
  const deadline = arrivedAt + REFRESH_HANDLER_BUDGET_MS;
  if (deadline - Date.now() < REFRESH_HANDLER_MIN_REMAINING_MS) {
    return { text: 'Not enough time left to refresh.' };
  }

  const checkFn = makeCardCheck(ctx.net.checkOpen, { deadline: () => deadline });

  const result = await refreshBoard(ctx.api, ctx.boards.jobs, {
    deadline,
    timeZone: ctx.settings.timezone,
    now: () => ctx.now,
    checkOpen: checkFn,
    log: ctx.log,
    signal: ctx.signal,
  });

  const links = result.moved.slice(0, 10).map((c) => c.shortUrl);
  const counts = `${result.moved.length} moved, ${result.unknown} couldn't check, ${result.left} left`;
  return { text: counts, links };
}

export const HANDLERS: Partial<Record<string, Handler>> = {
  check_posting: checkPosting,
  refresh_board: refreshBoardHandler,
  show_last_run: showLastRun,
  start_run: runNow,
  explain_filter: explainFilter as Handler,
  refilter_column: refilterColumn,
  why_here: (ctx) => whyHere(ctx),
  would_pass: (ctx, args) => wouldPass(ctx, args as { link?: string }),
  not_for_me: (ctx, args) => notForMe(ctx, args as { reason: string }),
  similar_titles: (ctx) => similarTitles(ctx),
};

export function helpText(keyword: string): string {
  // Examples come from docs/user-guide.md's tables. Task 7 extends by adding lines to each section.
  const sections = [
    {
      heading: 'Keep the board current:',
      lines: [
        `- ${keyword} search again — starts a search now; new jobs get a new column`,
        `- ${keyword} refresh — moves cards whose posting has closed to Closed`,
        `- ${keyword} is this still open? — checks; moves it to Closed if it closed (cards in Applied and later: answer only)`,
        `- ${keyword} what did the last run find? — the latest run's numbers and a link`,
      ],
    },
    {
      heading: 'Understand and fix the search:',
      lines: [
        `- ${keyword} why do I see this card? — which profile it matched, the filters it passed, its score, and what to change if you don't want jobs like it`,
        `- ${keyword} not for me, too senior — tells you which Config card to change and what to write`,
        `- ${keyword} would this card stay if I refilter? — checks it against your Config as it is now; changes nothing`,
        `- ${keyword} why didn't I get https://…? — whether we search that site, which filter dropped the job, and what to change`,
        `- ${keyword} what other titles should I search? — job titles close to yours, to add to Role names I'd take`,
        `- ${keyword} refilter — applies your current Config to run columns and Irrelevant (never To apply)`,
      ],
    },
    {
      heading: 'Anything else:',
      lines: [
        `Ask anything about this job or your search in plain words — ${keyword} what does deferred mean?`,
      ],
    },
  ];
  return sections.map((s) => [s.heading, ...s.lines].join('\n')).join('\n\n');
}
