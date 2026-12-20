// `refilter`: the current Profiles board applied to every open run column (docs/refilter-design.md). Hiding is
// archiving with the bot's hide marker; only a card carrying that marker comes back.
import { CompileFailed, CompileUnavailable } from '../compile/compile.ts';
import { RULE_TEXT } from '../compile/filter.ts';
import type { Job } from '../pipeline/keys.ts';
import { PrivacyError } from '../privacy.ts';
import { compileUser } from '../run/profiles.ts';
import { RUNS_LIST, parseStatusCard, topRules } from '../run/status.ts';
import { evidenceOf, ruleId } from '../run/stats.ts';
import type { TCard, TCloseAction, TComment } from '../trello/api.ts';
import { isRunColumnName, isRunSummaryTitle } from '../trello/cards.ts';
import { CANCEL_MARKER, HIDE_MARKER, RESTORE_MARKER, hiddenByRefilter, markedHidden } from '../trello/refilter-marker.ts';
import { ImmutableCardError, isGuardError } from '../trello/scoped.ts';
import { proposal } from './confirm.ts';
import { parseJobCard } from './context.ts';
import type { CommandCtx, HandlerResult } from './handlers.ts';
import { escapeText } from './reply.ts';
import { MASKING_REPLY, QUOTA_REPLY } from './stages/call.ts';
import { stageOpts } from './stages/handler.ts';

export type RefilterPlan = { hide: { card: TCard; reason: string }[]; restore: TCard[]; unchanged: number };

/**
 * Overall cap from handler entry to reply, well inside the dispatcher's 300 s comment timeout.
 * Planning and apply each cap at the earlier of their own budget and this deadline.
 */
export const HANDLER_BUDGET_MS = 240_000;
/** Stops starting writes this long after compile and planning finish, inside the comment's 5-minute timeout. */
export const APPLY_BUDGET_MS = 180_000;
/** Stops planning columns after this long; the confirmed run then applies only what was planned. */
export const PLAN_BUDGET_MS = 120_000;
const EXAMPLES = 3;
const EVIDENCE_MAX = 120;

const WHERE = "`refilter` works on any card on the Jobs board, or on a run's status card in System › Runs.";
const NO_COLUMNS = 'No open run columns found on the Jobs board.';
const RUN_ACTIVE = 'A run is in progress, so I changed nothing. Try `refilter` again once its status card appears.';
const RUN_UNKNOWN = "I couldn't check whether a run is in progress, so I changed nothing. Try again in a few minutes.";
const NOTHING = 'Nothing would change.';

/** The job a card holds, as the filter sees it: no employment type, so the rules that need one never reject. */
function jobOf(c: TCard): Job | null {
  const f = parseJobCard(c.name, c.desc);
  if (!f) return null;
  return {
    key: f.key, url: f.url, company: f.company, title: f.title,
    ...(f.location ? { location: f.location } : {}),
    ...(f.jd ? { jd: f.jd } : {}),
  };
}

/**
 * `comments` holds each job card's comments, `closes` the close actions of each archived card the bot marked hidden.
 * An open card whose newest re-filter comment is a hide marker was brought back by the user, so it stays.
 */
export function planRefilter(
  cards: TCard[],
  comments: Map<string, TComment[]>,
  closes: Map<string, TCloseAction[]>,
  filter: (job: Job) => string | null,
  o: { listId: string; botId: string },
): RefilterPlan {
  const plan: RefilterPlan = { hide: [], restore: [], unchanged: 0 };
  for (const card of cards) {
    if (card.idList !== o.listId || isRunSummaryTitle(card.name)) continue;
    const job = jobOf(card);
    if (!job) continue;
    const reason = filter(job);
    const own = comments.get(card.id) ?? [];
    if (!card.closed && reason !== null && !markedHidden(own, o.botId)) plan.hide.push({ card, reason });
    else if (card.closed && reason === null && hiddenByRefilter(own, closes.get(card.id) ?? [], o.botId)) plan.restore.push(card);
    else plan.unchanged++;
  }
  return plan;
}

/** `RULE: "evidence"` on one line; the evidence is job text, so Trello markup in it is escaped. */
export function hideMarker(reason: string): string {
  const id = ruleId(reason);
  const ev = evidenceOf(reason).replace(/\s+/g, ' ').trim();
  const clipped = ev.length > EVIDENCE_MAX ? `${ev.slice(0, EVIDENCE_MAX - 1)}…` : ev;
  return `${HIDE_MARKER} · ${id}: "${escapeText(clipped)}"`;
}

const counts = (hide: number, restore: number, unchanged: number) => `Hide ${hide} · restore ${restore} · unchanged ${unchanged}`;

