// LinkedIn via the public *guest* endpoints (no login, no account involved), ported from the
// legacy pipeline. Automated access is against LinkedIn's terms of service; the volume is therefore
// deliberately small: a couple of pages per query, a pause between requests, descriptions only for
// jobs that survived free filters and a per-run cap. On a block (429/999) a few quick retries
// (seconds apart) are tried first, then growing waits; if those are all exhausted the source stops.
import { appendFileSync } from 'node:fs';
import { fetch as undiciFetch, ProxyAgent } from 'undici';
import { htmlToText, decodeEntities } from '../html.ts';
import type { FetchLike } from '../jd.ts';
import type { ScanRow, SourceError, SourceResult } from './types.ts';


const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const SEARCH = 'https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search';
const POSTING = 'https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/';
const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const DEFAULT_WAITS_MIN = [1, 3, 7, 15]; // between retries of a blocked request; a pipeline may run for an hour
export const DEFAULT_QUICK_RETRIES = 4; // LinkedIn's blocks are momentary; a few quick retries (seconds) exhaust them before the long-wait schedule

export class LinkedInBlocked extends Error {}
/** Proxy is configured but unreachable; a subclass of LinkedInBlocked so the existing stop path handles it. */
export class LinkedInProxyDown extends LinkedInBlocked {}

// One ProxyAgent per proxy URL; creating a new one per call would open a new connection pool each time.
const proxyAgentCache = new Map<string, ProxyAgent>();

// Walks the error cause chain; returns the matching error's message if proxy-down is detected.
// Returns the cause's own message rather than the proxy URL — the URL may carry credentials.
function proxyDownMessage(e: unknown): string | null {
  for (let cur: unknown = e; cur != null; cur = (cur as { cause?: unknown }).cause) {
    if (typeof cur !== 'object') break;
    const code = (cur as { code?: string }).code ?? '';
    const msg = (cur as { message?: string }).message ?? '';
    if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'ECONNRESET') return msg;
    if (code === 'UND_ERR_PRX_CONN') return msg;
    if (code === 'UND_ERR_ABORTED' && msg.startsWith('Proxy response')) return msg;
  }
  return null;
}

/** Returns global `fetch` when no proxy is set; returns an undici fetch routed through `ProxyAgent(proxy)` when it is. */
export function linkedinFetch(env?: { LINKEDIN_PROXY?: string }): FetchLike {
  const proxy = env?.LINKEDIN_PROXY;
  if (!proxy) return fetch as FetchLike;
  const cached = proxyAgentCache.get(proxy);
  const agent = cached ?? new ProxyAgent(proxy);
  if (!cached) proxyAgentCache.set(proxy, agent);
  // The global and undici RequestInit types diverge in their BodyInit definitions; our callers
  // never send a body on LinkedIn requests, so the double-cast is safe.
  return async (url, init) => {
    try {
      return await undiciFetch(url, { ...init, dispatcher: agent } as unknown as Parameters<typeof undiciFetch>[1]) as unknown as ReturnType<FetchLike>;
    } catch (e) {
      const msg = proxyDownMessage(e);
      if (msg !== null) throw new LinkedInProxyDown(`proxy down: ${msg}`);
      throw e;
    }
  };
}

// ---- per-run stats ----------------------------------------------------------

export type LinkedInRunStats = {
  requests: number;
  blocks: number;
  /** URL-level requests (not HTTP calls) that encountered at least one block. */
  blockedRequests: number;
  /** Count of URL sequences cleared by a quick retry, keyed by which attempt number cleared it. */
  clearsByAttempt: Record<number, number>;
  longWaits: number;
  quickSleepMs: number;
  longSleepMs: number;
  /** URL sequences that threw LinkedInBlocked (never recovered). */
  failed: number;
  searchStopped: string;
  descriptionsStopped: string;
};

const liStats: LinkedInRunStats = {
  requests: 0, blocks: 0, blockedRequests: 0, clearsByAttempt: {}, longWaits: 0,
  quickSleepMs: 0, longSleepMs: 0, failed: 0, searchStopped: '', descriptionsStopped: '',
};

// quick_retries from the last fetchLinkedinSearch call; fetchLinkedinJd uses it as default so the
// same config value governs both search and description fetching without threading it through jd.ts.
let jdQuickRetries = DEFAULT_QUICK_RETRIES;

export function linkedinStats(): LinkedInRunStats {
  return { ...liStats, clearsByAttempt: { ...liStats.clearsByAttempt } };
}

