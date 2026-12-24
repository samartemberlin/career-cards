import { jobKey } from '../pipeline/keys.ts';
import { findPhrase } from '../pipeline/match.ts';
import { assertPublicUrl, BlockedUrlError } from '../net/safe-fetch.ts';
import { loadJobIndex } from '../trello/job-index.ts';
import { CompileFailed, CompileUnavailable } from '../compile/compile.ts';
import { RULE_TEXT } from '../compile/filter.ts';
import { PrivacyError } from '../privacy.ts';
import { compileUser, activeProfileNames } from '../run/profiles.ts';
import { describedRejection, isoDateIn } from '../run/process.ts';
import { evidenceOf, ruleId } from '../run/stats.ts';
import type { Job } from '../pipeline/keys.ts';
import type { UserConfig } from '../config/schema.ts';
import type { Compiled } from '../compile/schema.ts';
import type { CommandCtx, HandlerResult } from './handlers.ts';
import { MASKING_REPLY, QUOTA_REPLY } from './stages/call.ts';
import { stageOpts } from './stages/handler.ts';
import { sourceCardFor } from './tune.ts';

const RULE_WORDS: Record<string, string> = { ...RULE_TEXT, EXPIRED: 'the application deadline has passed' };

/** True when the URL host matches a configured source: sources.add careers URLs or LinkedIn. */
function siteInSources(url: string, cfg: UserConfig): { found: boolean; note: string } {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return { found: false, note: '' };
  }

  if (cfg.settings.linkedin && (host === 'linkedin.com' || host.endsWith('.linkedin.com'))) {
    return { found: true, note: 'LinkedIn' };
  }

  for (const s of cfg.sources.add) {
    try {
      const h = new URL(s.careers_url).hostname.replace(/^www\./, '');
      if (host === h || host.endsWith(`.${h}`)) {
        return { found: true, note: s.name };
      }
    } catch { /* skip bad URL */ }
  }

  return { found: false, note: '' };
}

/** True when the job title matches any active profile's search terms or title_include. */
function matchesSearchTerm(title: string, compiled: Compiled, profileNames: string[]): { found: boolean; term: string } {
  const activeLower = new Set(profileNames.map((n) => n.toLowerCase()));
  for (const p of compiled.profiles) {
    if (!activeLower.has(p.name.toLowerCase())) continue;
    const mode = (phrase: string): 'substring' | 'word' => phrase.length >= 4 ? 'substring' : 'word';
    for (const term of [...p.search_terms, ...p.title_include]) {
      if (findPhrase(title, term, mode(term)) !== null) {
        return { found: true, term };
      }
    }
  }
  return { found: false, term: '' };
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

  const result = await ctx.net.fetchJd({ key, url: link });
  if (!result) {
    return { text: "I couldn't read the posting, so I can't tell which rule would apply.", uncounted: true };
  }

  const metaTitle = result.meta.title;
  if (!metaTitle) {
    return { text: "I couldn't find the job title on the page, so I can't tell.", uncounted: true };
  }

  let compiledResult: { filter: (j: Job) => string | null; compiled: Compiled };
  try {
    const r = await compileUser(cfg, { ...stageOpts(ctx), attempts: 1 });
    compiledResult = { filter: r.filter, compiled: r.compiled };
  } catch (e) {
    if (e instanceof PrivacyError) return { text: MASKING_REPLY(e.message), uncounted: true };
    if (e instanceof CompileFailed) return { text: `I couldn't read your Profiles cards just now: ${e.problems[0]!.card}: ${e.problems[0]!.reason}` };
    if (e instanceof CompileUnavailable) {
      if (e.kind === 'quota') return { text: QUOTA_REPLY };
      return { text: `The model's reading of your cards didn't check out (${e.reason}). Try again in a minute.` };
    }
    throw e;
  }

  // company defaults to '' when the page doesn't name it; the full JD lets text rules fire.
  const { employment_type, deadline, posted, location, seniority, source, company } = result.meta;
  const job: Job = {
    key, url: link, jd: result.jd, company: company ?? '', title: metaTitle,
    ...(location ? { location } : {}),
    ...(deadline ? { deadline } : {}),
    ...(employment_type ? { employment_type } : {}),
    ...(posted ? { posted } : {}),
    ...(seniority ? { seniority } : {}),
    ...(source ? { source } : {}),
  };

  const today = isoDateIn(ctx.now, cfg.settings.timezone);

  const reason = describedRejection(job, compiledResult.filter, today);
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
  const sourceCheck = siteInSources(link, cfg);
  if (!sourceCheck.found) {
    const host = (() => { try { return new URL(link).hostname; } catch { return link; } })();
    const profileNames = activeProfileNames(cfg);
    const termMatch = matchesSearchTerm(metaTitle, compiledResult.compiled, profileNames);
    const termNote = termMatch.found
      ? ` The title "${metaTitle}" matches your search term "${termMatch.term}", so it would appear if the site were in your Sources.`
      : ` The title "${metaTitle}" doesn't match any of your search terms either.`;
    return {
      text: `That site (${host}) is not in your Sources.${termNote} Add it to Sources › Add to include jobs from there.`,
      uncounted: true,
    };
  }

  const profileNames = activeProfileNames(cfg);
  const termMatch = matchesSearchTerm(metaTitle, compiledResult.compiled, profileNames);
  if (!termMatch.found) {
    const terms = compiledResult.compiled.profiles
      .filter((p) => profileNames.some((n) => n.toLowerCase() === p.name.toLowerCase()))
      .flatMap((p) => [...p.search_terms, ...p.title_include])
      .slice(0, 5);
    return {
      text: `The title "${metaTitle}" doesn't match any search term or role name you use (e.g. ${terms.join(', ')}). Add a matching term to your profile's search terms or "Role names I'd take".`,
      uncounted: true,
    };
  }

  return {
    text: 'No filter rejects it: it would be scored. It may not be in any scanned source yet, or it waited for the scoring cap.',
  };
}
