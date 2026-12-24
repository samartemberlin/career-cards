// Tune-the-search actions: why_here, would_pass, not_for_me, similar_titles.
import { z } from 'zod';
import { compileUser, activeProfileNames } from '../run/profiles.ts';
import { isoDateIn, expiredReason } from '../run/process.ts';
import { RULE_TEXT } from '../compile/filter.ts';
import type { UserConfig } from '../config/schema.ts';
import type { BoardCard } from '../trello/profiles-board.ts';
import { cardCreatedAt, configChangesSince } from '../trello/config-changes.ts';
import { PrivacyError, buildBotMasking } from '../privacy.ts';
import { callStage, JOB_ONLY_REPLY, MASKING_REPLY, QUOTA_REPLY } from './stages/call.ts';
import { stageOpts } from './stages/handler.ts';
import { loadPrompt, newNonce, untrusted, STAGE_LINE } from './prompt.ts';
import { REPLY_MAX } from './catalogue.ts';
import type { CommandCtx, HandlerResult } from './handlers.ts';
import { CompileFailed, CompileUnavailable } from '../compile/compile.ts';
import { ruleId, evidenceOf } from '../run/stats.ts';
import type { Job } from '../pipeline/keys.ts';
import { parseJobTrace, parseTitleScore } from '../trello/cards.ts';
import { parseJobCard } from './context.ts';

const ReplySchema = z.object({ reply: z.string().max(REPLY_MAX) }).strict();

// ── helpers ───────────────────────────────────────────────────────────────────

/** Human-readable rule text (falls back to raw id). */
const RULE_WORDS: Record<string, string> = { ...RULE_TEXT, EXPIRED: 'the application deadline has passed' };

/** Config card URL for the rule that caused a rejection, so the user knows what to edit. */
export function sourceCardFor(ruleKey: string, cfg: UserConfig, profileName: string | null): { name: string; url: string } | null {
  const board = cfg.board;
  const findIn = (cards: BoardCard[]) => (key: BoardCard['key']) => {
    const c = cards.find((b) => b.key === key);
    return c ? { name: c.ref.name, url: c.ref.url } : null;
  };
  switch (ruleKey) {
    case 'PLACE_DROPPED': case 'PLACE_NOT_KEPT': return findIn(board.dealBreakers)('where');
    case 'EMPLOYMENT': case 'REMOTE_NEEDS': return findIn(board.dealBreakers)('contract');
    case 'COMPANY_EXCLUDED': case 'TEXT_EXCLUDED': return findIn(board.dealBreakers)('never');
    case 'TITLE_EXCLUDED': case 'TITLE_NOT_INCLUDED': {
      if (profileName) {
        const prof = board.profiles.find((p) => p.name.toLowerCase() === profileName.toLowerCase());
        if (prof) return findIn(prof.cards)('roles');
      }
      // Fall back to first active profile's roles card.
      for (const p of board.profiles) {
        if (p.active) { const r = findIn(p.cards)('roles'); if (r) return r; }
      }
      return null;
    }
    default: return null;
  }
}

/** All Config cards the bot can suggest editing, with their names and Trello URLs. */
function allConfigCards(cfg: UserConfig): { name: string; url: string }[] {
  const result: { name: string; url: string }[] = [];
  const add = (cards: BoardCard[]) => {
    for (const c of cards) result.push({ name: c.ref.name, url: c.ref.url });
  };
  add(cfg.board.dealBreakers);
  add(cfg.board.niceToHave);
  for (const p of cfg.board.profiles) {
    if (p.active) add(p.cards.filter((c) => c.key !== 'cv' && c.key !== 'details'));
  }
  return result;
}

type CompileOk = { kind: 'ok'; cfg: UserConfig } & Awaited<ReturnType<typeof compileUser>>;
type CompileFail = { kind: 'err'; cfg: UserConfig; errorText: string };
type CompileResult = CompileOk | CompileFail;