export function resetLinkedinStats(): void {
  Object.assign(liStats, { requests: 0, blocks: 0, blockedRequests: 0, clearsByAttempt: {}, longWaits: 0, quickSleepMs: 0, longSleepMs: 0, failed: 0, searchStopped: '', descriptionsStopped: '' });
  jdQuickRetries = DEFAULT_QUICK_RETRIES;
}

/** One-line summary of this run's LinkedIn HTTP activity; empty string when LinkedIn was not used. */
export function linkedinReportLine(): string {
  if (liStats.requests === 0) return '';
  const clearedTotal = Object.values(liStats.clearsByAttempt).reduce((a, b) => a + b, 0);
  const clearedStr = clearedTotal > 0
    ? ` (${clearedTotal} cleared by quick retry: ${
        Object.entries(liStats.clearsByAttempt).sort(([a], [b]) => Number(a) - Number(b)).map(([n, c]) => `${c}@${n}`).join(', ')
      })`
    : '';
  const blocksStr = liStats.blocks > 0
    ? `${liStats.blocks} blocked answers on ${liStats.blockedRequests} requests${clearedStr}`
    : '0 blocked answers';
  const longStr = liStats.longWaits > 0 ? `, ${liStats.longWaits} long waits (${(liStats.longSleepMs / 60000).toFixed(1)} min)` : '';
  const searchStr = liStats.searchStopped ? `stopped: ${liStats.searchStopped}` : 'ok';
  const descStr = liStats.descriptionsStopped ? `stopped: ${liStats.descriptionsStopped}` : 'ok';
  return `linkedin: ${liStats.requests} requests, ${blocksStr}${longStr}, quick-retry sleep ${(liStats.quickSleepMs / 60000).toFixed(1)} min, ${liStats.failed} failed, search: ${searchStr}, descriptions: ${descStr}`;
}

/** Append a short markdown section to a GitHub Step Summary file (best-effort; errors are silently ignored). */
export function appendLinkedinStepSummary(summaryFile: string): void {
  const line = linkedinReportLine();
  if (!line) return;
  try {
    appendFileSync(summaryFile, `\n## LinkedIn\n\n\`${line}\`\n`);
  } catch { /* best effort */ }
}

const field = (re: RegExp, card: string): string => {
  const m = re.exec(card);
  return m ? decodeEntities(m[1]!.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim() : '';
};

export type SearchCard = { id: string; title: string; company: string; location: string; posted: string; url: string };

/** Split a guest-search response into postings. Pure: tests feed it saved HTML. */
export function parseCards(html: string): SearchCard[] {
  const out: SearchCard[] = [];
  for (const card of html.split(/<li>\s*(?=<div class="base-card)/).slice(1)) {
    const id = /data-entity-urn="urn:li:jobPosting:(\d+)"/.exec(card)?.[1];
    const title = field(/class="base-search-card__title"[^>]*>([\s\S]*?)<\/h3>/, card);
    if (!id || !title) continue;
    out.push({
      id,
      title,
      company: field(/class="base-search-card__subtitle"[^>]*>([\s\S]*?)<\/h4>/, card),
      location: field(/class="job-search-card__location"[^>]*>([\s\S]*?)<\/span>/, card),
      posted: /datetime="(\d{4}-\d{2}-\d{2})/.exec(card)?.[1] ?? '',
      url: `https://www.linkedin.com/jobs/view/${id}/`,
    });
  }
  return out;
}

/** Text of the description block of a guest job page; '' if the page has none (e.g. a block page). */
export function parseJobPosting(html: string): string {
  const start = /<div class="show-more-less-html__markup[^"]*"[^>]*>/.exec(html);
  if (!start) return '';
  let depth = 1;
  const tag = /<(\/?)div\b/gi;
  tag.lastIndex = start.index + start[0].length;
  let end = html.length; // a truncated response keeps whatever text there is
  for (let m: RegExpExecArray | null; (m = tag.exec(html));) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) { end = m.index; break; }
  }
  return htmlToText(html.slice(start.index + start[0].length, end));
}


type PatientOpts = {
  fetchImpl: FetchLike;
  sleep: (ms: number) => Promise<void>;
  waitsMin?: number[];
  deadline?: number;
  random?: () => number;
  quickRetries?: number;
  log?: (msg: string) => void;
};

/**
 * GET with patience: a block (429/999) or a flaky answer (5xx, network) is retried after growing waits.
 * On a block, up to `quickRetries` fast retries (5-10 s each) are tried first; only then does the
 * growing-wait schedule (`waitsMin`) start. Throws LinkedInBlocked once all waits are used up or the
 * overall deadline would be passed.
 */
