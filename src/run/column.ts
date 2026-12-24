import type { BotApi, TCard, TList } from '../trello/api.ts';
import type { Settings } from '../config/schema.ts';
import { createJobCard, createLabelResolver, archiveCards } from '../trello/writer.ts';
import type { ScoredJob } from '../trello/writer.ts';
import { jobLabels, isRunColumnName, RUN_SUMMARY_PREFIX, DESC_LIMIT } from '../trello/cards.ts';
import { isGuardError } from '../trello/scoped.ts';
import { dropLines, deferredByLine } from './status.ts';
import { readingText } from '../compile/reading.ts';
import type { RunStats } from './stats.ts';

const ARCHIVE_CHUNK = 50;

const filtered = (s: RunStats): number => s.rejectedPre + s.rejectedPost;
const deferred = (s: RunStats): number => s.deferred + s.left + s.jd.deferred;

/** `ℹ️ Run · 23 new · 2 below min · 412 filtered · 3 deferred`; "new" is above-min scored jobs; "below min" only shown when > 0. */
export function summaryTitle(s: RunStats): string {
  const parts: string[] = [`${s.scored} new`];
  if (s.scoreBelowMin > 0) parts.push(`${s.scoreBelowMin} below min`);
  parts.push(`${filtered(s)} filtered`, `${deferred(s)} deferred`);
  return `${RUN_SUMMARY_PREFIX} · ${parts.join(' · ')}`;
}

/** Headline counts. Carries no key line, so memory and archiving skip this card. The status card can't be linked: it is
 *  written after the column, once the run's counts are final. Pass `redact` (e.g. `runLog.redact`) to scrub secrets
 *  from drop examples and reading text before the description is written to Trello. */
export function summaryDesc(s: RunStats, redact: (t: string) => string = (t) => t): string {
  const byParts = deferredByLine(s.deferredBy);
  const lines = [
    `**Scanned:** ${s.scanned}`,
    `**New:** ${s.scored}`,
    ...(s.scoreBelowMin > 0 ? [`**Below min score:** ${s.scoreBelowMin} (cards written to Irrelevant)`] : []),
    `**Filtered:** ${filtered(s)}`,
    `**Deferred:** ${deferred(s)} (picked up by the next run)`,
    ...(byParts ? [byParts] : []),
  ];
  const drops = dropLines(s);
  if (drops.length) lines.push('', '**Dropped jobs**', ...drops);
  const FOOTER = '\n\nFull status: this run\'s card in System › Runs';
  const BASE = lines.join('\n');
  if (!s.reading) return redact(BASE + FOOTER);
  const READING_HEAD = '\n\n**How this run read your search**\n';
  const rt = readingText(s.reading);
  const full = BASE + READING_HEAD + rt + FOOTER;
  if (full.length <= DESC_LIMIT) return redact(full);
  // Clip the reading text so the whole description stays ≤ DESC_LIMIT.
  const budget = DESC_LIMIT - BASE.length - READING_HEAD.length - FOOTER.length;
  const clipped = budget > 0 ? readingText(s.reading, { max: budget }) : '';
  return redact(clipped ? BASE + READING_HEAD + clipped + FOOTER : BASE + FOOTER);
}

/** Just left of the leftmost open run column, so the newest run reads first; `'bottom'` when there is none. */
export function runColumnPos(lists: TList[]): number | 'bottom' {
  const open = lists.filter((l) => !l.closed).sort((a, b) => a.pos - b.pos);
  const i = open.findIndex((l) => isRunColumnName(l.name));
  if (i < 0) return 'bottom';
  const run = open[i]!;
  const before = open[i - 1];
  return before ? (before.pos + run.pos) / 2 : run.pos / 2;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Creates the run column: job cards first (best first), then an optional pre-summary callback, then the summary card.
 *  The summary is written last at pos:'top' so it appears first in the column; this lets the summary card reflect
 *  counts that the callback updates (e.g. below-min Irrelevant writes). No jobs and no createIfEmpty → no column.
 *  A failed job card is logged and counted; scope-guard errors are rethrown. */
export async function writeRunColumn(
  api: BotApi,
  o: {
    board: string;
    name: string;
    jobs: ScoredJob[];
    stats: RunStats;
    labels?: Settings['labels'];
    /** Applied to the summary card description; pass `runLog.redact` to enforce the secret-free guarantee. */
    redact?: (s: string) => string;
    log: (s: string) => void;
    /** Create the column even when jobs is empty (e.g. when below-min cards need a column id as origin). */
    createIfEmpty?: boolean;
    /** Called after job cards are written, before the summary card. Use to write cards to other lists
     *  whose counts should appear in the summary. Must handle its own non-guard errors internally. */
    onBeforeSummary?: (listId: string) => Promise<void>;
  },
): Promise<{ listId: string | null; created: number; failed: number; summary: boolean }> {
  if (o.jobs.length === 0 && !o.createIfEmpty) return { listId: null, created: 0, failed: 0, summary: false };

  const list = await api.createList(o.board, o.name, runColumnPos(await api.lists(o.board, 'open')));

  const colour = new Map((o.labels ?? []).map((l) => [l.name, l.color]));
  const resolve = createLabelResolver(api, o.board, o.log);
  let created = 0;
  let failed = 0;
  for (const job of o.jobs) {
    try {
      const labelIds = await resolve(
        jobLabels(job).map((l) => ({ name: l.name, color: colour.get(l.name) ?? l.color })),
      );
      await createJobCard(api, { listId: list.id, job, labelIds, log: o.log });
      created++;
    } catch (e) {
      if (isGuardError(e)) throw e;
      o.log(`card for ${job.key} failed: ${message(e)}`);
      failed++;
    }
  }

  if (o.onBeforeSummary) await o.onBeforeSummary(list.id);

  // Summary is written last at pos:'top' so it appears first in the list (above job cards).
  let summary = false;
  try {
    await api.createCard({
      idList: list.id,
      name: summaryTitle(o.stats),
      desc: summaryDesc(o.stats, o.redact ?? ((t) => t)),
      pos: 'top',
    });
    summary = true;
  } catch (e) {
    if (isGuardError(e)) throw e;
    o.log(`summary card for ${o.name} failed: ${message(e)}`);
  }

  return { listId: list.id, created, failed, summary };
}

/** Archives cards in chunks, starting no chunk at or after the deadline; the rest are archived by the next run. */
export async function archiveRunCards(
  api: BotApi,
  cards: TCard[],
  o: { deadline: number; log: (s: string) => void },
): Promise<{ archived: number; failed: number; left: number }> {
  let archived = 0;
  let failed = 0;
  let done = 0;
  while (done < cards.length && Date.now() < o.deadline) {
    const r = await archiveCards(api, cards.slice(done, done + ARCHIVE_CHUNK), o.log);
    archived += r.archived;
    failed += r.failed;
    done = Math.min(done + ARCHIVE_CHUNK, cards.length);
  }
  const left = cards.length - done;
  if (left) o.log(`archiving stopped at the time budget: ${left} cards left for the next run`);
  return { archived, failed, left };
}
