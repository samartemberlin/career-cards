import { jobKey } from '../pipeline/keys.ts';
import { assertPublicUrl, BlockedUrlError } from '../net/safe-fetch.ts';
import { loadJobIndex } from '../trello/job-index.ts';
import { describedRejection, isoDateIn } from '../run/process.ts';
import { evidenceOf, ruleId } from '../run/stats.ts';
import type { Job } from '../pipeline/keys.ts';
import type { UserConfig } from '../config/schema.ts';
import type { Compiled } from '../compile/schema.ts';
import type { CommandCtx, HandlerResult } from './handlers.ts';
import { activeProfileNames } from '../run/profiles.ts';
import { loadDefaults, buildScanPlan } from '../run/sources-plan.ts';
import { RULE_WORDS, runCompile, sourceCardFor } from './tune.ts';

/** True when the URL host appears in the real scan plan (defaults + add − drops). */
function siteInSources(url: string, cfg: UserConfig, compiled: Compiled, activeProfiles: string[]): { found: boolean; note: string } {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return { found: false, note: '' };
  }

  const plan = buildScanPlan({ defaults: loadDefaults(), sources: cfg.sources, settings: cfg.settings, compiled, activeProfiles });

  // LinkedIn.
  if (plan.linkedin && (host === 'linkedin.com' || host.endsWith('.linkedin.com'))) {
    return { found: true, note: 'LinkedIn' };
  }

  // RSS sources.
  for (const s of plan.rss) {
    try {
      const h = new URL(s.url).hostname.replace(/^www\./, '');
      if (host === h || host.endsWith(`.${h}`)) return { found: true, note: s.name };
    } catch { /* skip */ }
  }

  // Page sources.
  for (const s of plan.pages) {
    try {
      const h = new URL(s.url).hostname.replace(/^www\./, '');
      if (host === h || host.endsWith(`.${h}`)) return { found: true, note: s.name ?? host };
    } catch { /* skip */ }
  }

  // Tracked companies and job boards in portals.
  type NamedWithUrl = { name?: unknown; careers_url?: unknown; url?: unknown };
  const portalItems: NamedWithUrl[] = [
    ...((plan.portals.tracked_companies as NamedWithUrl[] | undefined) ?? []),
    ...((plan.portals.job_boards as NamedWithUrl[] | undefined) ?? []),
  ];
  for (const item of portalItems) {
    const rawUrl = (item.careers_url ?? item.url) as string | undefined;
    if (!rawUrl) continue;
    try {
      const h = new URL(rawUrl).hostname.replace(/^www\./, '');
      if (host === h || host.endsWith(`.${h}`)) return { found: true, note: (item.name as string | undefined) ?? host };
    } catch { /* skip */ }
  }

  return { found: false, note: '' };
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
  const tLower = title.toLowerCase();
  for (const p of compiled.profiles) {
    if (!activeLower.has(p.name.toLowerCase())) continue;
    for (const term of p.search_terms) {
      if (tLower.includes(term.toLowerCase())) return { found: true, kind: 'search_term', term };
    }
    // Report role-name matches separately — they're filter rules, not scan queries.
    for (const role of p.title_include) {
      if (tLower.includes(role.toLowerCase())) return { found: true, kind: 'role_name', term: role };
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
      uncounted: true,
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
      uncounted: true,
    };
  }

  if (match.kind === 'role_name') {
    return {
      text: `The title "${metaTitle}" matches your role name filter "${match.term}", but that's not a search query — no search term would surface it. Add "${metaTitle}" (or a broader term) to your profile's search terms.`,
      uncounted: true,
    };
  }

  return {
    text: 'No filter rejects it: it would be scored. It may not be in any scanned source yet, or it waited for the scoring cap.',
  };
}
