import { jobKey } from '../pipeline/keys.ts';
import { assertPublicUrl, BlockedUrlError } from '../net/safe-fetch.ts';
import { loadJobIndex } from '../trello/job-index.ts';
import { describedRejection, isoDateIn } from '../run/process.ts';
import { evidenceOf, ruleId } from '../run/stats.ts';
import { findPhrase } from '../pipeline/match.ts';
import type { Job } from '../pipeline/keys.ts';
import type { UserConfig } from '../config/schema.ts';
import type { Compiled } from '../compile/schema.ts';
import type { CommandCtx, HandlerResult } from './handlers.ts';
import { activeProfileNames } from '../run/profiles.ts';
import { loadDefaults, buildScanPlan } from '../run/sources-plan.ts';
import { RULE_WORDS, runCompile, sourceCardFor } from './tune.ts';

/**
 * Hosts known for each job_board provider. Derived from career-ops provider sources
 * (TRUSTED_HOST / FEED_URL constants in career-ops/providers/<provider>.mjs).
 */
const PROVIDER_HOSTS: Readonly<Record<string, string>> = {
  arbeitsagentur: 'arbeitsagentur.de',
  arbeitnow: 'arbeitnow.com',
  wttj: 'welcometothejungle.com',
  weworkremotely: 'weworkremotely.com',
  remotive: 'remotive.com',
  workingnomads: 'workingnomads.com',
  himalayas: 'himalayas.app',
  jobspresso: 'jobspresso.co',
};

/**
 * True when the URL host appears in the real scan plan (defaults + add − drops).
 * `keyword` is true only for sources that query by search term (LinkedIn, arbeitsagentur),
 * meaning a title_include match is not enough to surface a posting from those sources.
 */
function siteInSources(
  url: string, cfg: UserConfig, compiled: Compiled, activeProfiles: string[],
): { found: boolean; note: string; keyword: boolean } {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return { found: false, note: '', keyword: false };
  }

  const plan = buildScanPlan({ defaults: loadDefaults(), sources: cfg.sources, settings: cfg.settings, compiled, activeProfiles });

  // LinkedIn — keyword-queried.
  if (plan.linkedin && (host === 'linkedin.com' || host.endsWith('.linkedin.com'))) {
    return { found: true, note: 'LinkedIn', keyword: true };
  }

  // RSS sources — fetch-all.
  for (const s of plan.rss) {
    try {
      const h = new URL(s.url).hostname.replace(/^www\./, '');
      if (host === h || host.endsWith(`.${h}`)) return { found: true, note: s.name, keyword: false };
    } catch { /* skip */ }
  }

  // Page sources — fetch-all.
  for (const s of plan.pages) {
    try {
      const h = new URL(s.url).hostname.replace(/^www\./, '');
      if (host === h || host.endsWith(`.${h}`)) return { found: true, note: s.name ?? host, keyword: false };
    } catch { /* skip */ }
  }

  // Tracked companies — fetch-all. For shared ATS hosts (greenhouse, lever, personio, ashby,
  // workable, smartrecruiters, recruitee, etc.) the company slug lives in the URL path; require
  // the posting URL path to start with the tracked careers_url path.
  const SHARED_ATS_HOSTS = new Set([
    'boards.greenhouse.io', 'jobs.lever.co', 'jobs.ashbyhq.com',
    'jobs.workable.com', 'careers.smartrecruiters.com', 'share.recruitee.com',
    'apply.workable.com', 'jobs.personio.de',
  ]);
  type NamedWithUrl = { name?: unknown; careers_url?: unknown; url?: unknown };
  const companies: NamedWithUrl[] = (plan.portals.tracked_companies as NamedWithUrl[] | undefined) ?? [];
  for (const item of companies) {
    const rawUrl = (item.careers_url ?? item.url) as string | undefined;
    if (!rawUrl) continue;
    try {
      const parsed = new URL(rawUrl);
      const h = parsed.hostname.replace(/^www\./, '');
      if (host !== h && !host.endsWith(`.${h}`)) continue;
      // For shared ATS hosts, require a non-empty basePath to match the company slug.
      // An empty path would match every company on that host.
      if (SHARED_ATS_HOSTS.has(h)) {
        const basePath = parsed.pathname.replace(/\/$/, '');
        if (!basePath) continue; // empty path on a shared host cannot identify any company
        let jobPath: string;
        try { jobPath = new URL(url).pathname; } catch { continue; }
        if (!jobPath.startsWith(basePath + '/') && jobPath !== basePath) continue;
      }
      return { found: true, note: (item.name as string | undefined) ?? host, keyword: false };
    } catch { /* skip */ }
  }

  // Job boards identified by provider name (no URL in portals config).
  type NamedWithProvider = { name?: unknown; provider?: unknown; enabled?: unknown };
  const boards: NamedWithProvider[] = (plan.portals.job_boards as NamedWithProvider[] | undefined) ?? [];
  for (const item of boards) {
    if ((item.enabled as boolean | undefined) === false) continue; // skip disabled boards
    const provider = item.provider as string | undefined;
    if (!provider) continue;
    const h = PROVIDER_HOSTS[provider];
    if (!h) continue;
    if (host === h || host.endsWith(`.${h}`)) {
      // Arbeitsagentur is keyword-queried via board_keywords; all other job boards fetch everything.
      return { found: true, note: (item.name as string | undefined) ?? provider, keyword: provider === 'arbeitsagentur' };
    }
  }

  // Interamt (German public sector portal, identified by interamt_searches).
  if ((plan.portals.interamt_searches as unknown[])?.length) {
    if (host === 'interamt.de' || host.endsWith('.interamt.de')) {
      return { found: true, note: 'Interamt', keyword: false };
    }
  }

  return { found: false, note: '', keyword: false };
}

