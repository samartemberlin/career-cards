// One run's jobs, from scan rows to scored jobs: dedup against the board, free filters, descriptions, filters again,
// the per-run cap, scoring, then facts for the scored jobs. Ported from samjobs' processPerson, without its files: the
// board is the state, and a job not scored here (cap, quota, time, missing description) gets no card, so the next run
// sees it again.
import { extractAll } from '../pipeline/facts.ts';
import type { Facts } from '../pipeline/facts.ts';
import type { FetchJdResult } from '../pipeline/jd.ts';
import type { Job } from '../pipeline/keys.ts';
import type { CallOpts } from '../pipeline/llm.ts';
import { scoreAll } from '../pipeline/score.ts';
import { applyPenalties } from '../pipeline/prefs.ts';
import type { Penalties, Preferences } from '../pipeline/prefs.ts';
import type { MaskedContext } from '../privacy.ts';
import type { ScoredJob } from '../trello/writer.ts';
import type { JobTrace } from '../trello/cards.ts';
import type { FilterTrace } from '../compile/filter.ts';
import { evidenceOf, ruleId } from './stats.ts';
import type { RunStats } from './stats.ts';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Returns `EXPIRED: "deadline <date>"` when the job's deadline is an ISO date before `today`; else null. */
export function expiredReason(job: Pick<Job, 'deadline'>, today: string): string | null {
  if (job.deadline && ISO_DATE.test(job.deadline) && job.deadline < today) {
    return `EXPIRED: "deadline ${job.deadline}"`;
  }
  return null;
}

/** Applies `filter(job)` first; if null and the job has an ISO deadline before `today`, returns EXPIRED. */
export function describedRejection(job: Job, filter: (job: Job) => string | null, today: string): string | null {
  const reason = filter(job);
  if (reason !== null) return reason;
  return expiredReason(job, today);
}

export function isoDateIn(d: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export type ProcessDeps = {
  fetchJd: (job: { key: string; url: string }, o?: { deadline?: number; linkedinCap?: number }) => Promise<FetchJdResult | null>;
  /** null when masking failed: then nothing is described or scored. */
  ctx: MaskedContext | null;
  extractor: string;
  call?: CallOpts;
  /** When given, penalties are computed for each scored job with facts and logged, never applied (shadow mode). */
  preferences?: Preferences;
  /** When given, used for the post-description filter and builds a filter trace for new cards. */
  tracedFilter?: (job: Job) => FilterTrace;
  log: (s: string) => void;
};

export type ProcessedJob = ScoredJob & { shadow?: Penalties };

export type ProcessResult = {
  scored: ProcessedJob[];
  /** Jobs that scored below min_score; each should become a card in Irrelevant. */
  belowMin: ProcessedJob[];
};

export type ProcessOpts = {
  cap: number;
  /** Epoch ms after which no description fetch, facts or scoring call starts. */
  deadline: number;
  /** `YYYY-MM-DD` in the user's time zone; a deadline before it is expired. */
  today: string;
  dryRun: boolean;
  fetchConcurrency?: number;
  maxFetch?: number;
  maxLinkedinJd?: number;
  /** Jobs scoring below this threshold are rejected; default 0 (no minimum). */
  minScore?: number;
};

const isLinkedin = (j: Job): boolean => j.key.startsWith('linkedin:');

const MAX_EXAMPLES = 200;
const MORE_EXAMPLES = '…';

async function pool<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => { while (next < items.length) await fn(items[next++]!); };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
}

/** Newest `posted` first; jobs without an ISO date go after, in scan order (Array.sort is stable). */
function newestFirst(jobs: Job[]): Job[] {
  const iso = (j: Job) => (j.posted && ISO_DATE.test(j.posted) ? j.posted : '');
  return [...jobs].sort((a, b) => iso(b).localeCompare(iso(a)));
}

