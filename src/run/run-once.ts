// One run for one user: config cards, private-board check, masking, compiling the cards, scan, scoring, the run
// column, archiving, all reported on a status card in System › Runs. Ties together the modules in src/run and src/trello.
import { parseYamlBlock } from '../config/schema.ts';
import type { UserConfig } from '../config/schema.ts';
import { loadExtractor } from '../pipeline/facts.ts';
import { llmConfig, providerProblems } from '../pipeline/llm.ts';
import type { CallOpts, Env } from '../pipeline/llm.ts';
import { CompileFailed, CompileUnavailable } from '../compile/compile.ts';
import { readingText } from '../compile/reading.ts';
import { buildMasker, buildScoreContext, PrivacyError } from '../privacy.ts';
import type { MaskedContext } from '../privacy.ts';
import type { BotApi, TCard, TrelloApi } from '../trello/api.ts';
import { runColumnName } from '../trello/cards.ts';
import { ConfigInvalid, readUserConfig } from '../trello/config.ts';
import type { ConfigProblem, UserBoards } from '../trello/config.ts';
import { loadJobIndex } from '../trello/job-index.ts';
import { checkBoardsPrivate } from '../trello/private.ts';
import { readOnlyClient } from '../trello/read-only.ts';
import { isGuardError, scopeUserBoards } from '../trello/scoped.ts';
import { archiveRunCards, writeRunColumn } from './column.ts';
import { refreshBoard, REFRESH_SHARE } from './refresh.ts';
import { checkOpen as defaultCheckOpen } from '../bot/open.ts';
import { makeCardCheck } from '../bot/net.ts';
import { createRunLog, secretsFromEnv } from './log.ts';
import { isoDateIn, processJobs } from './process.ts';
import type { ProcessDeps } from './process.ts';
import { ensureJobLists } from '../trello/job-lists.ts';
import { createJobCard } from '../trello/writer.ts';
import { moveMarker } from '../trello/refilter-marker.ts';
import { activeProfileNames, compileUser } from './profiles.ts';
import type { ScanOutput } from './scan.ts';
import { buildScanPlan, loadDefaults } from './sources-plan.ts';
import type { Defaults, ScanPlan } from './sources-plan.ts';
import { linkedinReportLine } from '../pipeline/sources/linkedin.ts';
import { emptyStats } from './stats.ts';
import type { RunState, RunStats, RunTrigger } from './stats.ts';
import type { RunLock } from './lock.ts';
import { createStatusCard, findRunsList, statusDesc } from './status.ts';
import type { StatusView } from './status.ts';

export type RunDeps = {
  /** The raw client; runOnce scopes it to `boards`. */
  trello: TrelloApi;
  boards: UserBoards;
  /** One run at a time; not taken by a dry run. */
  lock: RunLock;
  /** `log` is the run's redacting log. */
  scan: (plan: ScanPlan, o: { log: (s: string) => void; deadline: number }) => Promise<ScanOutput>;
  fetchJd: ProcessDeps['fetchJd'];
  env: Env;
  call?: CallOpts;
  defaults?: Defaults;
  extractor?: string;
  now: () => Date;
  sink: (line: string) => void;
  /** Tests only: the compile step's retries. */
  compile?: { attempts?: number; pauseMs?: number };
  /** Tests only: overrides the per-card open check for refresh. By default uses src/bot/open.ts checkOpen. */
  refreshCheck?: (card: TCard) => Promise<{ verdict: 'open' | 'closed' | 'unknown' }>;
  /** Tests only: called with the computed refresh deadline right before refreshBoard runs. */
  onRefreshDeadline?: (deadline: number) => void;
  /** Tests only: replaces the entire refreshBoard call; must resolve or reject. */
  refreshBoardFn?: typeof refreshBoard;
};

export type RunOpts = {
  trigger: RunTrigger;
  dryRun: boolean;
  /** Can only lower Settings' scoring_cap. */
  cap?: number;
  budgetMs?: number;
};

export type RunOutcome = {
  state: RunState;
  exitCode: 0 | 1 | 3;
  column: string;
  statusUrl: string | null;
  stats: RunStats;
  problems: string[];
  /** The status card's description text (for a dry run, what would have been done, then that text). */
  report: string;
};

const DEFAULT_TZ = 'Europe/Berlin';
const SCORING_MARGIN_MS = 5 * 60_000;
export const ARCHIVE_MARGIN_MS = 60_000;
/** Buffer between the refresh deadline and archiving's start, ensuring a worst-case check
 *  (CHECK_WORST_MS = 35 s) can't eat into archiving's 60 s budget. */