async function getPatient(url: string, opts: PatientOpts): Promise<string> {
  const { fetchImpl, sleep, waitsMin = DEFAULT_WAITS_MIN, deadline = Infinity, random = Math.random, quickRetries = DEFAULT_QUICK_RETRIES, log = (): void => {} } = opts;
  let quickLeft = quickRetries;
  let longAttempt = 0;
  let pendingQuickRetry = 0; // which quick retry attempt we just slept on (0 = none)
  let hadBlock = false; // whether this URL-level request has seen a block
  for (;;) {
    liStats.requests++;
    try {
      const result = await get(url, fetchImpl);
      if (pendingQuickRetry > 0) {
        liStats.clearsByAttempt[pendingQuickRetry] = (liStats.clearsByAttempt[pendingQuickRetry] ?? 0) + 1;
      }
      return result;
    }
    catch (e) {
      pendingQuickRetry = 0;
      if (e instanceof LinkedInProxyDown) {
        liStats.blocks++;
        if (!hadBlock) { liStats.blockedRequests++; hadBlock = true; }
        liStats.failed++;
        throw e;
      }
      const blocked = e instanceof LinkedInBlocked;
      const transient = blocked || /^HTTP 5\d\d$|fetch failed|timeout|aborted/i.test((e as Error).message);
      if (!transient) throw e;
      if (blocked) {
        liStats.blocks++;
        if (!hadBlock) { liStats.blockedRequests++; hadBlock = true; }
      }
      let ms: number;
      if (blocked && quickLeft > 0) {
        const n = quickRetries - quickLeft + 1;
        quickLeft--;
        ms = (5 + random() * 5) * 1000;
        if (Date.now() + ms > deadline) { liStats.failed++; throw new LinkedInBlocked(`${(e as Error).message}; no time left`); }
        log(`linkedin: ${(e as Error).message}; quick retry ${n}/${quickRetries} in ${Math.round(ms / 1000)}s`);
        await sleep(ms);
        liStats.quickSleepMs += ms;
        pendingQuickRetry = n;
      } else {
        const waitMs = blocked ? (waitsMin[longAttempt] ?? null) : (longAttempt < 1 ? 0.1 : null);
        if (waitMs === null) { if (blocked) liStats.failed++; throw blocked ? e : new Error((e as Error).message); }
        ms = waitMs * 60000 * (0.85 + random() * 0.3);
        if (Date.now() + ms > deadline) { if (blocked) liStats.failed++; throw new LinkedInBlocked(`${(e as Error).message}; no time left to wait ${Math.round(ms / 60000)} min`); }
        log(`linkedin: ${(e as Error).message}; waiting ${(ms / 60000).toFixed(1)} min before retry ${longAttempt + 1}`);
        liStats.longWaits++;
        longAttempt++;
        await sleep(ms);
        liStats.longSleepMs += ms;
      }
    }
  }
}

