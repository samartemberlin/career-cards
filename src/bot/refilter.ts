// `refilter`: applies the current Profiles board to open run columns, moving non-matching cards to
// Irrelevant and bot-moved ones back when they pass again (docs/refilter-design.md).
import { CompileFailed, CompileUnavailable } from '../compile/compile.ts';
import { RULE_TEXT } from '../compile/filter.ts';
import type { Job } from '../pipeline/keys.ts';
import { scoreAll } from '../pipeline/score.ts';
import { buildScoreContext, PrivacyError } from '../privacy.ts';
import { compileUser } from '../run/profiles.ts';
import { parseStatusCard, topRules } from '../run/status.ts';
import { isRunsListName } from '../trello/list-roles.ts';
import { evidenceOf, ruleId } from '../run/stats.ts';
import type { TCard, TListChangeAction, TComment } from '../trello/api.ts';
import { isRunColumnName, isRunSummaryTitle, normalizeListName, parseJobTrace } from '../trello/cards.ts';
import { cardCreatedAt, configChangesSince } from '../trello/config-changes.ts';
import { ensureJobLists } from '../trello/job-lists.ts';
import {
  moveMarker, moveBackMarker, botPlacedInIrrelevant, newestMoveMarker, parseMoveMarkerOrigin, markerScore, refilterComments,
} from '../trello/refilter-marker.ts';
import { isGuardError } from '../trello/scoped.ts';
import { parseJobCard } from './context.ts';
import type { CommandCtx, HandlerResult } from './handlers.ts';
import { parseMarker } from './marker.ts';
import { escapeText } from './reply.ts';
import { MASKING_REPLY, QUOTA_REPLY } from './stages/call.ts';
import { stageOpts } from './stages/handler.ts';

/** Overall cap from handler entry to reply, well inside the dispatcher's 300 s comment timeout. */
export const HANDLER_BUDGET_MS = 240_000;
/**
 * Planning and scoring stop this long before the overall deadline, so the moves of the chunk in hand still fit.
 * Moves stop at the overall deadline.
 */
export const MOVE_RESERVE_MS = 90_000;
/**
 * A refilter whose compile ran past the work window still checks its first card, given this long to score it,
 * unless less than FIRST_CARD_MIN_MS is left: then it says so and leaves the cursor as it was.
 */
export const FIRST_SCORE_MS = 30_000;
export const FIRST_CARD_MIN_MS = 60_000;
const OUT_OF_TIME = 'Ran out of time before checking any card; ask again.';
/** Cards planned, scored and moved together; a chunk is finished before the next starts. */
export const CHUNK = 20;
const EXAMPLES = 3;
const EVIDENCE_MAX = 120;

const WHERE = "`refilter` works on any card on the Jobs board, or on a run's status card in System › Runs.";
const RUN_ACTIVE = 'A run is in progress, so I changed nothing. Try `refilter` again once its status card appears.';
const RUN_UNKNOWN = "I couldn't check whether a run is in progress, so I changed nothing. Try again in a few minutes.";
const NOTHING = 'Nothing to change.';

/** The job a card holds, as the filter sees it: no employment type, so the rules that need one never reject. */
export function jobOf(c: TCard): Job | null {
  if (c.closed) return null; // skip archived cards
  const f = parseJobCard(c.name, c.desc);
  if (!f) return null;
  return {
    key: f.key, url: f.url, company: f.company, title: f.title,
    ...(f.location ? { location: f.location } : {}),
    ...(f.jd ? { jd: f.jd } : {}),
  };
}

/** `ID: "evidence"` — the second half of a move-marker's human-readable line. */
function reasonFragment(reason: string): string {
  const id = ruleId(reason);
  const ev = evidenceOf(reason).replace(/\s+/g, ' ').trim();
  const clipped = ev.length > EVIDENCE_MAX ? `${ev.slice(0, EVIDENCE_MAX - 1)}…` : ev;
  return `${id}: "${escapeText(clipped)}"`;
}

/** Per-list counts for the reply. */
type ListCounts = { name: string; out: number; back: number };

const message = (e: unknown) => (e instanceof Error ? e.message.split('\n')[0] : String(e));