export const REFRESH_RESERVE_MS = 95_000;
const COMMENT_MAX = 2000;
const SOURCE_ERROR_MAX = 300;
const SKIP_REASON = 'another run in progress';
const EXIT: Record<RunState, 0 | 1 | 3> = { ok: 0, failed: 1, skipped: 3 };

/** A planned stop: the run fails with this reason and these problems on the status card. */
class RunStop extends Error {
  readonly reason: string;
  readonly problems: string[];
  constructor(reason: string, problems: string[] = []) {
    super(reason);
    this.reason = reason;
    this.problems = problems;
  }
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const firstLine = (s: string): string => s.split('\n').find((l) => l.trim())?.trim() ?? '';
const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

/** The Settings card's timezone when its YAML parses and names a zone Intl knows; else Europe/Berlin. The full
 *  config is read later, but the status card needs its column name before that. */
function timezoneOf(systemCards: TCard[]): string {
  const card = systemCards.find((c) => c.name.trim().toLowerCase() === 'settings');
  if (!card) return DEFAULT_TZ;
  try {
    const tz = (parseYamlBlock(card.desc) as { timezone?: unknown } | null)?.timezone;
    if (typeof tz !== 'string') return DEFAULT_TZ;
    runColumnName(new Date(0), tz);
    return tz;
  } catch {
    return DEFAULT_TZ;
  }
}

function problemText(p: ConfigProblem): string {
  return `${p.where}: ${p.message}${p.card ? ` (${p.card.url})` : ''}`;
}

/** One comment per card that broke the config; a failed comment is logged, the run still fails on the config. */
async function commentOnBadCards(
  api: BotApi, problems: ConfigProblem[], column: string, redact: (s: string) => string, log: (s: string) => void,
): Promise<void> {
  const byCard = new Map<string, string[]>();
  for (const p of problems) {
    if (!p.card) continue;
    byCard.set(p.card.id, [...(byCard.get(p.card.id) ?? []), p.message]);
  }
  for (const [id, msgs] of byCard) {
    const text = `career-cards: this card stopped the run of ${column}:\n${msgs.map((m) => `- ${m}`).join('\n')}`;
    try {
      await api.comment(id, clip(redact(text), COMMENT_MAX));
    } catch (e) {
      if (isGuardError(e)) throw e;
      log(`comment on config card ${id} failed: ${firstLine(message(e))}`);
    }
  }
}

/** Scan counts into stats. career-ops' failure message carries up to 2,000 chars of its output: the full text goes to
 *  the log (redacted, and clipped per line on the card), only its first line to the source errors and warnings. */
function recordScan(
  out: ScanOutput, known: Set<string>, stats: RunStats, log: (s: string) => void, redact: (s: string) => string,
): void {
  stats.scanned = out.jobs.length;
  for (const j of out.jobs) {
    const s = (stats.bySource[j.source ?? 'unknown'] ??= { returned: 0, new: 0 });
    s.returned++;
    if (!known.has(j.key)) s.new++;
  }
  stats.sourceErrors = out.errors.map((e) => {
    // Redacted before it is clipped, so a cut through a secret can't leave a prefix behind.
    const error = redact(e.error);
    const short = clip(firstLine(error), SOURCE_ERROR_MAX);
    if (short !== error.trim()) log(`${e.company}: ${clip(error, 1000)}`);
    return { ...e, error: short };
  });
  for (const e of stats.sourceErrors) {
    if (e.company === 'career-ops') stats.warnings.push(`career-ops scan failed: ${e.error}`);
  }
}

/** One run end to end. Never throws: every failure ends in the returned outcome and, past the lock, in a ❌ status card.
 *  The status card is created once, at the end; the bot never edits a card. */
export async function runOnce(deps: RunDeps, opts: RunOpts): Promise<RunOutcome> {
  const start = deps.now();
  // scoreAll and archiveRunCards compare their deadlines with Date.now(), so the budget runs on the real clock.
  const t0 = Date.now();
  const runLog = createRunLog({ sink: deps.sink, secrets: secretsFromEnv(deps.env) });
  const log = (s: string): void => runLog.log(s);
  const stats = emptyStats();
  const problems: string[] = [];
  const scoped = scopeUserBoards(deps.trello, deps.boards);
  const api = opts.dryRun ? readOnlyClient(scoped) : scoped;
  let column = runColumnName(start, DEFAULT_TZ);
  let tz = DEFAULT_TZ;
  let statusCard: TCard | null = null;
  let dryLines: string[] = [];

  const view = (state: RunState, extra: Partial<StatusView> = {}): StatusView => ({
    state, column, trigger: opts.trigger, start, stats, problems, log: runLog.lines(), redact: runLog.redact,
    durationMs: Date.now() - t0, ...extra,
  });

  const outcome = (v: StatusView, exitCode: 0 | 1 | 3 = EXIT[v.state]): RunOutcome => ({
    state: v.state, exitCode, column, statusUrl: statusCard?.shortUrl ?? null, stats, problems: problems.map(runLog.redact),
    report: [...dryLines, statusDesc(v)].join('\n\n'),
  });

  async function finish(state: RunState, extra: Partial<StatusView> = {}): Promise<RunOutcome> {
    const liLine = linkedinReportLine();
    if (liLine) log(liLine);
    log(`run ${column}: ${state}${extra.reason ? ` (${extra.reason})` : ''}`);
    if (opts.dryRun) return outcome(view(state, extra));
    try {
      const runs = await findRunsList(api, deps.boards.system, { create: true, singleBoard: deps.boards.profiles === deps.boards.system });
      statusCard = await createStatusCard(api, runs!.id, view(state, extra));
    } catch (e) {
      log(`status card could not be written: ${firstLine(message(e))}`);
      return outcome(view(state, extra), 1);
    }
    return outcome(view(state, extra));
  }

  function failure(e: unknown): Promise<RunOutcome> {
    if (e instanceof RunStop) {
      problems.push(...e.problems);
      return finish('failed', { reason: e.reason });
    }
    const line = firstLine(message(e)) || 'unknown error';
    return finish('failed', { reason: line, error: line });
  }

  log(`run ${column} (${opts.trigger}${opts.dryRun ? ', dry run' : ''})`);

  // A dry run writes nothing, so it needs no lock. A held lock writes no card either: a skipped run is only noise.
  let locked = false;
  if (!opts.dryRun) {
    try {
      locked = await deps.lock.acquire();
    } catch (e) {
      log(`run lock failed: ${firstLine(message(e))}`);
      return failure(new RunStop('run lock failed'));
    }
    if (!locked) {
      log(`run ${column}: skipped (${SKIP_REASON})`);
      return outcome(view('skipped', { reason: SKIP_REASON }));
    }
  }

  try {
    return await body();
  } catch (e) {
    if (!(e instanceof RunStop)) log(`run failed: ${clip(runLog.redact(message(e)), 1000)}`);
    return await failure(e);
  } finally {
    if (locked) await deps.lock.release().catch((e: unknown) => log(`run lock release failed: ${firstLine(message(e))}`));
  }

  async function body(): Promise<RunOutcome> {
    const systemCards = await api.cards(deps.boards.system, { filter: 'open' });
    tz = timezoneOf(systemCards);
    column = runColumnName(start, tz);

    let cfg: UserConfig;
    try {
      cfg = await readUserConfig(api, deps.boards);
    } catch (e) {
      if (!(e instanceof ConfigInvalid)) throw e;
      problems.push(...e.problems.map(problemText));
      if (!opts.dryRun) await commentOnBadCards(api, e.problems, column, runLog.redact, log);
      throw new RunStop('config error');
    }
    const { settings } = cfg;
    if (cfg.notices.length) stats.warnings.push(...cfg.notices);
    // opts.budgetMs (from RUN_BUDGET_MIN env) wins; otherwise Settings' run_minutes drives the budget.
    const budgetMs = opts.budgetMs ?? settings.run_minutes * 60_000;

    const me = await api.me();
    // Deduplicate: in single-board mode, profiles === system; checking the same board twice is harmless but wasteful.
    const boardIds = [...new Set([deps.boards.jobs, deps.boards.profiles, deps.boards.system])];
    const privacy = await checkBoardsPrivate(
      api, boardIds,
      { allowedMembers: settings.allowed_members, botUsername: me.username },
    );
    if (privacy.length) {
      throw new RunStop('boards not private', privacy.map((p) => `${p.boardName}: ${p.reason} (${p.detail})`));
    }

    // Providers and masking are checked before any model call.
    const llmSettings = { providers: settings.providers, ...(settings.models ? { models: settings.models } : {}) };
    stats.warnings.push(...providerProblems(deps.env, llmSettings));
    const llm = llmConfig(deps.env, llmSettings);
    if (!llm.apiKey) throw new RunStop('no scoring provider');
    // One deadline for the compile, scan, description fetches, facts and scoring: what is not reached waits for the next run.
    const deadline = t0 + budgetMs - SCORING_MARGIN_MS;
    let rules: Awaited<ReturnType<typeof compileUser>>;
    let ctx: MaskedContext;
    try {
      // The CV is masked first, so a masking failure stops the run before any model call, the compile's too.
      buildMasker(cfg.personalDetails).mask(cfg.sharedCv);
      rules = await compileUser(cfg, { llm, log, deadline, ...(deps.call ? { call: deps.call } : {}), ...deps.compile });
      ctx = buildScoreContext({ user: cfg, profile: { rubric: rules.rubric, cv: cfg.sharedCv }, llm, translateTitle: true });
    } catch (e) {
      if (e instanceof PrivacyError) throw new RunStop('masking failed', [`masking: ${e.message}`]);
      if (e instanceof CompileFailed) {
        if (e.model !== undefined) stats.models[e.model] = (stats.models[e.model] ?? 0) + 1;
        if (e.tokens !== undefined) stats.tokens += e.tokens;
        throw new RunStop('cards not usable', e.problems.map((p) => `${p.card}: ${p.reason}`));
      }
      if (e instanceof CompileUnavailable) {
        if (e.model !== undefined) stats.models[e.model] = (stats.models[e.model] ?? 0) + 1;
        if (e.tokens !== undefined) stats.tokens += e.tokens;
        throw new RunStop('could not read your cards', [e.message]);
      }
      throw e;
    }
    stats.reading = rules.reading;
    stats.models[rules.model] = (stats.models[rules.model] ?? 0) + 1;
    stats.tokens += rules.tokens;
    for (const p of rules.compiled.problems) stats.warnings.push(`${p.card}: ${p.reason}`);
    for (const line of readingText(rules.reading).split('\n')) if (line) log(`reading: ${line}`);

    const index = await loadJobIndex(api, deps.boards.jobs);
    const plan = buildScanPlan({
      defaults: deps.defaults ?? loadDefaults(), sources: cfg.sources, settings, compiled: rules.compiled, activeProfiles: activeProfileNames(cfg),
    });
    stats.warnings.push(...plan.warnings);
    const scanned = await deps.scan(plan, { log, deadline });
    recordScan(scanned, index.keys, stats, log, runLog.redact);
    const cap = Math.min(settings.scoring_cap, opts.cap ?? Infinity);
    const { scored: jobs, belowMin } = await processJobs(
      scanned.jobs, index.keys, rules.filter,
      {
        fetchJd: deps.fetchJd, ctx, extractor: deps.extractor ?? loadExtractor(), log,
        ...(deps.call ? { call: deps.call } : {}), preferences: rules.preferences,
        tracedFilter: rules.tracedFilter,
      },
      { cap, deadline, today: isoDateIn(start, tz), dryRun: opts.dryRun, minScore: settings.min_score, maxLinkedinJd: settings.linkedin_descriptions },
      stats,
    );

    if (opts.dryRun) {
      const passed = stats.fresh - stats.rejectedPre;
      dryLines = [
        'Dry run: nothing written, no description fetched, nothing scored (the cards were compiled).',
        `Would describe and score: up to ${Math.min(passed, cap)} of the ${passed} jobs that passed the filters (cap ${cap})`,
        `Would archive: ${index.toArchive.length} cards`,
      ];
      return await finish('ok');
    }

    // Ensure the Irrelevant list exists before creating the run column; needed so the below-min
    // onBeforeSummary callback can write cards to it and update stats before the summary card is created.
    let irrelevantListId: string | undefined;
    if (belowMin.length > 0) {
      try {
        irrelevantListId = (await ensureJobLists(api, deps.boards.jobs))['Irrelevant'];
      } catch (e) {
        if (isGuardError(e)) throw e;
        const warn = `ensureJobLists failed; ${belowMin.length} below-min cards not written: ${firstLine(message(e))}`;
        log(warn);
        stats.warnings.push(warn);
        stats.belowMin.failed = belowMin.length;
        stats.scoreBelowMin = 0;
      }
    }

    if (jobs.length || belowMin.length) {
      try {
        const r = await writeRunColumn(api, {
          board: deps.boards.jobs, name: column, jobs, stats, log,
          redact: runLog.redact,
          ...(settings.labels ? { labels: settings.labels } : {}),
          createIfEmpty: irrelevantListId !== undefined && belowMin.length > 0 && jobs.length === 0,
          onBeforeSummary: irrelevantListId ? async (columnListId) => {
            // Write below-min jobs to Irrelevant; the summary card is created after this returns,
            // so stats.scoreBelowMin and stats.belowMin reflect the actual write outcomes.
            stats.scoreBelowMin = 0;
            const unmarkedCards: string[] = [];
            for (const job of belowMin) {
              try {
                const card = await createJobCard(api, { listId: irrelevantListId!, job, labelIds: [], log });
                // Retry the marker comment once; on double failure leave the card visible in Irrelevant
                // so the user can see it and the job key stays known for dedup.
                let commentFailed = false;
                for (let attempt = 0; attempt < 2; attempt++) {
                  try {
                    await api.comment(card.id, moveMarker(`SCORE_BELOW_MIN: "${job.score}/10"`, columnListId));
                    commentFailed = false;
                    break;
                  } catch (ce) {
                    if (isGuardError(ce)) throw ce;
                    commentFailed = true;
                  }
                }
                if (commentFailed) {
                  log(`below-min card for ${job.key}: marker comment failed — card left in Irrelevant at ${card.shortUrl}`);
                  unmarkedCards.push(`${card.name} (${card.shortUrl})`);
                  stats.belowMin.failed++;
                } else {
                  stats.scoreBelowMin++;
                  stats.belowMin.created++;
                }
              } catch (e) {
                if (isGuardError(e)) throw e;
                log(`below-min card for ${job.key} failed: ${firstLine(message(e))}`);
                stats.belowMin.failed++;
              }
            }
            if (unmarkedCards.length > 0) {
              stats.warnings.push(`${unmarkedCards.length} below-min card(s) written without refilter marker: ${unmarkedCards.join(', ')}`);
            }
            const creationFailed = stats.belowMin.failed - unmarkedCards.length;
            if (creationFailed > 0) {
              stats.warnings.push(`${creationFailed} below-min card(s) could not be written (see log)`);
            }
          } : undefined,
        });
        stats.cards = { created: r.created, failed: r.failed };
        if (!r.summary) stats.warnings.push(`the summary card of ${column} could not be written`);
        if (r.created === 0 && jobs.length > 0) stats.warnings.push(`none of the ${jobs.length} job cards could be written`);
      } catch (e) {
        if (isGuardError(e)) throw e;
        stats.cards = { created: 0, failed: jobs.length };
        if (belowMin.length > 0 && irrelevantListId) {
          stats.belowMin.failed = belowMin.length;
          stats.scoreBelowMin = 0;
          stats.warnings.push(`${belowMin.length} below-min card(s) not written: run column ${column} could not be created`);
        }
        stats.warnings.push(`the run column ${column} could not be created: ${firstLine(message(e))}`);
        log(`run column ${column} failed: ${firstLine(message(e))}`);
      }
    }
    {
      const refreshDeadline = Math.min(
        Date.now() + budgetMs * REFRESH_SHARE,
        t0 + budgetMs - ARCHIVE_MARGIN_MS - REFRESH_RESERVE_MS,
      );
      deps.onRefreshDeadline?.(refreshDeadline);
      const checkFn: (card: TCard) => Promise<{ verdict: 'open' | 'closed' | 'unknown' }> =
        deps.refreshCheck ??
        makeCardCheck((url) => defaultCheckOpen(url, { env: deps.env }), { deadline: () => refreshDeadline });
      try {
        const refreshFn = deps.refreshBoardFn ?? refreshBoard;
        const refreshResult = await refreshFn(api, deps.boards.jobs, {
          deadline: refreshDeadline,
          timeZone: tz,
          now: deps.now,
          checkOpen: checkFn,
          log,
        });
        stats.refresh = {
          moved: refreshResult.moved.length,
          unknown: refreshResult.unknown,
          checked: refreshResult.checked,
          left: refreshResult.left,
        };
        if (refreshResult.moved.length > 0) log(`refresh: moved ${refreshResult.moved.length} cards to Closed`);
      } catch (e) {
        if (isGuardError(e)) throw e;
        stats.warnings.push(`refresh failed: ${firstLine(message(e))}`);
        log(`refresh failed: ${firstLine(message(e))}`);
      }
    }

    stats.archived = await archiveRunCards(api, index.toArchive, { deadline: t0 + budgetMs - ARCHIVE_MARGIN_MS, log });

    return await finish('ok');
  }
}