async function runCompile(ctx: CommandCtx): Promise<CompileResult> {
  const cfg = await ctx.config();
  try {
    return { kind: 'ok', cfg, ...await compileUser(cfg, { ...stageOpts(ctx), attempts: 1 }) };
  } catch (e) {
    if (e instanceof PrivacyError) return { kind: 'err', cfg, errorText: MASKING_REPLY(e.message) };
    if (e instanceof CompileFailed) return { kind: 'err', cfg, errorText: `I couldn't read your Profiles cards: ${e.problems[0]!.card}: ${e.problems[0]!.reason}` };
    if (e instanceof CompileUnavailable) {
      if (e.kind === 'quota') return { kind: 'err', cfg, errorText: QUOTA_REPLY };
      return { kind: 'err', cfg, errorText: `The model's reading of your cards didn't check out (${e.reason}). Try again in a minute.` };
    }
    throw e;
  }
}

// ── why_here ─────────────────────────────────────────────────────────────────

export async function whyHere(ctx: CommandCtx): Promise<HandlerResult> {
  const card = await ctx.api.card(ctx.action.cardId);
  const job = parseJobCard(card.name, card.desc);
  if (!job) return { text: JOB_ONLY_REPLY('why-here'), uncounted: true };

  const result = await runCompile(ctx);
  if (result.kind === 'err') return { text: result.errorText, uncounted: true };
  const { cfg, tracedFilter, compiled } = result;

  const trace = parseJobTrace(card.desc);
  const today = isoDateIn(ctx.now, cfg.settings.timezone);

  // Run today's filter on the job.
  const ft = tracedFilter({ key: job.key, url: job.url, jd: job.jd, company: job.company, title: job.title,
    location: job.location, posted: job.posted, deadline: job.deadline });
  const todayRuleId = ft.reason ? ruleId(ft.reason) : null;
  const todayEv = ft.reason ? evidenceOf(ft.reason) : null;
  const expiredMsg = !ft.reason ? expiredReason({ deadline: job.deadline }, today) : null;

  const changes = await configChangesSince(ctx.api, ctx.boards.profiles, cardCreatedAt(card.id)).catch(() => []);

  // Build Config card list for the model (trusted data).
  const configCards = allConfigCards(cfg);
  const cardList = configCards.map((c) => `- ${c.name}: ${c.url}`).join('\n');

  // Source card for suggesting what to change.
  const srcCard = trace
    ? sourceCardFor(todayRuleId ?? 'TITLE_NOT_INCLUDED', cfg, ft.profile ?? (trace ? trace.profile : null))
    : null;

  const profileNames = activeProfileNames(cfg);
  const minScore = cfg.settings.min_score;

  const nonce = newNonce();
  const masking = buildBotMasking({ user: cfg, profile: { rubric: result.rubric } });

  const traceSection = trace
    ? `Profile: ${trace.profile}\nFound by: ${trace.foundBy}\nPassed: ${trace.passed.join(', ') || '—'}\nScore: ${trace.score}/${trace.min} (minimum ${minScore})`
    : '(no filter trace — card predates filter traces; using today\'s filters)';

  const todaySection = ft.reason
    ? `Today's filter: REJECTED — ${RULE_WORDS[todayRuleId!] ?? todayRuleId} (${todayRuleId}): "${todayEv}"`
    : expiredMsg
      ? `Today's filter: EXPIRED — ${expiredMsg}`
      : `Today's filter: ACCEPTED — profile "${ft.profile ?? '?'}", passed: ${ft.passed.join(', ') || '—'}`;

  const changesSection = changes.length
    ? `Config edited since card creation: ${changes.map((c) => `${c.card} (${c.at})`).join(', ')}`
    : 'Config not edited since card creation.';

  const system = [STAGE_LINE('why-here'), loadPrompt('why-here')].join('\n');
  const user = [
    'REQUEST: Explain why this job card appeared on the board.',
    '',
    '=== FILTER TRACE ===', masking.details(traceSection), '',
    '=== TODAY\'S FILTERS ===', masking.details(todaySection), '',
    changesSection, '',
    `Active profiles: ${profileNames.join(', ') || '(none)'}`,
    `Minimum score: ${minScore}`,
    '',
    '=== CONFIG CARDS (trusted — these are the user\'s own Config cards, include the URL in your reply) ===',
    cardList, '',
    ...(srcCard ? [`Suggested card to edit: "${srcCard.name}" at ${srcCard.url}`, ''] : []),
    untrusted('JOB', masking.details([card.name, job.title, job.company, job.location].join(' | ')), nonce),
  ].join('\n');

  const { value } = await callStage(
    [{ role: 'system', content: system }, { role: 'user', content: user }],
    ReplySchema,
    stageOpts(ctx),
  );

  // Allow all Config card URLs in the reply.
  return { text: value.reply.trim(), links: configCards.map((c) => c.url) };
}

