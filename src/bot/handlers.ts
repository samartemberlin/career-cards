import { CATALOGUE } from './catalogue.ts';
import type { CommentAction } from '../serve/gate.ts';
import { startRun } from '../serve/runs.ts';
import type { RunStarter } from '../serve/runs.ts';
import { findRunsList, parseStatusCard } from '../run/status.ts';
import type { ProcessDeps } from '../run/process.ts';
import type { BotApi, TComment, TMember } from '../trello/api.ts';
import type { UserBoards } from '../trello/scoped.ts';
import type { Settings, UserConfig } from '../config/schema.ts';
import { explainFilter } from './why.ts';
import { applyNeeds, checkLegit } from './stages/reader.ts';
import { cvTips, explainFit } from './stages/advisor.ts';
import { recordFeedback } from './feedback.ts';
import { refilterColumn } from './refilter.ts';
import type { Proposal } from './marker.ts';
import { companyResearch } from './stages/company.ts';
import type { Openings } from './stages/company.ts';
import { parseJobKey, parseJobLink } from '../trello/cards.ts';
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
  /** Set when a `yes` runs the action: a `dryRun` action then acts instead of proposing. */
  confirmed?: true;
};

/** `uncounted`: no model call was made, so the reply does not count against a cap. `proposal`: from a `dryRun` action. */
export type HandlerResult = { text: string; links?: string[]; uncounted?: true; proposal?: Proposal };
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
  if (result.verdict === 'closed') return { text: `Looks closed: ${result.reason}.`, uncounted: true };

  // Open or unknown: run the legit reader and combine both answers.
  const legit = await checkLegit(ctx, {});
  if (result.verdict === 'open') return { ...legit, text: `Still open: ${result.reason}.\n\n${legit.text}` };
  // Unknown: include the posting link so the user can check manually.
  return { ...legit, text: `Couldn't verify if still open: ${result.reason}. Check it yourself: ${link}\n\n${legit.text}`, links: [...(legit.links ?? []), link] };
}

export const HANDLERS: Partial<Record<string, Handler>> = {
  check_posting: checkPosting,
  show_last_run: showLastRun,
  start_run: runNow,
  explain_filter: explainFilter as Handler,
  apply_needs: applyNeeds,
  explain_fit: explainFit,
  cv_tips: cvTips,
  company_research: companyResearch,
  record_feedback: recordFeedback,
  refilter_column: refilterColumn,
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
