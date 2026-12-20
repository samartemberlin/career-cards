import { findPhrase, fold } from '../pipeline/match.ts';
import type { Job } from '../pipeline/keys.ts';
import { EMPLOYMENT } from './schema.ts';
import type { Compiled } from './schema.ts';

export const RULE_TEXT: Record<string, string> = {
  COMPANY_EXCLUDED: 'company on your exclusion list',
  PLACE_DROPPED: 'location on your drop list',
  PLACE_NOT_KEPT: 'location not in your places',
  EMPLOYMENT: 'employment type not accepted',
  REMOTE_NEEDS: 'remote employment type not accepted',
  SCORE_BELOW_MIN: 'score below your minimum',
  TEXT_EXCLUDED: 'excluded word or phrase found',
  TITLE_EXCLUDED: 'title contains excluded word',
  TITLE_NOT_INCLUDED: 'title does not match any included role',
};

export type FilterTrace = {
  reason: string | null;
  profile: string | null;
  passed: string[];
};

export function isRemote(location: string): boolean {
  return findPhrase(location, 'remote', 'word') !== null;
}

// Postings list several places with these. A comma or a dash stays: "London, UK" and "Remote - US" are one place each.
const PLACE_SEPARATOR = /[|/·•]/;
// A part made only of these says how, not where, so it can't outweigh a dropped place ("US · Fully Remote").
const WORK_MODE_WORDS = new Set([
  'remote', 'fully', '100', 'first', 'job', 'only', 'hybrid', 'on', 'site', 'onsite', 'home', 'office', 'homeoffice', 'work',
  'from', 'anywhere',
]);
// Some boards write one place as "city · country", so one of these right after a dropped city only qualifies it.
const COUNTRIES = new Set([
  'germany', 'deutschland', 'austria', 'osterreich', 'switzerland', 'schweiz', 'united kingdom', 'uk', 'england',
  'great britain', 'ireland', 'france', 'netherlands', 'belgium', 'denmark', 'sweden', 'spain', 'portugal', 'italy', 'poland',
  'czechia', 'czech republic', 'united states', 'usa', 'us', 'canada', 'india', 'singapore', 'australia', 'europe', 'europa',
  'eu', 'emea', 'dach',
]);
const isWorkModeOnly = (part: string) => fold(part).split(/[^\p{L}\p{N}]+/u).filter(Boolean).every(w => WORK_MODE_WORDS.has(w));

/** True when one listed place is wanted by itself, whatever else the posting lists. */
function hasWantedPlace(location: string, places: Compiled['places']): boolean {
  // ";" ends a place for certain; the other separators may also join a city to its country.
  return location.split(';').some(group => {
    const parts = group.split(PLACE_SEPARATOR).map(p => p.trim()).filter(Boolean);
    const has = (part: string, phrases: string[]) => phrases.some(phrase => findPhrase(part, phrase, 'word') !== null);
    return parts.some((part, i) =>
      !isWorkModeOnly(part) && !has(part, places.drop) && (places.anywhere || has(part, places.keep))
      && !(COUNTRIES.has(fold(part)) && i > 0 && !COUNTRIES.has(fold(parts[i - 1]!)) && has(parts[i - 1]!, places.drop)));
  });
}

export function normEmployment(raw: string | undefined): (typeof EMPLOYMENT)[number] | null {
  if (!raw) return null;
  const f = fold(raw.trim()).replace(/[\s\-]+/g, '_');
  const matched = new Set<(typeof EMPLOYMENT)[number]>();
  if (f === 'full_time' || f === 'full' || f.includes('vollzeit')) matched.add('full_time');
  if (f === 'part_time' || f === 'part' || f.includes('teilzeit')) matched.add('part_time');
  if (f === 'contract' || f === 'contractor' || f.includes('werkvertrag')) matched.add('contract');
  if (f === 'internship' || f.includes('intern') || f.includes('praktik')) matched.add('internship');
  // befristet is a fixed-term employee job; unbefristet is permanent.
  if (f === 'temporary' || f === 'fixed_term' || (f.includes('befristet') && !f.includes('unbefristet'))) matched.add('temporary');
  if (f === 'freelance' || f.includes('freiberuf')) matched.add('freelance');
  // Two or more types in one value → ambiguous, treat as unknown to avoid a wrong rejection.
  if (matched.size !== 1) return null;
  return [...matched][0]!;
}