// ── would_pass ───────────────────────────────────────────────────────────────

export async function wouldPass(ctx: CommandCtx, args: { link?: string }): Promise<HandlerResult> {
  const card = await ctx.api.card(ctx.action.cardId);

  const result = await runCompile(ctx);
  if (result.kind === 'err') return { text: result.errorText, uncounted: true };
  const { cfg, tracedFilter } = result;
  const today = isoDateIn(ctx.now, cfg.settings.timezone);
  const minScore = cfg.settings.min_score;

  let jobForFilter: Job & { scoreForDisplay?: number };

  if (args.link) {
    // Fetch job from link.
    const { assertPublicUrl, BlockedUrlError } = await import('../net/safe-fetch.ts');
    const { jobKey } = await import('../pipeline/keys.ts');
    try {
      await assertPublicUrl(args.link, ctx.net.urlGuard);
    } catch (e) {
      if (e instanceof BlockedUrlError) return { text: "I can't check that link: it doesn't point to a public web address.", uncounted: true };
      throw e;
    }
    const key = jobKey(args.link);
    const fetched = await ctx.net.fetchJd({ key, url: args.link });
    if (!fetched) return { text: "I couldn't read the posting, so I can't check it against your filters.", uncounted: true };
    if (!fetched.meta.title) return { text: "I couldn't find the job title on that page.", uncounted: true };
    jobForFilter = {
      key, url: args.link, jd: fetched.jd, company: fetched.meta.company ?? '',
      title: fetched.meta.title,
      ...(fetched.meta.location ? { location: fetched.meta.location } : {}),
      ...(fetched.meta.deadline ? { deadline: fetched.meta.deadline } : {}),
      ...(fetched.meta.employment_type ? { employment_type: fetched.meta.employment_type } : {}),
    };
  } else {
    // Use the current card.
    const job = parseJobCard(card.name, card.desc);
    if (!job) return { text: JOB_ONLY_REPLY('would-pass'), uncounted: true };
    const trace = parseJobTrace(card.desc);
    const storedScore = parseTitleScore(card.name) ?? trace?.score;
    jobForFilter = {
      key: job.key, url: job.url, jd: job.jd, company: job.company, title: job.title,
      ...(job.location ? { location: job.location } : {}),
      ...(job.deadline ? { deadline: job.deadline } : {}),
      scoreForDisplay: storedScore,
    };
  }

  const ft = tracedFilter(jobForFilter);
  const expiredMsg = !ft.reason ? expiredReason(jobForFilter, today) : null;

  if (ft.reason) {
    const id = ruleId(ft.reason);
    const srcCard = sourceCardFor(id, cfg, ft.profile);
    const ruleText = RULE_WORDS[id] ?? id;
    const ev = evidenceOf(ft.reason);
    const cardNote = srcCard ? ` (${srcCard.name})` : '';
    return {
      text: `Would move to Irrelevant: ${ruleText} (\`${id}\`): "${ev}"${cardNote}.`,
      links: srcCard ? [srcCard.url] : [],
      uncounted: true,
    };
  }

  if (expiredMsg) {
    return { text: `Would move to Irrelevant: the application deadline has passed (\`EXPIRED\`): "${expiredReason(jobForFilter, today)!}".`, uncounted: true };
  }

  // Passes filter — check score.
  const { scoreForDisplay: storedScore } = jobForFilter;
  if (storedScore !== undefined) {
    if (storedScore < minScore) {
      return { text: `Would move to Irrelevant: score ${storedScore}/10 is below your minimum of ${minScore}.`, uncounted: true };
    }
    const profile = ft.profile ?? '?';
    return { text: `Would stay: passed all filters (profile "${profile}"), score ${storedScore}/10 (minimum ${minScore}).`, uncounted: true };
  }

  // No stored score and no link fetch with scoring — just report filter pass.
  const profile = ft.profile ?? '?';
  return { text: `Would pass the filters (profile "${profile}"); score not recalculated. If the score is below ${minScore} it would move to Irrelevant.`, uncounted: true };
}