/** The dry run: counts, then each rule with its count and up to three pieces of evidence, most frequent first. */
export function planText(p: RefilterPlan): string {
  const rules: Record<string, number> = {};
  const examples: Record<string, Record<string, number>> = {};
  for (const { reason } of p.hide) {
    const id = ruleId(reason);
    rules[id] = (rules[id] ?? 0) + 1;
    const ev = evidenceOf(reason);
    if (ev) (examples[id] ??= {})[ev] = (examples[id]?.[ev] ?? 0) + 1;
  }
  const lines = topRules(rules, Object.keys(rules).length).map(([id, n]) => {
    const ex = Object.entries(examples[id] ?? {}).sort((a, b) => b[1] - a[1]).slice(0, EXAMPLES);
    return `Hide ${n}: ${RULE_TEXT[id] ?? id}${ex.length ? ` — ${ex.map(([e, c]) => `${e} ${c}`).join(', ')}` : ''}`;
  });
  return [counts(p.hide.length, p.restore.length, p.unchanged), ...lines].join('\n');
}

type Column = { listId: string; name: string };

/** All open run columns on the Jobs board. */
async function findColumns(ctx: CommandCtx): Promise<Column[]> {
  const lists = await ctx.api.lists(ctx.boards.jobs, 'open');
  return lists.filter((l) => isRunColumnName(l.name)).map((l) => ({ listId: l.id, name: l.name }));
}

