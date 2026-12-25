// `refilter`: applies the current Profiles board to open run columns, moving non-matching cards to
// Irrelevant and bot-moved ones back when they pass again (docs/refilter-design.md).
import { CompileFailed, CompileUnavailable } from '../compile/compile.ts';
import { RULE_TEXT } from '../compile/filter.ts';
import type { Job } from '../pipeline/keys.ts';
import { scoreAll } from '../pipeline/score.ts';
import { buildScoreContext, PrivacyError } from '../privacy.ts';
import { compileUser } from '../run/profiles.ts';
import { RUNS_LIST, parseStatusCard, topRules } from '../run/status.ts';
import { evidenceOf, ruleId } from '../run/stats.ts';
import type { TCard, TListChangeAction, TComment } from '../trello/api.ts';
import { isRunColumnName, isRunSummaryTitle, normalizeListName, parseJobTrace } from '../trello/cards.ts';
import { cardCreatedAt, configChangesSince } from '../trello/config-changes.ts';
import { ensureJobLists } from '../trello/job-lists.ts';
import {
  moveMarker, moveBackMarker, botPlacedInIrrelevant, movedToIrrelevantByBot, newestMoveMarker, parseMoveMarkerOrigin,
} from '../trello/refilter-marker.ts';
import { isGuardError } from '../trello/scoped.ts';
import { parseJobCard } from './context.ts';
import type { CommandCtx, HandlerResult } from './handlers.ts';
import { parseMarker } from './marker.ts';
import { escapeText } from './reply.ts';
import { MASKING_REPLY, QUOTA_REPLY } from './stages/call.ts';
import { stageOpts } from './stages/handler.ts';

/**
 * Overall cap from handler entry to reply, well inside the dispatcher's 300 s comment timeout.
 * Planning and apply each cap at the earlier of their own budget and this deadline.
 */
export const HANDLER_BUDGET_MS = 240_000;
/** Stops starting writes this long after compile and planning finish, inside the comment's 5-minute timeout. */
export const APPLY_BUDGET_MS = 180_000;
/** Stops scanning columns after this long; partial run is reported and the user reruns. */
export const PLAN_BUDGET_MS = 120_000;
const EXAMPLES = 3;
const EVIDENCE_MAX = 120;

const WHERE = "`refilter` works on any card on the Jobs board, or on a run's status card in System › Runs.";
const RUN_ACTIVE = 'A run is in progress, so I changed nothing. Try `refilter` again once its status card appears.';
const RUN_UNKNOWN = "I couldn't check whether a run is in progress, so I changed nothing. Try again in a few minutes.";
const NOTHING = 'Nothing to change.';

/** The job a card holds, as the filter sees it: no employment type, so the rules that need one never reject. */
function jobOf(c: TCard): Job | null {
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

/** Item ready to move to Irrelevant. */
type MoveOutItem = { card: TCard; fromListId: string; fromListName: string; reason: string };
/** Item ready to move back from Irrelevant. */
type MoveBackItem = { card: TCard; toListId: string; toListName: string };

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
  if (card.idBoard === ctx.boards.system && card.list.name.trim() === RUNS_LIST && parseStatusCard(card)) return null;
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
  scored: { errors: number; partial: boolean; applyLeft: number; applyFailed: number; badHistory: number; uncheckedIrrelevant: number },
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

  const lines = [...listLines, ...(ruleLines.length && listLines.length ? [''] : []), ...ruleLines];
  if (scored.errors > 0) lines.push(`${scored.errors} scoring ${scored.errors === 1 ? 'error' : 'errors'}; see the service log.`);
  if (scored.partial) lines.push('Some columns were not fully scanned; ask again to continue.');
  if (scored.uncheckedIrrelevant > 0) {
    const n = scored.uncheckedIrrelevant;
    lines.push(`${n} ${n === 1 ? 'card' : 'cards'} in Irrelevant not yet checked; ask again to continue.`);
  }
  if (scored.applyLeft > 0) lines.push(`${scored.applyLeft} planned ${scored.applyLeft === 1 ? 'move' : 'moves'} not done; ask again to continue.`);
  if (scored.applyFailed > 0) lines.push(`${scored.applyFailed} ${scored.applyFailed === 1 ? 'move' : 'moves'} failed; see the service log.`);
  if (scored.badHistory > 0) lines.push(`${scored.badHistory} ${scored.badHistory === 1 ? 'card' : 'cards'} in Irrelevant could not be restored (marker unreadable); see the service log.`);
  return lines.join('\n') || NOTHING;
}