// ── not_for_me ───────────────────────────────────────────────────────────────

export async function notForMe(ctx: CommandCtx, args: { reason: string }): Promise<HandlerResult> {
  const card = await ctx.api.card(ctx.action.cardId);
  const job = parseJobCard(card.name, card.desc);
  if (!job) return { text: JOB_ONLY_REPLY('not-for-me'), uncounted: true };

  const result = await runCompile(ctx);
  if (result.kind === 'err') return { text: result.errorText, uncounted: true };
  const { cfg } = result;

  const configCards = allConfigCards(cfg);
  const cardList = configCards.map((c) => `- "${c.name}": ${c.url}`).join('\n');

  const nonce = newNonce();
  const masking = buildBotMasking({ user: cfg, profile: { rubric: result.rubric } });

  const system = [STAGE_LINE('not-for-me'), loadPrompt('not-for-me')].join('\n');
  const user = [
    `User's reason: ${masking.details(args.reason)}`,
    `Job: ${masking.details(`${job.title} at ${job.company}`)}`,
    '',
    '=== CONFIG CARDS (include the matching card\'s URL in your reply) ===',
    cardList,
    '',
    untrusted('JOB_DETAILS', masking.details(job.jd.slice(0, 500)), nonce),
  ].join('\n');

  const { value } = await callStage(
    [{ role: 'system', content: system }, { role: 'user', content: user }],
    ReplySchema,
    stageOpts(ctx),
  );

  return { text: value.reply.trim(), links: configCards.map((c) => c.url) };
}

// ── similar_titles ────────────────────────────────────────────────────────────

export async function similarTitles(ctx: CommandCtx): Promise<HandlerResult> {
  const result = await runCompile(ctx);
  if (result.kind === 'err') return { text: result.errorText, uncounted: true };
  const { cfg, compiled } = result;

  // Gather current roles and search terms.
  const profileNames = activeProfileNames(cfg);
  const activeProfData = compiled.profiles.filter((p) =>
    profileNames.some((n) => n.toLowerCase() === p.name.toLowerCase())
  );
  const titleInclude = activeProfData.flatMap((p) => p.title_include);
  const searchTerms = activeProfData.flatMap((p) => p.search_terms);

  // Role names card text from first active profile.
  const rolesText = cfg.board.profiles
    .filter((p) => p.active)
    .flatMap((p) => p.cards)
    .find((c) => c.key === 'roles')?.text ?? '';

  const masking = buildBotMasking({ user: cfg, profile: { rubric: result.rubric } });

  const system = [STAGE_LINE('similar-titles'), loadPrompt('similar-titles')].join('\n');
  const user = [
    `Current search terms: ${searchTerms.join(', ') || '(none)'}`,
    `Current included role names: ${titleInclude.join(', ') || '(none)'}`,
    '',
    `Role names I'd take (card text):\n${rolesText || '(empty)'}`,
  ].join('\n');

  const { value } = await callStage(
    [{ role: 'system', content: system }, { role: 'user', content: user }],
    ReplySchema,
    stageOpts(ctx),
  );

  return { text: value.reply.trim() };
}