async function runActive(ctx: CommandCtx): Promise<HandlerResult | null> {
  try {
    return (await ctx.starter.isRunning({ claim: false })) ? { text: RUN_ACTIVE, uncounted: true } : null;
  } catch (e) {
    ctx.log(`run state unknown: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
    return { text: RUN_UNKNOWN, uncounted: true };
  }
}

async function checkTriggerCard(ctx: CommandCtx): Promise<HandlerResult | null> {
  const card = await ctx.api.card(ctx.action.cardId);
  if (card.idBoard === ctx.boards.jobs) return null;
  if (card.idBoard === ctx.boards.system && isRunsListName(card.list.name) && parseStatusCard(card)) return null;
  return { text: WHERE, uncounted: true };
}

async function compileFilter(ctx: CommandCtx) {
  const cfg = await ctx.config();
  try {
    const r = await compileUser(cfg, { ...stageOpts(ctx), attempts: 1 });
    return { cfg, filter: r.filter, rubric: r.rubric };
  } catch (e) {
    if (e instanceof PrivacyError) return { text: MASKING_REPLY(e.message), uncounted: true } as HandlerResult;
    if (e instanceof CompileFailed) return { text: `I couldn't read your Profiles cards just now: ${e.problems[0]!.card}: ${e.problems[0]!.reason}` } as HandlerResult;
    if (e instanceof CompileUnavailable) {
      if (e.kind === 'quota') return { text: QUOTA_REPLY } as HandlerResult;
      return { text: `The model's reading of your cards didn't check out (${e.reason}). Try again in a minute.` } as HandlerResult;
    }
    throw e;
  }
}

/** Build the reply lines after all moves have been applied. */
function buildReply(
  byList: Map<string, ListCounts>,
  reasons: { reason: string }[],
  notes: { errors: number; unchecked: number; applyFailed: number; badHistory: number; archivedOrigin: number },
): string {
  const listLines: string[] = [];
  for (const { name, out, back } of byList.values()) {
    if (out === 0 && back === 0) continue;
    const parts: string[] = [];
    if (out > 0) parts.push(`out ${out}`);
    if (back > 0) parts.push(`back ${back}`);
    listLines.push(`${name}: ${parts.join(', ')}`);
  }

  const ruleCounts: Record<string, number> = {};
  const ruleExamples: Record<string, Record<string, number>> = {};
  for (const { reason } of reasons) {
    const id = ruleId(reason);
    ruleCounts[id] = (ruleCounts[id] ?? 0) + 1;
    const ev = evidenceOf(reason);
    if (ev) (ruleExamples[id] ??= {})[ev] = (ruleExamples[id]?.[ev] ?? 0) + 1;
  }
  const ruleLines = topRules(ruleCounts, Object.keys(ruleCounts).length).map(([id, n]) => {
    const ex = Object.entries(ruleExamples[id] ?? {}).sort((a, b) => b[1] - a[1]).slice(0, EXAMPLES);
    return `${RULE_TEXT[id] ?? id}: ${n}${ex.length ? ` — ${ex.map(([e, c]) => `${e}${c > 1 ? ` ${c}` : ''}`).join(', ')}` : ''}`;
  });

  const cards = (n: number) => `${n} ${n === 1 ? 'card' : 'cards'}`;
  const lines = [...listLines, ...(ruleLines.length && listLines.length ? [''] : []), ...ruleLines];
  if (notes.errors > 0) lines.push(`${notes.errors} scoring ${notes.errors === 1 ? 'error' : 'errors'}; see the service log.`);
  if (notes.unchecked > 0) lines.push(`${cards(notes.unchecked)} not checked yet; ask again to continue.`);
  if (notes.applyFailed > 0) lines.push(`${notes.applyFailed} ${notes.applyFailed === 1 ? 'move' : 'moves'} failed; see the service log.`);
  if (notes.badHistory > 0) lines.push(`${cards(notes.badHistory)} in Irrelevant could not be restored (marker unreadable); see the service log.`);
  if (notes.archivedOrigin > 0) lines.push(`${cards(notes.archivedOrigin)} stayed in Irrelevant (its origin list is archived).`);
  return lines.join('\n') || NOTHING;
}

/** True when the user moved the card after the bot's last Irrelevant placement (rescued from Irrelevant). */
export function userRescued(comments: TComment[], listChanges: TListChangeAction[], botId: string): boolean {
  const marker = newestMoveMarker(comments, botId);
  if (!marker) return false;
  const newestChange = [...listChanges].sort((a, b) => Date.parse(b.date) - Date.parse(a.date)).at(0);
  return newestChange !== undefined
    && newestChange.idMemberCreator !== botId
    && Date.parse(newestChange.date) > Date.parse(marker.date);
}

/**
 * A card's score as refilter sees it: the one in its newest scored refilter comment, else its trace score.
 * `since` is the newer of the card's creation and its latest refilter comment; a Profiles edit after it
 * makes the score stale.
 */
export type StoredScore = { score: number | null; since: Date };
export function storedScore(card: TCard, comments: TComment[], botId: string): StoredScore {
  const own = refilterComments(comments, botId);
  const created = cardCreatedAt(card.id);
  const latest = own[0] ? new Date(own[0].date) : null;
  const since = latest && latest > created ? latest : created;
  for (const c of own) {
    const n = markerScore(c.text);
    if (n !== null) return { score: n, since };
  }
  return { score: parseJobTrace(card.desc)?.score ?? null, since };
}

/** Profiles-board description edit times since `since`; null when the history can't be read. */
export async function profileEdits(ctx: CommandCtx, since: Date): Promise<number[] | null> {
  try {
    return (await configChangesSince(ctx.api, ctx.boards.profiles, since)).map((c) => Date.parse(c.at));
  } catch (e) {
    ctx.log(`refilter: Profiles history unreadable, re-scoring every card: ${message(e)}`);
    return null;
  }
}

export const needsRescore = (s: StoredScore, edits: number[] | null): boolean =>
  s.score === null || edits === null || edits.some((t) => t > s.since.getTime());

const scoreReason = (n: number) => `SCORE_BELOW_MIN: "${n}/10"`;

/** One card in refilter's fixed order: run columns newest first, then Irrelevant; cards newest first. */
type Slot = { card: TCard; job: Job; list: { id: string; name: string }; at: number; irrelevant: boolean };
type Plan =
  | { kind: 'out'; reason: string }
  | { kind: 'back'; to: { id: string; name: string }; score: number }
  | { kind: 'score'; to?: { id: string; name: string } }
  | null;

const position = (s: Slot) => `${s.list.id}.${s.card.id}`;

/**
 * Where the last refilter stopped, read only from the newest refilter reply (Jobs board and System › Runs).
 * A reply with `refilter=done`, or none at all, means start fresh. Only the bot's own markers count.
 */
async function readCursor(ctx: CommandCtx): Promise<string | null> {
  const since = new Date(ctx.now.getTime() - 7 * 24 * 3600 * 1000).toISOString();
  const boardIds = [...new Set([ctx.boards.jobs, ctx.boards.system])];
  const comments = (await Promise.all(boardIds.map((b) => ctx.api.boardComments(b, { since })))).flat();
  const newest = comments
    .filter((c) => c.idMemberCreator === ctx.me.id)
    .map((c) => ({ date: Date.parse(c.date), cursor: parseMarker(c.text)?.refilter }))
    .filter((x) => x.cursor !== undefined)
    .sort((a, b) => b.date - a.date)[0];
  return newest && newest.cursor !== 'done' ? newest.cursor! : null;
}

/** The slots after `cursor`; all of them when there is none or its list is gone. */
function resume(slots: Slot[], lists: { id: string }[], cursor: string | null, log: (s: string) => void) {
  if (!cursor) return { todo: slots, from: null };
  const [listId, cardId] = cursor.split('.') as [string, string];
  const at = lists.findIndex((l) => l.id === listId);
  if (at < 0) {
    log(`refilter: resume list ${listId} is gone; starting fresh`);
    return { todo: slots, from: null };
  }
  return { todo: slots.filter((s) => s.at > at || (s.at === at && s.card.id < cardId)), from: cursor };
}

export async function refilterColumn(ctx: CommandCtx, _args: unknown): Promise<HandlerResult> {
  const overallDeadline = Date.now() + HANDLER_BUDGET_MS;

  const where = await checkTriggerCard(ctx);
  if (where) return where;

  const busy = await runActive(ctx);
  if (busy) return busy;

  let cursor: string | null = null;
  try {
    cursor = await readCursor(ctx);
  } catch (e) {
    ctx.log(`refilter: resume point unreadable, starting fresh: ${message(e)}`);
  }

  const compiled = await compileFilter(ctx);
  if ('text' in compiled) return compiled;
  const { cfg, filter, rubric } = compiled;
  const minScore = cfg.settings.min_score;
  const me = ctx.me.id;

  // To apply is out of scope: the user put those cards there.
  const jobLists = await ensureJobLists(ctx.api, ctx.boards.jobs);
  const allLists = await ctx.api.lists(ctx.boards.jobs, 'open');
  // The first 8 hex chars of a Trello id are its creation time, so id order is age order.
  const runCols = allLists.filter((l) => isRunColumnName(l.name)).sort((a, b) => (a.id < b.id ? 1 : -1));
  const irrelevant = { id: jobLists['Irrelevant'], name: 'Irrelevant' };
  const lists = [...runCols.map((l) => ({ id: l.id, name: l.name })), irrelevant];

  const slots: Slot[] = [];
  for (const [at, list] of lists.entries()) {
    const cards = [...await ctx.api.listCards(list.id)].sort((a, b) => (a.id < b.id ? 1 : -1));
    for (const card of cards) {
      if (isRunSummaryTitle(card.name)) continue;
      const job = jobOf(card);
      if (job) slots.push({ card, job, list, at, irrelevant: list.id === irrelevant.id });
    }
  }
  const { todo, from } = resume(slots, lists, cursor, ctx.log);

  const oldest = todo.reduce((t, s) => Math.min(t, cardCreatedAt(s.card.id).getTime()), Date.now());
  const edits = todo.length ? await profileEdits(ctx, new Date(oldest)) : [];

  // Every card before `cut` is finished; the rest wait for the next refilter.
  let cut = todo.length;
  let badHistory = 0;
  let archivedOrigin = 0;
  const plans: Plan[] = [];
  const planCard = async ({ card, job, irrelevant: inIrrelevant }: Slot): Promise<Plan> => {
    const comments = await ctx.api.cardComments(card.id, { pageSize: 1000 });
    if (!inIrrelevant) {
      if (newestMoveMarker(comments, me) && userRescued(comments, await ctx.api.cardListActions(card.id), me)) return null;
      const reason = filter(job);
      if (reason !== null) return { kind: 'out', reason };
      const st = storedScore(card, comments, me);
      if (needsRescore(st, edits)) return { kind: 'score' };
      return st.score! < minScore ? { kind: 'out', reason: scoreReason(st.score!) } : null;
    }
    const listChanges = await ctx.api.cardListActions(card.id);
    if (!botPlacedInIrrelevant(comments, listChanges, me, irrelevant.id)) return null;
    const marker = newestMoveMarker(comments, me);
    const originId = marker ? parseMoveMarkerOrigin(marker.text) : null;
    if (!originId) {
      ctx.log(`refilter: card ${card.id} in Irrelevant has bot-placed marker but no parseable origin`);
      badHistory++;
      return null;
    }
    if (filter(job) !== null) return null;
    const origin = allLists.find((l) => l.id === originId);
    if (!origin) { archivedOrigin++; return null; }
    const to = { id: origin.id, name: origin.name };
    const st = storedScore(card, comments, me);
    if (needsRescore(st, edits)) return { kind: 'score', to };
    return st.score! >= minScore ? { kind: 'back', to, score: st.score! } : null;
  };
  const workDeadline = overallDeadline - MOVE_RESERVE_MS;
  const byList = new Map<string, ListCounts>();
  const counts = (l: { id: string; name: string }) => {
    const e = byList.get(l.id) ?? { name: l.name, out: 0, back: 0 };
    byList.set(l.id, e);
    return e;
  };
  const reasons: { reason: string }[] = [];
  let scoreErrors = 0;
  let applyFailed = 0;
  let scoreCtx: ReturnType<typeof buildScoreContext> | undefined;

  // Chunks of the fixed order, each planned, scored and moved before the next, so `cut` only moves forward.
  // The run's first card gets its own allowance past the work window, so a slow compile still makes progress.
  let next = 0;
  while (next < cut) {
    const start = next;
    while (next < todo.length && next - start < CHUNK) {
      if (ctx.signal.aborted) break;
      const late = Date.now() >= workDeadline;
      if (late && (next > 0 || overallDeadline - Date.now() < FIRST_CARD_MIN_MS)) break;
      plans[next] = await planCard(todo[next]!);
      next++;
    }
    if (next === start) {
      if (start === 0 && todo.length > 0 && !ctx.signal.aborted) {
        ctx.log('refilter: out of time before the first card');
        return { text: OUT_OF_TIME };
      }
      cut = start;
      break;
    }

    const queued: number[] = [];
    for (let i = start; i < next; i++) if (plans[i]?.kind === 'score') queued.push(i);
    if (queued.length > 0) {
      const { llm, log, call, signal } = stageOpts(ctx);
      try {
        scoreCtx ??= buildScoreContext({ user: cfg, profile: { rubric, cv: cfg.sharedCv }, llm, translateTitle: false });
      } catch (e) {
        if (e instanceof PrivacyError) return { text: MASKING_REPLY(e.message), uncounted: true };
        throw e;
      }
      const deadline = start === 0 ? Math.max(workDeadline, Date.now() + FIRST_SCORE_MS) : workDeadline;
      const result = await scoreAll(scoreCtx, queued.map((i) => todo[i]!.job), { call: { ...call, signal }, deadline, log });
      const stopped = result.aborted !== null || signal.aborted;
      scoreErrors += result.errors.length;
      const scores = new Map(result.results.map((r) => [r.key, r.score]));
      for (const i of queued) {
        const p = plans[i] as { kind: 'score'; to?: { id: string; name: string } };
        const score = scores.get(todo[i]!.job.key);
        if (score === undefined) {
          // Stopped early (time, quota): this card and the rest wait. A plain scoring error leaves the card.
          if (stopped && i < next) next = i;
          plans[i] = null;
        } else if (p.to) {
          plans[i] = score >= minScore ? { kind: 'back', to: p.to, score } : null;
        } else {
          plans[i] = score < minScore ? { kind: 'out', reason: scoreReason(score) } : null;
        }
      }
    }

    for (let i = start; i < next; i++) {
      const p = plans[i];
      if (!p || p.kind === 'score') continue;
      if (ctx.signal.aborted || (i > 0 && Date.now() >= overallDeadline)) { next = i; break; }
      const { card, list } = todo[i]!;
      try {
        // Re-read right before writing (invariant 13).
        const fresh = await ctx.api.card(card.id);
        if (fresh.closed || fresh.idList !== list.id) continue;
        const comments = await ctx.api.cardComments(card.id, { pageSize: 1000 });
        const listChanges = await ctx.api.cardListActions(card.id);
        if (p.kind === 'out') {
          if (userRescued(comments, listChanges, me)) continue;
          await ctx.api.comment(card.id, moveMarker(reasonFragment(p.reason), list.id));
          await ctx.api.moveCard(card.id, irrelevant.id);
          counts(list).out++;
          reasons.push({ reason: p.reason });
        } else {
          if (!botPlacedInIrrelevant(comments, listChanges, me, irrelevant.id)) continue;
          // Move first so a comment failure cannot leave the card stuck in Irrelevant.
          await ctx.api.moveCard(card.id, p.to.id);
          counts(p.to).back++;
          try {
            await ctx.api.comment(card.id, moveBackMarker(p.score));
          } catch (ce) {
            if (isGuardError(ce)) throw ce;
            ctx.log(`refilter move-back comment ${card.id} failed: ${message(ce)}`);
          }
        }
      } catch (e) {
        if (isGuardError(e)) {
          ctx.log(`refilter stopped by the guard at ${card.id}: ${message(e)}`);
          throw e;
        }
        ctx.log(`refilter ${p.kind === 'out' ? 'move-out' : 'move-back'} ${card.id} failed: ${message(e)}`);
        applyFailed++;
      }
    }
    if (next < todo.length && next - start < CHUNK) { cut = next; break; }
  }
  if (applyFailed > 0) ctx.log(`refilter: ${applyFailed} failed; see the service log`);

  const unchecked = todo.length - cut;
  const resumeAt = cut === todo.length ? 'done' : cut > 0 ? position(todo[cut - 1]!) : (from ?? 'done');
  const text = buildReply(byList, reasons, { errors: scoreErrors, unchecked, applyFailed, badHistory, archivedOrigin });
  return { text, refilter: resumeAt };
}