/** Returns the trace of filter checks for a job: reason (null = accepted), which profile accepted, what passed. */
export function traceFilter(c: Compiled, activeProfiles: string[]): (job: Job) => FilterTrace {
  const activeLower = new Set(activeProfiles.map(n => n.toLowerCase()));
  const active = c.profiles.filter(p => activeLower.has(p.name.toLowerCase()));

  return (job: Job): FilterTrace => {
    const loc = job.location ?? '';

    // 1. COMPANY_EXCLUDED
    for (const phrase of c.company_exclude) {
      const hit = findPhrase(job.company, phrase, 'word');
      if (hit !== null) return { reason: `COMPANY_EXCLUDED: "${hit}"`, profile: null, passed: [] };
    }

    const passed: string[] = [];

    // 2. PLACE_DROPPED — mirrors compiledFilter: only when hasWantedPlace is false and a drop phrase matches
    if (!hasWantedPlace(loc, c.places)) {
      for (const phrase of c.places.drop) {
        if (findPhrase(loc, phrase, 'word') !== null) return { reason: `PLACE_DROPPED: "${loc}"`, profile: null, passed: [] };
      }
    }

    // 3. PLACE_NOT_KEPT — mirrors compiledFilter: loc present, anywhere false, no keep phrase matches
    if (loc && !c.places.anywhere) {
      let keptBy: string | null = null;
      for (const phrase of c.places.keep) {
        if (findPhrase(loc, phrase, 'word') !== null) { keptBy = phrase; break; }
      }
      if (!keptBy) return { reason: `PLACE_NOT_KEPT: "${loc}"`, profile: null, passed: [] };
      passed.push(`place "${keptBy}" (kept)`);
    }

    // 3. EMPLOYMENT
    const emp = normEmployment(job.employment_type);
    if (c.employment.keep.length > 0 && emp !== null) {
      if (!c.employment.keep.includes(emp)) return { reason: `EMPLOYMENT: "${emp}"`, profile: null, passed: [] };
      passed.push(`${emp.replace('_', '-')} (accepted)`);
    }

    // 4. REMOTE_NEEDS
    if (loc && isRemote(loc) && c.employment.remote_only.length > 0 && emp !== null) {
      if (!c.employment.remote_only.includes(emp)) return { reason: `REMOTE_NEEDS: "${emp}"`, profile: null, passed: [] };
    }

    // 5. TEXT_EXCLUDED — only record "no excluded words" when the list is non-empty
    const textHay = `${job.title}\n${job.jd ?? ''}`;
    if (c.text_exclude.length > 0) {
      for (const phrase of c.text_exclude) {
        const hit = findPhrase(textHay, phrase, 'word');
        if (hit !== null) return { reason: `TEXT_EXCLUDED: "${hit}"`, profile: null, passed: [] };
      }
      passed.push('no excluded words');
    }

    // 6. Per profile: TITLE_EXCLUDED then TITLE_NOT_INCLUDED.
    // Job passes when any active profile passes. Return first profile's reason when all reject.
    let firstReason: string | null = null;
    for (const profile of active) {
      let rejected = false;

      for (const phrase of profile.title_exclude) {
        const hit = findPhrase(job.title, phrase, 'word');
        if (hit !== null) {
          if (firstReason === null) firstReason = `TITLE_EXCLUDED: "${hit}"`;
          rejected = true;
          break;
        }
      }
      if (rejected) continue;

      if (profile.title_include.length > 0) {
        const mode = (phrase: string): 'substring' | 'word' => phrase.length >= 4 ? 'substring' : 'word';
        let matchedPhrase: string | null = null;
        for (const phrase of profile.title_include) {
          if (findPhrase(job.title, phrase, mode(phrase)) !== null) { matchedPhrase = phrase; break; }
        }
        if (!matchedPhrase) {
          if (firstReason === null) firstReason = `TITLE_NOT_INCLUDED: "${job.title}"`;
          continue;
        }
        return { reason: null, profile: profile.name, passed: [...passed, `title "${matchedPhrase}" (role)`] };
      }

      return { reason: null, profile: profile.name, passed };
    }

    return { reason: firstReason, profile: null, passed: [] };
  };
}

/** `null` when some active profile accepts the job; else `RULE_ID: "evidence"` (first profile's reason). */
export function compiledFilter(c: Compiled, activeProfiles: string[]): (job: Job) => string | null {
  const tf = traceFilter(c, activeProfiles);
  return (job: Job): string | null => tf(job).reason;
}
