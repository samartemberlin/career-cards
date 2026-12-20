import { CATALOGUE } from './catalogue.ts';
import type { CommentAction } from '../serve/gate.ts';
import { startRun } from '../serve/runs.ts';
import type { RunStarter } from '../serve/runs.ts';
import { findRunsList, parseStatusCard } from '../run/status.ts';
import type { ProcessDeps } from '../run/process.ts';
import type { BotApi, TCard, TComment, TMember } from '../trello/api.ts';
import type { UserBoards } from '../trello/scoped.ts';
import { isGuardError } from '../trello/scoped.ts';
import type { Settings, UserConfig } from '../config/schema.ts';
import { explainFilter } from './why.ts';
import { applyNeeds, checkLegit } from './stages/reader.ts';
import { cvTips, explainFit } from './stages/advisor.ts';
import { recordFeedback } from './feedback.ts';
import { companyResearch } from './stages/company.ts';
import type { Openings } from './stages/company.ts';
import { parseJobKey, parseJobLink, isRunColumnName, normalizeListName } from '../trello/cards.ts';
import { ensureJobLists } from '../trello/job-lists.ts';
import { refreshBoard, closedDateLabel } from '../run/refresh.ts';
import type { UrlGuard } from '../net/safe-fetch.ts';
import type { CallOpts, Env } from '../pipeline/llm.ts';

export type OpenResult = { verdict: 'open' | 'closed' | 'unknown'; reason: string };
export type NetDeps = {
  fetchJd: ProcessDeps['fetchJd'];
  checkOpen: (url: string) => Promise<OpenResult>;
  /** The company's other open roles from its careers board, or null when none is found. Absent: straight to the researcher. */
  openings?: (company: string, exclude: string) => Promise<Openings | null>;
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
  /** The research cap's refusal line, or null: for a research action the router picked, whose comment counts as `model`. */
  researchCap: () => Promise<string | null>;
};

/** `uncounted`: no model call was made, so the reply does not count against a cap. */
export type HandlerResult = { text: string; links?: string[]; uncounted?: true };
export type Handler = (ctx: CommandCtx, args: unknown) => Promise<HandlerResult>;

async function showLastRun(ctx: CommandCtx): Promise<HandlerResult> {
  const runs = await findRunsList(ctx.api, ctx.boards.system, { create: false });
  if (!runs) return { text: 'No runs yet.' };
  const cards = (await ctx.api.cards(ctx.boards.system, { filter: 'open' }))
    .filter((c) => c.idList === runs.id)
    .sort((a, b) => a.pos - b.pos);
  const last = cards.find((c) => parseStatusCard(c) !== null);
  if (!last) return { text: 'No runs yet.' };
  return { text: `Last run: ${last.name}\n${last.shortUrl}`, links: [last.shortUrl] };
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
    const listName = card.list.name;
    const inRunCol = isRunColumnName(listName);
    const inToApply = normalizeListName(listName) === 'to apply';

    if (inRunCol || inToApply) {
      // Comment + move to Closed. Comment comes before move; a failed move says nothing more.
      const label = closedDateLabel(ctx.now, ctx.settings.timezone);
      try {
        const jobLists = await ensureJobLists(ctx.api, card.idBoard);
        await ctx.api.comment(card.id, `Posting closed on ${label}`);
        try {
          await ctx.api.moveCard(card.id, jobLists['Closed']);
          return { text: `Looks closed: ${result.reason}. Card moved to Closed.`, uncounted: true };
        } catch (e) {
          if (isGuardError(e)) throw e;
          // Move failed: post nothing more.
          return { text: `Looks closed: ${result.reason}.`, uncounted: true };
        }
      } catch (e) {
        if (isGuardError(e)) throw e;
        return { text: `Looks closed: ${result.reason}.`, uncounted: true };
      }
    }

    // Applied, Interview, Rejected or any other list: report only, no move.
    return { text: `Looks closed: ${result.reason}.`, uncounted: true };
  }

  // Open or unknown: run the legit reader and combine both answers.
  const legit = await checkLegit(ctx, {});
  if (result.verdict === 'open') return { ...legit, text: `Still open: ${result.reason}.\n\n${legit.text}` };
  // Unknown: include the posting link so the user can check manually.
  return { ...legit, text: `Couldn't verify if still open: ${result.reason}. Check it yourself: ${link}\n\n${legit.text}`, links: [...(legit.links ?? []), link] };
}

const REFRESH_HANDLER_DEADLINE_MS = 240_000; // 4 minutes; within a typical webhook timeout

async function refreshBoardHandler(ctx: CommandCtx, _args: unknown): Promise<HandlerResult> {
  const checkOpenFn = (card: TCard): Promise<{ verdict: 'open' | 'closed' | 'unknown' }> => {
    const url = parseJobLink(card.desc);
    if (!url) return Promise.resolve({ verdict: 'unknown' });
    return ctx.net.checkOpen(url);
  };

  const result = await refreshBoard(ctx.api, ctx.boards.jobs, {
    deadline: Date.now() + REFRESH_HANDLER_DEADLINE_MS,
    timeZone: ctx.settings.timezone,
    now: () => ctx.now,
    checkOpen: checkOpenFn,
    log: ctx.log,
  });

  const links = result.moved.slice(0, 10).map((c) => c.shortUrl);
  const counts = `${result.moved.length} moved, ${result.unknown} couldn't check, ${result.left} left`;
  const text = links.length > 0 ? `${counts}\n${links.join('\n')}` : counts;
  return { text, links, uncounted: true };
}

export const HANDLERS: Partial<Record<string, Handler>> = {
  check_posting: checkPosting,
  refresh_board: refreshBoardHandler,
  show_last_run: showLastRun,
  start_run: runNow,
  explain_filter: explainFilter as Handler,
  apply_needs: applyNeeds,
  explain_fit: explainFit,
  cv_tips: cvTips,
  company_research: companyResearch,
  record_feedback: recordFeedback,
};

export function helpText(keyword: string): string {
  const examples = [
    '"why does this job match me?"',
    '"what should I change in my CV for this?"',
    '"is this posting still open?"',
    '"what does the company do?"',
  ];
  const shortcuts = CATALOGUE.filter((s) => HANDLERS[s.id]).map((s) => `${keyword} ${s.usage} — ${s.about}`);
  shortcuts.push(`${keyword} yes / ${keyword} no — confirm or cancel what I proposed on this card.`);
  return ['Ask me anything about this job in plain words, for example:', ...examples.map((e) => `- ${e}`), '', 'Shortcuts:', ...shortcuts].join('\n');
}