/**
 * Checks whether the job title would have been surfaced by a keyword search.
 * We only check search_terms (the actual LinkedIn/arbeitsagentur queries), NOT title_include.
 * title_include is a post-fetch filter, not a search query; a match there doesn't mean the scan found it.
 * Returns the kind of match to let the caller phrase the reply correctly.
 */
function titleMatchKind(title: string, compiled: Compiled, profileNames: string[]):
  | { found: false }
  | { found: true; kind: 'search_term'; term: string }
  | { found: true; kind: 'role_name'; term: string } {
  const activeLower = new Set(profileNames.map((n) => n.toLowerCase()));
  for (const p of compiled.profiles) {
    if (!activeLower.has(p.name.toLowerCase())) continue;
    for (const term of p.search_terms) {
      if (findPhrase(title, term, 'substring') !== null) return { found: true, kind: 'search_term', term };
    }
    // Report role-name matches separately — they're filter rules, not scan queries.
    // Uses the same mode as traceFilter: short phrases use word-boundary, longer ones use substring.
    for (const role of p.title_include) {
      const mode: 'substring' | 'word' = role.length >= 4 ? 'substring' : 'word';
      if (findPhrase(title, role, mode) !== null) return { found: true, kind: 'role_name', term: role };
    }
  }
  return { found: false };
}