export async function processJobs(
  jobs: Job[],
  known: Set<string>,
  filter: (job: Job) => string | null,
  deps: ProcessDeps,
  opts: ProcessOpts,
  stats: RunStats,
): Promise<ProcessResult> {
  const { cap, deadline, today, dryRun, fetchConcurrency = 6, maxFetch = cap * 2, maxLinkedinJd = 40, minScore = 0 } = opts;
  const { ctx, log } = deps;
  // Every rejection is logged with its evidence: a wrong one is otherwise invisible, since rejected jobs are never scored.
  const reject = (job: Job, why: string) => {
    const id = ruleId(why);
    stats.rules[id] = (stats.rules[id] ?? 0) + 1;
    // Evidence is job text: a null-prototype map keeps a title such as "__proto__" an ordinary key.
    const examples = (stats.ruleExamples[id] ??= Object.create(null) as Record<string, number>);
    const ev = evidenceOf(why);
    const key = ev in examples || Object.keys(examples).length < MAX_EXAMPLES ? ev : MORE_EXAMPLES;
    examples[key] = (examples[key] ?? 0) + 1;
    log(`rejected ${job.key} (${job.company} — ${job.title}): ${why}`);
  };

  const fresh = jobs.filter((j) => !known.has(j.key));
  stats.known += jobs.length - fresh.length;
  stats.fresh += fresh.length;

  const survivors: Job[] = [];
  for (const j of fresh) {
    const why = filter({ key: j.key, url: j.url, company: j.company, title: j.title, location: j.location });
    if (why) { reject(j, why); stats.rejectedPre++; } else survivors.push(j);
  }
  if (dryRun) return { scored: [], belowMin: [] };
  if (!ctx) {
    stats.leftUnmasked += survivors.length;
    stats.aborted ??= 'no masked scoring context: nothing scored';
    log(`${stats.aborted} (${survivors.length} jobs left for the next run)`);
    return { scored: [], belowMin: [] };
  }

  // Split LinkedIn and fetch caps for deferredBy tracking.
  // LinkedIn jobs come first so fetch and scoring caps cut non-LinkedIn before LinkedIn.
  let linkedinLeft = maxLinkedinJd;
  const ordered = newestFirst(survivors);
  const linkedinJobs: Job[] = [];
  const nonLinkedinJobs: Job[] = [];
  let linkedinCapCount = 0;
  for (const j of ordered) {
    if (isLinkedin(j)) { if (linkedinLeft > 0) { linkedinLeft--; linkedinJobs.push(j); } else linkedinCapCount++; }
    else nonLinkedinJobs.push(j);
  }
  const afterLinkedin = [...linkedinJobs, ...nonLinkedinJobs];
  const toFetch = afterLinkedin.slice(0, maxFetch);
  const fetchCapCount = afterLinkedin.length - toFetch.length;
  stats.jd.deferred += linkedinCapCount + fetchCapCount;
  stats.deferredBy.linkedin_cap += linkedinCapCount;
  stats.deferredBy.fetch_cap += fetchCapCount;

  const jdOf = new Map<string, FetchJdResult>();
  const fetchOne = async (j: Job) => {
    if (Date.now() >= deadline) { stats.jd.deferred++; stats.deferredBy.time++; return; }
    let r: FetchJdResult | null = null;
    try { r = await deps.fetchJd({ key: j.key, url: j.url }, { deadline, linkedinCap: maxLinkedinJd }); } catch (e) { log(`JD fetch failed ${j.key}: ${(e as Error).message}`); }
    if (r) { jdOf.set(j.key, r); stats.jd.fetched++; } else stats.jd.missing++;
  };
  // LinkedIn throttles bursts and a blocked request waits for minutes: everything else first, then LinkedIn one at a time.
  await pool(toFetch.filter((j) => !isLinkedin(j)), fetchConcurrency, fetchOne);
  await pool(toFetch.filter(isLinkedin), 1, fetchOne);

  const traceOf = new Map<string, { profile: string; passed: string[] }>();
  const postFilter: (job: Job) => FilterTrace = deps.tracedFilter
    ?? ((job: Job): FilterTrace => ({ reason: filter(job), profile: null, passed: [] }));
  const ready: Job[] = [];
  for (const j of toFetch) {
    const r = jdOf.get(j.key);
    if (!r) continue;
    const { employment_type, deadline: due, posted } = r.meta;
    const full: Job = {
      ...j, jd: r.jd,
      ...(employment_type ? { employment_type } : {}), ...(due ? { deadline: due } : {}), ...(posted ? { posted } : {}),
    };
    const t = postFilter(full);
    let why: string | null;
    if (t.reason !== null) {
      why = t.reason;
    } else {
      why = expiredReason(full, today);
      if (!why && t.profile) traceOf.set(full.key, { profile: t.profile, passed: t.passed });
    }
    if (why) { reject(full, why); stats.rejectedPost++; } else ready.push(full);
  }

  const batch = ready.slice(0, cap);
  const scoringCapCount = ready.length - batch.length;
  stats.deferred += scoringCapCount;
  stats.deferredBy.scoring_cap += scoringCapCount;

  const res = await scoreAll(ctx, batch, { deadline, call: deps.call, log });
  stats.scoreErrors += res.errors.length;
  stats.tokens += res.tokens;
  for (const [m, n] of Object.entries(res.models)) stats.models[m] = (stats.models[m] ?? 0) + n;
  if (res.aborted) { stats.aborted ??= res.aborted; stats.left += res.left; stats.deferredBy.time += res.left; }

  const order = new Map(batch.map((j, i) => [j.key, i]));
  const byKey = new Map(batch.map((j) => [j.key, j]));

  const belowMinResults: typeof res.results = [];
  const passedMin = res.results.filter((r) => {
    if (r.score < minScore) {
      belowMinResults.push(r);
      return false;
    }
    return true;
  });

  // Track below-min jobs in rules (for drop lines) and in scoreBelowMin, but NOT in rejectedPost.
  for (const r of belowMinResults) {
    const id = 'SCORE_BELOW_MIN';
    stats.rules[id] = (stats.rules[id] ?? 0) + 1;
    const examples = (stats.ruleExamples[id] ??= Object.create(null) as Record<string, number>);
    const ev = `${r.score}/10`;
    const exKey = ev in examples || Object.keys(examples).length < MAX_EXAMPLES ? ev : MORE_EXAMPLES;
    examples[exKey] = (examples[exKey] ?? 0) + 1;
    stats.scoreBelowMin++;
    const j = byKey.get(r.key)!;
    log(`below min ${j.key} (${j.company} — ${j.title}): ${r.score}/10`);
  }

  stats.scored += passedMin.length;
  const scoredJobs = passedMin.map((r) => byKey.get(r.key)!);

  // Facts come after scoring and only for scored jobs: they feed labels, card fields and the shadow penalties,
  // while the score is what the user waits for, so facts get whatever budget scoring left.
  let facts = new Map<string, Facts>();
  try {
    const r = await extractAll({ llm: ctx.llm, jobs: scoredJobs, extractor: deps.extractor, deadline, fetchImpl: deps.call?.fetchImpl, log });
    facts = r.facts;
    stats.facts.done += r.facts.size;
    stats.facts.errors += r.errors.length;
    stats.facts.aborted ??= r.aborted;
    stats.facts.tokens += r.tokens;
    for (const [m, n] of Object.entries(r.models)) stats.facts.models[m] = (stats.facts.models[m] ?? 0) + n;
  } catch (e) {
    log(`facts failed: ${(e as Error).message}`);
  }

  const buildTrace = (j: Job, r: { score: number }): JobTrace | undefined => {
    const base = traceOf.get(j.key);
    return base ? { profile: base.profile, foundBy: j.source ?? '—', passed: base.passed, score: r.score, min: minScore } : undefined;
  };

  const belowMin: ProcessedJob[] = belowMinResults.map((r): ProcessedJob => {
    const j = byKey.get(r.key)!;
    const trace = buildTrace(j, r);
    return {
      ...j, score: r.score, reason: r.reason, flags: r.flags,
      ...(r.title_en ? { title_en: r.title_en } : {}),
      ...(trace ? { trace } : {}),
    };
  });

  const scored = passedMin
    .map((r): ProcessedJob => {
      const j = byKey.get(r.key)!;
      const f = facts.get(r.key);
      const due = f?.deadline;
      // A past facts deadline would put an expired date on the card; the posting passed the EXPIRED check on its own data.
      const fill = !j.deadline && due && due >= today ? { deadline: due } : {};
      const trace = buildTrace(j, r);
      const out: ProcessedJob = {
        ...j, ...fill, score: r.score, reason: r.reason, flags: r.flags,
        ...(r.title_en ? { title_en: r.title_en } : {}), ...(f ? { facts: f } : {}),
        ...(trace ? { trace } : {}),
      };
      if (f && deps.preferences) {
        const p = applyPenalties(f, deps.preferences);
        out.shadow = p;
        if (p.total > 0) {
          stats.shadow.jobs++;
          stats.shadow.points += p.total;
          log(`shadow penalty ${r.key}: -${p.total} (${Object.entries(p.parts).map(([k, v]) => `${k} ${v}`).join(', ')}), not applied to score ${r.score}`);
        }
      }
      return out;
    })
    .sort((a, b) => b.score - a.score || order.get(a.key)! - order.get(b.key)!);

  return { scored, belowMin };
}
