import type { CardReading } from '../compile/reading.ts';
import type { SourceError } from '../pipeline/sources/types.ts';

export type RunTrigger = 'scheduled' | 'manual';
export type RunState = 'ok' | 'failed' | 'skipped';

export type RunStats = {
  scanned: number;
  bySource: Record<string, { returned: number; new: number }>;
  known: number;
  fresh: number;
  rejectedPre: number;
  rejectedPost: number;
  rules: Record<string, number>;
  /** Per rule, how often each piece of evidence rejected a job. */
  ruleExamples: Record<string, Record<string, number>>;
  jd: { fetched: number; missing: number; deferred: number };
  facts: { done: number; errors: number; aborted: string | null; tokens: number; models: Record<string, number> };
  scored: number;
  /** Jobs that scored below min_score. Updated to actual cards written before the summary card is created. */
  scoreBelowMin: number;
  /** Below-min card write outcomes; recorded in run-once after writes complete. */
  belowMin: { created: number; failed: number };
  scoreErrors: number;
  deferred: number;
  /** Deferred jobs split by reason. */
  deferredBy: { linkedin_cap: number; fetch_cap: number; time: number; scoring_cap: number };
  /** Not attempted because scoring stopped early (quota, time budget). */
  left: number;
  /** Not scored because the personal details could not be masked. */
  leftUnmasked: number;
  aborted: string | null;
  /** Preference penalties, computed but not applied to any score (shadow mode). */
  shadow: { jobs: number; points: number };
  cards: { created: number; failed: number };
  archived: { archived: number; failed: number; left: number };
  models: Record<string, number>;
  tokens: number;
  sourceErrors: SourceError[];
  warnings: string[];
  /** What the compile step read from the cards; null until it ran. */
  reading: CardReading[] | null;
  /** Refresh counts added after the column write; null when refresh did not run. */
  refresh: { moved: number; unknown: number; checked: number; left: number } | null;
};

export function emptyStats(): RunStats {
  return {
    scanned: 0,
    bySource: {},
    known: 0,
    fresh: 0,
    rejectedPre: 0,
    rejectedPost: 0,
    rules: {},
    ruleExamples: {},
    jd: { fetched: 0, missing: 0, deferred: 0 },
    facts: { done: 0, errors: 0, aborted: null, tokens: 0, models: {} },
    scored: 0,
    scoreBelowMin: 0,
    belowMin: { created: 0, failed: 0 },
    scoreErrors: 0,
    deferred: 0,
    deferredBy: { linkedin_cap: 0, fetch_cap: 0, time: 0, scoring_cap: 0 },
    left: 0,
    leftUnmasked: 0,
    aborted: null,
    shadow: { jobs: 0, points: 0 },
    cards: { created: 0, failed: 0 },
    archived: { archived: 0, failed: 0, left: 0 },
    models: {},
    tokens: 0,
    sourceErrors: [],
    warnings: [],
    reading: null,
    refresh: null,
  };
}

/** The rule id from a rejection reason: the text before the first ':', e.g. 'EXCLUDE_TITLE'. */
export function ruleId(reason: string): string {
  const idx = reason.indexOf(':');
  return idx >= 0 ? reason.slice(0, idx) : reason;
}

/** The evidence in a rejection reason: from its first double quote to its last (job text may hold quotes); '' when none. */
export function evidenceOf(reason: string): string {
  const from = reason.indexOf('"');
  const to = reason.lastIndexOf('"');
  return to > from ? reason.slice(from + 1, to) : '';
}