async function runActive(ctx: CommandCtx): Promise<HandlerResult | null> {
  try {
    return (await ctx.starter.isRunning({ claim: false })) ? { text: RUN_ACTIVE, uncounted: true } : null;
  } catch (e) {
    ctx.log(`run state unknown: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
    return { text: RUN_UNKNOWN, uncounted: true };
  }
}

async function compileFilter(ctx: CommandCtx): Promise<((job: Job) => string | null) | HandlerResult> {
  const cfg = await ctx.config();
  try {
    // One attempt, as `check` and `why`: a reply comment should not wait out the run's retry pauses.
    return (await compileUser(cfg, { ...stageOpts(ctx), attempts: 1 })).filter;
  } catch (e) {
    if (e instanceof PrivacyError) return { text: MASKING_REPLY(e.message), uncounted: true };
    if (e instanceof CompileFailed) return { text: `I couldn't read your Profiles cards just now: ${e.problems[0]!.card}: ${e.problems[0]!.reason}` };
    if (e instanceof CompileUnavailable) {
      if (e.kind === 'quota') return { text: QUOTA_REPLY };
      return { text: `The model's reading of your cards didn't check out (${e.reason}). Try again in a minute.` };
    }
    throw e;
  }
}

async function columnPlan(ctx: CommandCtx, col: Column, filter: (job: Job) => string | null): Promise<RefilterPlan> {
  const cards = await ctx.api.listCards(col.listId);
  const comments = new Map<string, TComment[]>();
  const closes = new Map<string, TCloseAction[]>();
  for (const c of cards) {
    if (isRunSummaryTitle(c.name) || !jobOf(c)) continue;
    // Only an open card the filter rejects or an archived one it accepts can change: the rest need no read.
    const rejected = filter(jobOf(c)!) !== null;
    if (c.closed === rejected) continue;
    const own = await ctx.api.cardComments(c.id, { pageSize: 1000 });
    comments.set(c.id, own);
    if (c.closed && markedHidden(own, ctx.me.id)) closes.set(c.id, await ctx.api.cardCloseActions(c.id));
  }
  return planRefilter(cards, comments, closes, filter, { listId: col.listId, botId: ctx.me.id });
}

/** Merge per-column plans into one overall plan (for dry run display). */
function mergePlans(plans: RefilterPlan[]): RefilterPlan {
  return {
    hide: plans.flatMap((p) => p.hide),
    restore: plans.flatMap((p) => p.restore),
    unchanged: plans.reduce((s, p) => s + p.unchanged, 0),
  };
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Marker before archive, so an archived card never lacks its marker; a run cut short leaves the rest as they were. */
async function applyPlan(ctx: CommandCtx, p: RefilterPlan, deadline: number) {
  const r = { hidden: 0, restored: 0, failed: 0, left: 0 };
  const steps: [string, () => Promise<unknown>][] = [
    ...p.hide.map(({ card, reason }): [string, () => Promise<unknown>] => [card.id, async () => {
      // Re-read just before writing: skip if the card was moved or user-archived since the plan.
      const fresh = await ctx.api.card(card.id);
      if (fresh.closed || fresh.idList !== card.idList) return;
      await ctx.api.comment(card.id, hideMarker(reason));
      try {
        await ctx.api.archiveCard(card.id);
      } catch (e) {
        // The marker must not outlive a failed archive: a later archive by the user would read as the bot's.
        if (!isGuardError(e)) {
          // Re-read: if the card is now closed, the archive succeeded despite the error; count it as hidden.
          const after = await ctx.api.card(card.id).catch(() => null);
          if (after?.closed) { r.hidden++; return; }
          await ctx.api.comment(card.id, CANCEL_MARKER).catch((c) => ctx.log(`refilter ${card.id} cancel failed: ${message(c)}`));
        }
        throw e;
      }
      r.hidden++;
    }]),
    ...p.restore.map((card): [string, () => Promise<unknown>] => [card.id, async () => {
      await ctx.api.restoreCard(card.id);
      await ctx.api.comment(card.id, RESTORE_MARKER);
      r.restored++;
    }]),
  ];
  for (const [i, [id, step]] of steps.entries()) {
    if (Date.now() >= deadline || ctx.signal.aborted) { r.left = steps.length - i; break; }
    try {
      await step();
    } catch (e) {
      // ImmutableCardError on one card: skip it rather than stopping the whole command.
      if (isGuardError(e) && !(e instanceof ImmutableCardError)) {
        ctx.log(`refilter stopped by the guard at ${id}: hid ${r.hidden}, restored ${r.restored}, failed ${r.failed}`);
        throw e;
      }
      ctx.log(`refilter ${id} failed: ${message(e)}`);
      r.failed++;
    }
  }
  if (r.left) ctx.log(`refilter stopped at the time budget: ${r.left} cards left`);
  return r;
}

/** Returns WHERE reply when the trigger card is not on the Jobs board or the System Runs status card, else null. */
async function checkTriggerCard(ctx: CommandCtx): Promise<HandlerResult | null> {
  const card = await ctx.api.card(ctx.action.cardId);
  if (card.idBoard === ctx.boards.jobs) return null;
  if (card.idBoard === ctx.boards.system && card.list.name.trim() === RUNS_LIST && parseStatusCard(card)) return null;
  return { text: WHERE, uncounted: true };
}

/**
 * Without `ctx.confirmed` a dry run that proposes itself; confirmed, the plan is made again and carried
 * out for every open run column.
 */
export async function refilterColumn(ctx: CommandCtx, _args: unknown): Promise<HandlerResult> {
  // One overall deadline from handler entry, well inside the dispatcher's comment timeout.
  const overallDeadline = Date.now() + HANDLER_BUDGET_MS;

  const where = await checkTriggerCard(ctx);
  if (where) return where;

  const busy = await runActive(ctx);
  if (busy) return busy;

  const filter = await compileFilter(ctx);
  if (typeof filter !== 'function') return filter;

  const columns = await findColumns(ctx);
  if (columns.length === 0) return { text: NO_COLUMNS };

  // Plan columns sequentially so a slow column doesn't block others and the budget can cut the loop.
  const planDeadline = Math.min(Date.now() + PLAN_BUDGET_MS, overallDeadline);
  const plans: RefilterPlan[] = [];
  for (const col of columns) {
    if (Date.now() >= planDeadline || ctx.signal.aborted) break;
    plans.push(await columnPlan(ctx, col, filter));
  }
  const columnsSkipped = columns.length - plans.length;
  const merged = mergePlans(plans);

  // Apply budget starts after compile and planning; capped at the overall deadline.
  const deadline = Math.min(Date.now() + APPLY_BUDGET_MS, overallDeadline);

  const partialNote = columnsSkipped > 0
    ? `\n${columnsSkipped} ${columnsSkipped === 1 ? 'column' : 'columns'} not yet planned; run \`refilter\` again.`
    : '';

  if (!ctx.confirmed) {
    if (!merged.hide.length && !merged.restore.length) return { text: `${NOTHING}${partialNote}` };
    const coveredCount = plans.length;
    const allCovered = coveredCount === columns.length;
    const colLabel = allCovered
      ? (coveredCount === 1 ? columns[0]!.name : `${coveredCount} run columns`)
      : `${coveredCount} of ${columns.length} run columns`;
    return {
      text: `Re-filter ${colLabel} with your current Profiles board:\n${planText(merged)}${partialNote}`,
      proposal: proposal({ id: 'refilter_column', args: {} }, ctx.now),
    };
  }

  // The Profiles board or the columns may have changed since the proposal, so this plan, not the proposed one, runs.
  const alreadyMsg = plans.length === 1 ? 'The column already matches your Profiles board.' : 'The columns already match your Profiles board.';
  if (!merged.hide.length && !merged.restore.length) return { text: `${NOTHING} ${alreadyMsg}${partialNote}` };
  const r = { hidden: 0, restored: 0, failed: 0, left: 0 };
  for (const plan of plans) {
    const pr = await applyPlan(ctx, plan, deadline);
    r.hidden += pr.hidden;
    r.restored += pr.restored;
    r.failed += pr.failed;
    r.left += pr.left;
    if (pr.left > 0) break; // budget hit, stop applying further columns
  }
  const lines = [`Hid ${r.hidden} · restored ${r.restored} · unchanged ${merged.unchanged}.`];
  if (r.failed) lines.push(`${r.failed} failed; the service log has details.`);
  if (r.left) lines.push(`${r.left} left undone (time limit); run \`refilter\` again for them.`);
  if (columnsSkipped > 0) lines.push(`${columnsSkipped} ${columnsSkipped === 1 ? 'column' : 'columns'} not yet planned; run \`refilter\` again.`);
  return { text: lines.join('\n') };
}