/** True when the user moved the card after the bot's last Irrelevant placement (rescued from Irrelevant). */
function userRescued(comments: TComment[], listChanges: TListChangeAction[], botId: string): boolean {
  const marker = newestMoveMarker(comments, botId);
  if (!marker) return false;
  const newestChange = [...listChanges].sort((a, b) => Date.parse(b.date) - Date.parse(a.date)).at(0);
  return newestChange !== undefined
    && newestChange.idMemberCreator !== botId
    && Date.parse(newestChange.date) > Date.parse(marker.date);
}

export async function refilterColumn(ctx: CommandCtx, _args: unknown): Promise<HandlerResult> {
  const overallDeadline = Date.now() + HANDLER_BUDGET_MS;

  const where = await checkTriggerCard(ctx);
  if (where) return where;

  const busy = await runActive(ctx);
  if (busy) return busy;

  // --- Resume cursor from previous partial run ---
  // The bot's latest refilter reply on the Jobs board may carry a cursor in its marker's `cursor`
  // param, recording the last Irrelevant card fully processed before the plan budget ran out.
  let resumeCursor: string | null = null;
  try {
    const since = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
    const boardCmts = await ctx.api.boardComments(ctx.boards.jobs, { since });
    const botCmts = boardCmts.filter(c => c.idMemberCreator === ctx.me.id).sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
    for (const c of botCmts) {
      const m = parseMarker(c.text);
      if (m?.cursor) { resumeCursor = m.cursor; break; }
    }
  } catch (e) {
    ctx.log(`refilter: cursor read failed, starting from beginning: ${message(e)}`);
  }

  const compiled = await compileFilter(ctx);
  if ('text' in compiled) return compiled;
  const { cfg, filter, rubric } = compiled;

  // Ensure standard lists (Irrelevant, To apply) exist and find run columns.
  // To apply is never touched by refilter (user placed cards there deliberately; option A).
  const jobLists = await ensureJobLists(ctx.api, ctx.boards.jobs);
  const allLists = await ctx.api.lists(ctx.boards.jobs, 'open');
  // Newest run columns first (by creation time embedded in the Trello list id) so they are scored/moved
  // before older ones when the budget runs out. The first 8 hex chars of a Trello id are a Unix timestamp.
  const runCols = allLists.filter((l) => isRunColumnName(l.name))
    .sort((a, b) => parseInt(b.id.slice(0, 8), 16) - parseInt(a.id.slice(0, 8), 16));
  const irrelevantListId = jobLists['Irrelevant'];

  // --- Plan phase: scan run columns and Irrelevant ---
  const planDeadline = Math.min(Date.now() + PLAN_BUDGET_MS, overallDeadline);
  const moveOutItems: MoveOutItem[] = [];
  const passItems: { card: TCard; job: Job; fromListId: string; fromListName: string }[] = [];
  let partialScan = false;

  for (const col of runCols) {
    if (Date.now() >= planDeadline || ctx.signal.aborted) { partialScan = true; break; }
    const cards = await ctx.api.listCards(col.id);
    for (const card of cards) {
      if (isRunSummaryTitle(card.name)) continue;
      const job = jobOf(card);
      if (!job) continue; // null for archived cards or non-job cards
      const reason = filter(job);
      if (reason !== null) {
        moveOutItems.push({ card, fromListId: col.id, fromListName: col.name, reason });
      } else {
        passItems.push({ card, job, fromListId: col.id, fromListName: col.name });
      }
    }
  }

  // Scan Irrelevant for restore candidates, newest cards first so the most recently placed cards
  // are reached before older ones when the plan budget runs out.
  // With a resume cursor, skip cards processed in a previous partial run (cursor = last processed id).
  // Trello list order is typically oldest first; sort descending by card id (encodes creation time).
  type RestoreCandidate = { card: TCard; job: Job; toListId: string; toListName: string; markerDate: Date };
  const restoreCandidates: RestoreCandidate[] = [];
  let archivedOriginCount = 0;
  let badHistoryCount = 0;
  let irrelevantStarted = 0;
  let lastIrrelevantProcessed: string | null = null;
  let uncheckedIrrelevantCount = 0;
  if (!ctx.signal.aborted) {
    const irrelevantCardsRaw = await ctx.api.listCards(irrelevantListId);
    // Sort newest first (Trello id first 8 hex chars = creation timestamp).
    const irrelevantCards = [...irrelevantCardsRaw].sort((a, b) =>
      parseInt(b.id.slice(0, 8), 16) - parseInt(a.id.slice(0, 8), 16));
    for (const card of irrelevantCards) {
      // Skip cards already processed by a previous partial run (they are newer than the cursor).
      if (resumeCursor && card.id > resumeCursor) continue;
      if (Date.now() >= planDeadline) { break; }
      irrelevantStarted++;
      lastIrrelevantProcessed = card.id;
      if (isRunSummaryTitle(card.name)) continue;
      if (card.closed) continue; // skip archived cards in Irrelevant
      const job = jobOf(card);
      if (!job) continue;
      const comments = await ctx.api.cardComments(card.id, { pageSize: 1000 });
      const listChanges = await ctx.api.cardListActions(card.id);
      if (!botPlacedInIrrelevant(comments, listChanges, ctx.me.id, irrelevantListId)) continue;
      const marker = newestMoveMarker(comments, ctx.me.id);
      const originListId = marker ? parseMoveMarkerOrigin(marker.text) : null;
      if (!originListId || !marker) {
        // Bot placed the card but marker is unreadable — log and report, never skip silently.
        ctx.log(`refilter: card ${card.id} in Irrelevant has bot-placed marker but no parseable origin`);
        badHistoryCount++;
        continue;
      }
      if (filter(job) !== null) continue; // still fails filter, stays in Irrelevant
      // Check the origin list is still open; if archived, skip instead of throwing a guard error.
      const originList = allLists.find((l) => l.id === originListId);
      if (!originList) { archivedOriginCount++; continue; }
      restoreCandidates.push({ card, job, toListId: originListId, toListName: originList.name, markerDate: new Date(marker.date) });
    }
    // Count cards not yet reached (eligible = cards this run should cover, started = cards reached).
    const eligibleCount = resumeCursor
      ? irrelevantCards.filter(c => c.id <= resumeCursor).length
      : irrelevantCards.length;
    uncheckedIrrelevantCount = Math.max(0, eligibleCount - irrelevantStarted);
  }

  // --- Score phase ---
  // For cards with a stored score (trace line `**Score:** n/10` in desc): compare directly with
  // the current min_score, no model call needed unless a Profiles card was edited after the card's
  // relevant date (creation for pass items; last refilter move for Irrelevant candidates).
  // Cards without a stored score (old cards, pre-trace) are always sent to the model.
  // This handles min_score changes without requiring a Profiles edit (N1 fix), and makes reruns
  // cheap when no config change happened (C1 fix via cursor + stored score).
  const minScore = cfg.settings.min_score;
  const moveBackItems: MoveBackItem[] = [];
  let scoreErrors = 0;

  // Determine the earliest date we care about to bound the config-change lookup.
  const allRelevantDates: Date[] = [
    ...restoreCandidates.map((c) => c.markerDate),
    ...passItems.map((c) => cardCreatedAt(c.card.id)),
  ];
  const oldestDate = allRelevantDates.length > 0
    ? new Date(Math.min(...allRelevantDates.map((d) => d.getTime())))
    : new Date();

  let configChangeTimes: number[] = [];
  if (allRelevantDates.length > 0) {
    try {
      const changes = await configChangesSince(ctx.api, ctx.boards.profiles, oldestDate);
      configChangeTimes = changes.map((c) => Date.parse(c.at));
    } catch (e) {
      ctx.log(`refilter: config history unavailable, treating all cards as needing re-score: ${message(e)}`);
      // Fail open (treat everything as changed): score all candidates as before.
      configChangeTimes = [Date.now()];
    }
  }

  // Returns true if any Config card on the Profiles board was edited after `since`.
  const profileChangedSince = (since: Date): boolean =>
    configChangeTimes.some((t) => t >= since.getTime());

  // Build score queues. For cards WITH a stored score: use it directly unless a Profiles edit since
  // the card's relevant date demands re-scoring. For cards WITHOUT a stored score: always re-score.
  const scoreRestoreCandidates: RestoreCandidate[] = [];
  for (const cand of restoreCandidates) {
    const trace = parseJobTrace(cand.card.desc);
    if (trace !== null) {
      if (profileChangedSince(cand.markerDate)) {
        scoreRestoreCandidates.push(cand); // Profiles edited → re-score
      } else {
        // Stored score, no Profiles edit → compare directly (handles min_score changes).
        if (trace.score >= minScore) {
          moveBackItems.push({ card: cand.card, toListId: cand.toListId, toListName: cand.toListName });
        }
        // Else: stored score < min_score → stays in Irrelevant.
      }
    } else {
      // No stored score (old card) → always re-score.
      scoreRestoreCandidates.push(cand);
    }
  }

  const scorePassItems: { card: TCard; job: Job; fromListId: string; fromListName: string }[] = [];
  for (const item of passItems) {
    const trace = parseJobTrace(item.card.desc);
    if (trace !== null) {
      if (profileChangedSince(cardCreatedAt(item.card.id))) {
        scorePassItems.push(item); // Profiles edited → re-score
      } else {
        // Stored score, no Profiles edit → compare directly.
        if (trace.score < minScore) {
          moveOutItems.push({ ...item, reason: `SCORE_BELOW_MIN: "${trace.score}/10"` });
        }
        // Else: score >= min → stays (no action).
      }
    } else {
      // No stored score → always re-score.
      scorePassItems.push(item);
    }
  }

  const scoreJobs = [...scoreRestoreCandidates.map((c) => c.job), ...scorePassItems.map((c) => c.job)];

  if (scoreJobs.length > 0) {
    const { llm, signal, log, call } = stageOpts(ctx);
    let scoreCtx;
    try {
      scoreCtx = buildScoreContext({ user: cfg, profile: { rubric, cv: cfg.sharedCv }, llm, translateTitle: false });
    } catch (e) {
      if (e instanceof PrivacyError) return { text: MASKING_REPLY(e.message), uncounted: true };
      throw e;
    }
    // Reserve half the apply budget for scoring; the other half for writes.
    const scoringDeadline = Math.min(Date.now() + Math.floor(APPLY_BUDGET_MS / 2), overallDeadline);
    const result = await scoreAll(scoreCtx, scoreJobs, { call, deadline: scoringDeadline, log });
    scoreErrors = result.errors.length;
    const scoreMap = new Map(result.results.map((r) => [r.key, r.score]));

    for (const cand of scoreRestoreCandidates) {
      const score = scoreMap.get(cand.job.key);
      if (score === undefined) continue; // not scored (budget hit) — leave in Irrelevant
      if (score >= minScore) {
        moveBackItems.push({ card: cand.card, toListId: cand.toListId, toListName: cand.toListName });
      }
      // Else: score < min_score — stays in Irrelevant
    }

    for (const item of scorePassItems) {
      const score = scoreMap.get(item.job.key);
      if (score !== undefined && score < minScore) {
        moveOutItems.push({ ...item, reason: `SCORE_BELOW_MIN: "${score}/10"` });
      }
      // Else: not scored (budget hit) or score >= min_score — stays in column.
    }
  }

  // --- Apply phase ---
  const byList = new Map<string, ListCounts>();
  const getList = (id: string, name: string) => {
    const e = byList.get(id) ?? { name, out: 0, back: 0 };
    byList.set(id, e);
    return e;
  };

  const applyDeadline = Math.min(Date.now() + APPLY_BUDGET_MS, overallDeadline);
  const reasons: { reason: string }[] = [];
  let applyFailed = 0;
  let applyLeft = 0;

  for (let i = 0; i < moveOutItems.length; i++) {
    if (Date.now() >= applyDeadline || ctx.signal.aborted) {
      applyLeft += moveOutItems.length - i + moveBackItems.length;
      break;
    }
    const item = moveOutItems[i]!;
    try {
      const fresh = await ctx.api.card(item.card.id);
      if (fresh.closed || fresh.idList !== item.fromListId) continue; // moved or archived since
      // Rescue check: if the user dragged the card out of Irrelevant after the bot placed it there,
      // skip — the user chose to keep it and their intent overrides the filter/score.
      const comments = await ctx.api.cardComments(item.card.id, { pageSize: 1000 });
      const listChanges = await ctx.api.cardListActions(item.card.id);
      if (userRescued(comments, listChanges, ctx.me.id)) continue;
      await ctx.api.comment(item.card.id, moveMarker(reasonFragment(item.reason), item.fromListId));
      await ctx.api.moveCard(item.card.id, irrelevantListId);
      getList(item.fromListId, item.fromListName).out++;
      reasons.push({ reason: item.reason });
    } catch (e) {
      if (isGuardError(e)) {
        ctx.log(`refilter stopped by the guard at ${item.card.id}: ${message(e)}`);
        throw e;
      }
      ctx.log(`refilter move-out ${item.card.id} failed: ${message(e)}`);
      applyFailed++;
    }
  }

  for (let i = 0; i < moveBackItems.length; i++) {
    if (Date.now() >= applyDeadline || ctx.signal.aborted) {
      applyLeft += moveBackItems.length - i;
      break;
    }
    const item = moveBackItems[i]!;
    try {
      // Re-read right before writing to enforce invariant 13.
      const fresh = await ctx.api.card(item.card.id);
      if (fresh.closed || fresh.idList !== irrelevantListId) continue; // archived or user moved since
      const comments = await ctx.api.cardComments(item.card.id, { pageSize: 1000 });
      const listChanges = await ctx.api.cardListActions(item.card.id);
      if (!botPlacedInIrrelevant(comments, listChanges, ctx.me.id, irrelevantListId)) continue;
      // Move first so a comment failure cannot leave the card stuck in Irrelevant.
      await ctx.api.moveCard(item.card.id, item.toListId);
      getList(item.toListId, item.toListName).back++;
      try {
        await ctx.api.comment(item.card.id, moveBackMarker());
      } catch (ce) {
        if (isGuardError(ce)) throw ce;
        ctx.log(`refilter move-back comment ${item.card.id} failed: ${message(ce)}`);
      }
    } catch (e) {
      if (isGuardError(e)) {
        ctx.log(`refilter stopped by the guard at ${item.card.id}: ${message(e)}`);
        throw e;
      }
      ctx.log(`refilter move-back ${item.card.id} failed: ${message(e)}`);
      applyFailed++;
    }
  }

  if (applyFailed > 0) ctx.log(`refilter: ${applyFailed} failed; see the service log`);

  const totalOut = [...byList.values()].reduce((s, v) => s + v.out, 0);
  const totalBack = [...byList.values()].reduce((s, v) => s + v.back, 0);
  if (totalOut === 0 && totalBack === 0 && !partialScan && uncheckedIrrelevantCount === 0 && applyLeft === 0 && archivedOriginCount === 0 && badHistoryCount === 0) return { text: NOTHING };

  const reply = buildReply(byList, reasons, { errors: scoreErrors, partial: partialScan, uncheckedIrrelevant: uncheckedIrrelevantCount, applyLeft, applyFailed, badHistory: badHistoryCount });
  // Embed a resume cursor in the marker when the Irrelevant scan was cut short, so the next run
  // picks up where this one stopped (the marker's `cursor` param carries the last-processed card id).
  const cursorForReply = uncheckedIrrelevantCount > 0 ? lastIrrelevantProcessed : null;
  if (archivedOriginCount > 0) {
    const n = archivedOriginCount;
    const full = `${reply}\n${n} ${n === 1 ? 'card' : 'cards'} stayed in Irrelevant (its origin list is archived).`.trimStart();
    return { text: full, ...(cursorForReply ? { cursor: cursorForReply } : {}) };
  }
  return { text: reply, ...(cursorForReply ? { cursor: cursorForReply } : {}) };
}