async function get(url: string, fetchImpl: FetchLike): Promise<string> {
  const res = await fetchImpl(url, { headers: { 'user-agent': UA, 'accept-language': 'de-DE,de;q=0.9,en;q=0.8' }, signal: AbortSignal.timeout(25000) });
  if (res.status === 429 || res.status === 999) throw new LinkedInBlocked(`LinkedIn answered HTTP ${res.status} (rate limited)`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

export type LinkedInConfig = {
  location?: string;
  recency_days?: number;
  max_pages_per_query?: number;
  delay_seconds?: number;
  max_total_minutes?: number;
  queries?: string[];
  block_waits_minutes?: number[];
  quick_retries?: number;
  searches?: Array<{ location: string; remote?: boolean; queries?: string[] }>;
};

/**
 * cfg: {location, recency_days, max_pages_per_query, delay_seconds, queries, searches?: [{location, remote?, queries?}]}
 * Returns scanned-job rows; `.errors` lists what failed. Stops entirely when LinkedIn blocks us.
 */
export async function fetchLinkedinSearch(
  cfg: LinkedInConfig,
  opts: { fetchImpl?: FetchLike; sleep?: (ms: number) => Promise<void>; log?: (msg: string) => void; random?: () => number } = {},
): Promise<SourceResult> {
  const { fetchImpl = linkedinFetch(process.env), sleep = sleepMs, log = console.error, random = Math.random } = opts;
  const errors: SourceError[] = [];
  const rows: ScanRow[] = [];
  const seen = new Set<string>();
  const searches = cfg.searches?.length ? cfg.searches : [{ location: cfg.location ?? 'Berlin, Germany' }];
  const secs = Math.round((cfg.recency_days ?? 3) * 86400);
  const pages = cfg.max_pages_per_query ?? 2;
  const delay = (cfg.delay_seconds ?? 2) * 1000;
  const deadline = Date.now() + (cfg.max_total_minutes ?? 40) * 60000;
  jdQuickRetries = cfg.quick_retries ?? DEFAULT_QUICK_RETRIES; // propagate to fetchLinkedinJd (same host, same config)
  const patient: PatientOpts = { fetchImpl, sleep, waitsMin: cfg.block_waits_minutes ?? DEFAULT_WAITS_MIN, deadline, random, quickRetries: jdQuickRetries, log };
  try {
    for (const s of searches) {
      for (const q of s.queries ?? cfg.queries ?? []) {
        for (let page = 0; page < pages; page++) {
          const url = `${SEARCH}?keywords=${encodeURIComponent(q)}&location=${encodeURIComponent(s.location)}&f_TPR=r${secs}&start=${page * 10}${s.remote ? '&f_WT=2' : ''}`;
          let cards: SearchCard[];
          if (Date.now() > deadline) throw new LinkedInBlocked(`time budget of ${cfg.max_total_minutes ?? 40} min used up`);
          try { cards = parseCards(await getPatient(url, patient)); }
          catch (e) { if (e instanceof LinkedInBlocked) throw e; errors.push({ company: 'LinkedIn', error: `"${q}" @ ${s.location}: ${(e as Error).message}` }); break; }
          await sleep(delay * (0.75 + random() * 0.5)); // jitter: a fixed beat looks like a bot
          if (!cards.length) break; // no more pages
          for (const c of cards) {
            if (seen.has(c.id)) continue;
            seen.add(c.id);
            rows.push({ url: c.url, title: c.title, company: c.company, location: c.location, posted: c.posted, source: 'linkedin' });
          }
        }
      }
    }
  } catch (e) {
    if (!(e instanceof LinkedInBlocked)) throw e;
    log(`linkedin: ${e.message}; stopped after ${rows.length} jobs`);
    errors.push({ company: 'LinkedIn', error: `${e.message}; stopped after ${rows.length} jobs` });
    jdState.disabled = `search was blocked: ${e.message}`; // descriptions come from the same host, so they would be blocked too
    liStats.searchStopped = e.message;
    liStats.descriptionsStopped = 'skipped: search blocked';
  }
  return Object.assign(rows, { errors });
}

// ---- descriptions: one request per job, paced, capped per process -----------------------

type JdState = { calls: number; last: number; disabled: string; waitedMs: number };
const jdState: JdState = { calls: 0, last: 0, disabled: '', waitedMs: 0 };

export function resetLinkedinJdBudget(): void {
  Object.assign(jdState, { calls: 0, last: 0, disabled: '', waitedMs: 0 });
}

type FetchLinkedinJdOpts = {
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  /** Maximum description fetches per process (default 40). */
  cap?: number;
  gapMs?: number;
  maxWaitMin?: number;
  /** Epoch ms after which a block is not waited out. */
  deadline?: number;
  random?: () => number;
  quickRetries?: number;
  log?: (msg: string) => void;
};

/**
 * Description text, or null (cap reached, still blocked after waiting, gone, or no description).
 * A block is waited out (growing waits, at most `maxWaitMin` in total per process); if it persists,
 * description fetching is switched off for the rest of the run and the jobs are retried tomorrow.
 * Cap comes from the option (default 40), never from an environment variable.
 */
export async function fetchLinkedinJd(id: string, opts: FetchLinkedinJdOpts = {}): Promise<string | null> {
  const {
    fetchImpl = linkedinFetch(process.env),
    sleep = sleepMs,
    cap = 40,
    gapMs = 2000,
    maxWaitMin = 20,
    deadline = Infinity,
    random = Math.random,
    quickRetries = jdQuickRetries,
    log = console.error,
  } = opts;
  if (jdState.disabled || jdState.calls >= cap) return null; // the job stays unfetched and is retried on a later run
  jdState.calls++;
  const wait = jdState.last + gapMs - Date.now();
  if (wait > 0) await sleep(wait);
  const budgetLeft = maxWaitMin * 60000 - jdState.waitedMs;
  const trackedSleep = async (ms: number): Promise<void> => { jdState.waitedMs += ms; await sleep(ms); };
  try {
    const html = await getPatient(POSTING + id, { fetchImpl, sleep: trackedSleep, deadline: Math.min(deadline, Date.now() + Math.max(0, budgetLeft)), random, quickRetries, log });
    jdState.last = Date.now();
    const text = parseJobPosting(html);
    return text.length >= 200 ? text : null;
  } catch (e) {
    jdState.last = Date.now();
    if (e instanceof LinkedInBlocked) { jdState.disabled = e.message; liStats.descriptionsStopped = e.message; log(`linkedin: descriptions switched off for this run (${e.message})`); }
    return null;
  }
}
