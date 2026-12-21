import { fetchJd } from '../pipeline/jd.ts';
import { safeFetch, safeFetchLike } from '../net/safe-fetch.ts';
import type { UrlGuard } from '../net/safe-fetch.ts';
import type { Env } from '../pipeline/llm.ts';
import { CAREER_OPS_DIR } from '../run/scan.ts';
import { checkOpen } from './open.ts';
import { findOpenings } from './stages/company.ts';
import type { NetDeps, OpenResult } from './handlers.ts';
import { DEFAULT_QUICK_RETRIES } from '../pipeline/sources/linkedin.ts';
import { parseJobLink } from '../trello/cards.ts';
import type { TCard } from '../trello/api.ts';

const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function isLinkedinUrl(url: string): boolean {
  try { return /^(www\.)?linkedin\.com$/i.test(new URL(url).hostname); } catch { return false; }
}

/** Worst-case time one liveness check can take: 20 s child + 15 s fallback fetch. */
export const CHECK_WORST_MS = 35_000;

/**
 * Returns a per-card check function: extracts the posting URL from the card description and
 * calls the given URL checker. For LinkedIn URLs, retries when the result is blocked (access_blocked
 * or bot_challenge) up to DEFAULT_QUICK_RETRIES times with a jittered 5–10 s wait. Stops retrying
 * if the deadline won't allow another attempt plus a full worst-case check.
 *
 * Both the nightly run and the /bot refresh handler use this factory — one implementation, shared.
 */
export function makeCardCheck(
  urlCheck: (url: string) => Promise<OpenResult>,
  o: { sleep?: (ms: number) => Promise<void>; deadline?: () => number } = {},
): (card: TCard) => Promise<{ verdict: 'open' | 'closed' | 'unknown' }> {
  const { sleep = sleepMs } = o;
  return async (card: TCard): Promise<{ verdict: 'open' | 'closed' | 'unknown' }> => {
    const url = parseJobLink(card.desc);
    if (!url) return { verdict: 'unknown' };
    const result = await urlCheck(url);
    if (!result.blocked || !isLinkedinUrl(url)) return result;
    for (let i = 0; i < DEFAULT_QUICK_RETRIES; i++) {
      const waitMs = 5_000 + Math.random() * 5_000; // 5–10 s jitter
      if (o.deadline && o.deadline() - Date.now() < waitMs + CHECK_WORST_MS) break;
      await sleep(waitMs);
      const retry = await urlCheck(url);
      if (!retry.blocked) return retry;
    }
    return result;
  };
}

/** Fetches for links from comments and card descriptions, which anyone with board access can write. */
export function botNet(o: { env: Env; guard?: UrlGuard }): NetDeps {
  const guard = o.guard ?? {};
  const fetchImpl = safeFetchLike(guard);
  return {
    // safeFetch checks the address each socket connects to, so DNS rebinding can't slip past it; checkOpen's
    // career-ops liveness child resolves the name again after its check, and that window remains.
    fetchJd: (job, jo) => fetchJd(job, { pageOnly: true, fetchImpl, ...(jo?.deadline !== undefined ? { deadline: jo.deadline } : {}) }),
    checkOpen: (url) => checkOpen(url, { env: o.env, fetch: (u) => safeFetch(u, guard) }),
    openings: (company, exclude) => findOpenings(company, { careerOpsDir: CAREER_OPS_DIR, env: o.env, exclude }),
    ...(o.guard ? { urlGuard: o.guard } : {}),
  };
}