/** Replies made before the compile call are `uncounted`: only the compile is a model call. */
export async function explainFilter(ctx: CommandCtx, args: { link: string }): Promise<HandlerResult> {
  const { link } = args;
  const key = jobKey(link);

  const index = await loadJobIndex(ctx.api, ctx.boards.jobs);
  const existing = index.byKey.get(key);
  if (existing) {
    const archived = existing.closed ? ' (archived)' : '';
    return {
      text: `This job already has a card: ${existing.shortUrl}${archived}`,
      links: [existing.shortUrl],
      uncounted: true,
    };
  }

  // The bot's fetchJd checks every hop itself (src/bot/net.ts); this check only gives the clearer reply.
  try {
    await assertPublicUrl(link, ctx.net.urlGuard);
  } catch (e) {
    if (e instanceof BlockedUrlError) {
      return { text: "I can't check that link: it doesn't point to a public web address.", uncounted: true };
    }
    throw e;
  }

  const cfg = await ctx.config();

  // LinkedIn gate: check hostname only, not the path.
  const urlHost = (() => { try { return new URL(link).hostname; } catch { return ''; } })();
  const isLinkedinHost = urlHost === 'linkedin.com' || urlHost.endsWith('.linkedin.com');
  if (isLinkedinHost && !cfg.settings.linkedin) {
    return { text: 'LinkedIn is disabled in your Settings card. Enable it to include LinkedIn jobs.', uncounted: true };
  }

  const fetchResult = await ctx.net.fetchJd({ key, url: link });
  if (!fetchResult) {
    return { text: "I couldn't read the posting, so I can't tell which rule would apply.", uncounted: true };
  }

  const metaTitle = fetchResult.meta.title;
  if (!metaTitle) {
    return { text: "I couldn't find the job title on the page, so I can't tell.", uncounted: true };
  }

  // Use the shared runCompile so error handling is consistent everywhere.
  const compileResult = await runCompile(ctx);
  if (compileResult.kind === 'err') {
    // All compile errors count (a model call was made or attempted).
    return { text: compileResult.errorText };
  }
  const { filter, compiled } = compileResult;

  // company defaults to '' when the page doesn't name it; the full JD lets text rules fire.
  const { employment_type, deadline, posted, location, seniority, source, company } = fetchResult.meta;
  const job: Job = {
    key, url: link, jd: fetchResult.jd, company: company ?? '', title: metaTitle,
    ...(location ? { location } : {}),
    ...(deadline ? { deadline } : {}),
    ...(employment_type ? { employment_type } : {}),
    ...(posted ? { posted } : {}),
    ...(seniority ? { seniority } : {}),
    ...(source ? { source } : {}),
  };

  const today = isoDateIn(ctx.now, cfg.settings.timezone);

  const reason = describedRejection(job, filter, today);
  if (reason) {
    const id = ruleId(reason);
    const srcCard = sourceCardFor(id, cfg, null);
    const cardNote = srcCard ? ` — edit "${srcCard.name}" [link 1] to change this.` : '';
    return {
      text: `Rejected: ${RULE_WORDS[id] ?? id} (\`${id}\`): "${evidenceOf(reason)}"${cardNote}`,
      ...(srcCard ? { links: [srcCard.url] } : {}),
    };
  }

  // Filter passes: check if the site and title would have delivered this job in a scan.
  const profileNames = activeProfileNames(cfg);
  const sourceCheck = siteInSources(link, cfg, compiled, profileNames);
  if (!sourceCheck.found) {
    const h = (() => { try { return new URL(link).hostname; } catch { return link; } })();
    const match = titleMatchKind(metaTitle, compiled, profileNames);
    let termNote: string;
    if (!match.found) {
      termNote = ` The title "${metaTitle}" doesn't match any search term either, so a scan would not have queried it.`;
    } else if (match.kind === 'search_term') {
      termNote = ` The title "${metaTitle}" matches your search term "${match.term}", so it would appear if the site were added to Sources.`;
    } else {
      termNote = ` The title "${metaTitle}" matches your role name filter "${match.term}", but that's a post-fetch filter, not a search query — the job wouldn't be queried by name.`;
    }
    return {
      text: `That site (${h}) is not in your Sources.${termNote} Add it to Sources › Add to include jobs from there.`,
    };
  }

  // Site is in Sources — check whether the title matches a scan query.
  const match = titleMatchKind(metaTitle, compiled, profileNames);
  if (!match.found) {
    const terms = compiled.profiles
      .filter((p) => profileNames.some((n) => n.toLowerCase() === p.name.toLowerCase()))
      .flatMap((p) => p.search_terms)
      .slice(0, 5);
    return {
      text: `The title "${metaTitle}" doesn't match any search term you use (e.g. ${terms.join(', ')}). The job is on a scanned site but no query would surface it. Add a matching search term to your profile.`,
    };
  }

  if (match.kind === 'role_name') {
    if (!sourceCheck.keyword) {
      // Fetch-all sources deliver all postings; title_include decides what stays.
      return {
        text: 'No filter rejects it: it would be scored. It may not be in any scanned source yet, or it waited for the scoring cap.',
      };
    }
    // Keyword-queried sources (LinkedIn, arbeitsagentur) need a search term — a role name match isn't enough.
    return {
      text: `The title "${metaTitle}" matches your role name filter "${match.term}", but that's not a search query — no search term would surface it. Add "${metaTitle}" (or a broader term) to your profile's search terms.`,
    };
  }

  return {
    text: 'No filter rejects it: it would be scored. It may not be in any scanned source yet, or it waited for the scoring cap.',
  };
}
