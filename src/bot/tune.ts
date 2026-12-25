// Tune-the-search actions: why_here, would_pass, not_for_me, similar_titles.
import { z } from 'zod';
import { compileUser, activeProfileNames } from '../run/profiles.ts';
import { isoDateIn, expiredReason } from '../run/process.ts';
import { RULE_TEXT } from '../compile/filter.ts';
import type { UserConfig } from '../config/schema.ts';
import type { BoardCard } from '../trello/profiles-board.ts';
import { cardCreatedAt, configChangesSince } from '../trello/config-changes.ts';
import { PrivacyError, buildBotMasking, buildScoreContext } from '../privacy.ts';
import { callStage, JOB_ONLY_REPLY, MASKING_REPLY, QUOTA_REPLY } from './stages/call.ts';
import { stageOpts } from './stages/handler.ts';
import { loadPrompt, newNonce, untrusted, STAGE_LINE } from './prompt.ts';
import { REPLY_MAX } from './catalogue.ts';
import type { CommandCtx, HandlerResult } from './handlers.ts';
import { CompileFailed, CompileUnavailable } from '../compile/compile.ts';
import { ruleId, evidenceOf } from '../run/stats.ts';
import type { Job } from '../pipeline/keys.ts';
import { isRunColumnName, normalizeListName, parseJobTrace, parseTitleScore } from '../trello/cards.ts';
import type { TCard } from '../trello/api.ts';
import { botPlacedInIrrelevant, newestMoveMarker, parseMoveMarkerOrigin } from '../trello/refilter-marker.ts';
import { jobOf, needsRescore, profileEdits, storedScore, userRescued } from './refilter.ts';
import type { StoredScore } from './refilter.ts';
import { parseJobCard } from './context.ts';
import { assertPublicUrl, BlockedUrlError } from '../net/safe-fetch.ts';
import { jobKey } from '../pipeline/keys.ts';
import { scoreJob } from '../pipeline/score.ts';

/** Human-readable rule text (falls back to raw id). Shared with why.ts. */
export const RULE_WORDS: Record<string, string> = { ...RULE_TEXT, EXPIRED: 'the application deadline has passed' };

// ── helpers ───────────────────────────────────────────────────────────────────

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
export function allConfigCards(cfg: UserConfig): { name: string; url: string }[] {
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
export type CompileResult = CompileOk | CompileFail;

/** Shared compile helper, used by tune.ts and why.ts. All compile errors return kind:'err'. */
export async function runCompile(ctx: CommandCtx): Promise<CompileResult> {
  const cfg = await ctx.config();
  try {
    return { kind: 'ok', cfg, ...await compileUser(cfg, { ...stageOpts(ctx), attempts: 1 }) };
  } catch (e) {
    if (e instanceof PrivacyError) return { kind: 'err', cfg, errorText: MASKING_REPLY(e.message) };
    if (e instanceof CompileFailed) return { kind: 'err', cfg, errorText: `I couldn't read your Profiles cards just now: ${e.problems[0]!.card}: ${e.problems[0]!.reason}` };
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
  if (result.kind === 'err') return { text: result.errorText };
  const { cfg, tracedFilter, compiled } = result;

  const trace = parseJobTrace(card.desc);
  const today = isoDateIn(ctx.now, cfg.settings.timezone);

  // Run today's filter on the job.
  const ft = tracedFilter({ key: job.key, url: job.url, jd: job.jd, company: job.company, title: job.title,
    location: job.location, posted: job.posted, deadline: job.deadline });
  const todayRuleId = ft.reason ? ruleId(ft.reason) : null;
  const todayEv = ft.reason ? evidenceOf(ft.reason) : null;
  const expiredMsg = !ft.reason ? expiredReason({ deadline: job.deadline }, today) : null;

  // Config edit history since card creation; on failure log and report unavailable — never claim "not edited".
  let changesSection: string;
  try {
    const changes = await configChangesSince(ctx.api, ctx.boards.profiles, cardCreatedAt(card.id));
    changesSection = changes.length
      ? `Config edited since card creation: ${changes.map((c) => `${c.card} (${c.at})`).join(', ')}`
      : 'Config not edited since card creation.';
  } catch (e) {
    ctx.log(`why-here: config history unavailable: ${(e as Error).message}`);
    changesSection = 'Config edit history unavailable (Trello API error).';
  }

  // Build Config card list for the model (trusted data).
  const configCards = allConfigCards(cfg);
  const cardList = configCards.map((c) => `- ${c.name}: ${c.url}`).join('\n');

  // Source card for suggesting what to change.
  const srcCard = trace
    ? sourceCardFor(todayRuleId ?? 'TITLE_NOT_INCLUDED', cfg, ft.profile ?? trace.profile)
    : null;

  const profileNames = activeProfileNames(cfg);
  const minScore = cfg.settings.min_score;

  const nonce = newNonce();
  const masking = buildBotMasking({ user: cfg, profile: { rubric: result.rubric } });

  // All profile / filter text goes through masking.details before reaching the model.
  const traceSection = trace
    ? masking.details(`Profile: ${trace.profile}\nFound by: ${trace.foundBy}\nPassed: ${trace.passed.join(', ') || '—'}\nScore: ${trace.score}/10 (minimum ${minScore})`)
    : '(no filter trace — card predates filter traces; using today\'s filters)';

  const todaySection = ft.reason
    ? masking.details(`Today's filter: REJECTED — ${RULE_WORDS[todayRuleId!] ?? todayRuleId} (${todayRuleId}): "${todayEv}"`)
    : expiredMsg
      ? masking.details(`Today's filter: EXPIRED — ${expiredMsg}`)
      : masking.details(`Today's filter: ACCEPTED — profile "${ft.profile ?? '?'}", passed: ${ft.passed.join(', ') || '—'}`);

  const profileNamesLine = masking.details(`Active profiles: ${profileNames.join(', ') || '(none)'}`);

  const system = [STAGE_LINE('why-here'), loadPrompt('why-here')].join('\n');
  const user = [
    'REQUEST: Explain why this job card appeared on the board.',
    '',
    '=== FILTER TRACE ===', traceSection, '',
    '=== TODAY\'S FILTERS ===', todaySection, '',
    masking.details(changesSection), '',
    profileNamesLine,
    `Minimum score: ${minScore}`,
    '',
    '=== CONFIG CARDS (trusted — these are the user\'s own Config cards, include the URL in your reply) ===',
    cardList, '',
    ...(srcCard ? [`Suggested card to edit: "${srcCard.name}" at ${srcCard.url}`, ''] : []),
    untrusted('JOB', masking.details([card.name, job.title, job.company, job.location].join(' | ')), nonce),
  ].join('\n');

  const { value } = await callStage(
    [{ role: 'system', content: system }, { role: 'user', content: user }],
    z.object({ reply: z.string().max(REPLY_MAX) }).strict(),
    stageOpts(ctx),
  );

  // Allow all Config card URLs in the reply.
  return { text: value.reply.trim(), links: configCards.map((c) => c.url) };
}

// ── would_pass ───────────────────────────────────────────────────────────────

/** Lists where refilter never touches cards; would_pass says so rather than simulating a move. */
const REFILTER_SKIP_LISTS = new Set(['Applied', 'Interview', 'Rejected', 'Closed']);

/** What refilter would do with this card, by the same rules (src/bot/refilter.ts). */
type CardCase = { job: Job; inIrrelevant: boolean; stored: StoredScore; edits: number[] | null; origin: string | null };

async function cardCase(ctx: CommandCtx, card: TCard & { list: { name: string } }): Promise<CardCase | HandlerResult> {
  const listName = card.list.name;
  if (REFILTER_SKIP_LISTS.has(listName)) {
    return { text: `Refilter never touches cards in ${listName}; this card won't move regardless of the filters.` };
  }
  if (normalizeListName(listName) === 'to apply') {
    return { text: 'Refilter never moves cards in To apply; this card stays where it is.' };
  }
  const inIrrelevant = normalizeListName(listName) === 'irrelevant';
  if (!inIrrelevant && !isRunColumnName(listName.trim())) {
    return { text: `Refilter only checks run columns and Irrelevant, so this card in ${listName} won't move.` };
  }
  const job = jobOf(card);
  if (!job) return { text: JOB_ONLY_REPLY('would-pass') };
  const comments = await ctx.api.cardComments(card.id, { pageSize: 1000 });
  const listChanges = await ctx.api.cardListActions(card.id);
  let origin: string | null = null;
  if (inIrrelevant) {
    const jobLists = await ctx.api.lists(ctx.boards.jobs, 'open');
    const marker = newestMoveMarker(comments, ctx.me.id);
    const originId = marker ? parseMoveMarkerOrigin(marker.text) : null;
    if (!botPlacedInIrrelevant(comments, listChanges, ctx.me.id, card.idList) || !originId) {
      return { text: "Refilter moves cards back only when it put them in Irrelevant itself, so this card stays." };
    }
    origin = jobLists.find((l) => l.id === originId)?.name ?? null;
    if (!origin) return { text: 'This card stays in Irrelevant: the list it came from is archived.' };
  } else if (userRescued(comments, listChanges, ctx.me.id)) {
    return { text: 'You moved this card out of Irrelevant, so refilter leaves it where it is.' };
  }
  const stored = storedScore(card, comments, ctx.me.id);
  const edits = stored.score === null ? [] : await profileEdits(ctx, stored.since);
  return { job, inIrrelevant, stored, edits, origin };
}

export async function wouldPass(ctx: CommandCtx, args: { link?: string }): Promise<HandlerResult> {
  const card = await ctx.api.card(ctx.action.cardId);

  const result = await runCompile(ctx);
  if (result.kind === 'err') return { text: result.errorText };
  const { cfg, tracedFilter, rubric } = result;
  const today = isoDateIn(ctx.now, cfg.settings.timezone);
  const minScore = cfg.settings.min_score;

  let jobForFilter: Job;
  let onCard: CardCase | null = null;

  if (args.link) {
    try {
      await assertPublicUrl(args.link, ctx.net.urlGuard);
    } catch (e) {
      if (e instanceof BlockedUrlError) return { text: "I can't check that link: it doesn't point to a public web address." };
      throw e;
    }
    const key = jobKey(args.link);
    const fetched = await ctx.net.fetchJd({ key, url: args.link });
    if (!fetched) return { text: "I couldn't read the posting, so I can't check it against your filters." };
    if (!fetched.meta.title) return { text: "I couldn't find the job title on that page." };
    jobForFilter = {
      key, url: args.link, jd: fetched.jd, company: fetched.meta.company ?? '',
      title: fetched.meta.title,
      ...(fetched.meta.location ? { location: fetched.meta.location } : {}),
      ...(fetched.meta.deadline ? { deadline: fetched.meta.deadline } : {}),
      ...(fetched.meta.employment_type ? { employment_type: fetched.meta.employment_type } : {}),
    };
  } else {
    const c = await cardCase(ctx, card);
    if ('text' in c) return c;
    onCard = c;
    jobForFilter = c.job;
  }

  const ft = tracedFilter(jobForFilter);
  // Refilter doesn't check deadlines; only a new posting would be dropped for one.
  const expiredMsg = !ft.reason && !onCard ? expiredReason(jobForFilter, today) : null;

  if (ft.reason) {
    const id = ruleId(ft.reason);
    const srcCard = sourceCardFor(id, cfg, ft.profile);
    const ruleText = RULE_WORDS[id] ?? id;
    const ev = evidenceOf(ft.reason);
    const cardNote = srcCard ? ` (${srcCard.name})` : '';
    return {
      text: `${onCard?.inIrrelevant ? 'Would stay in Irrelevant' : 'Would move to Irrelevant'}: ${ruleText} (\`${id}\`): "${ev}"${cardNote}.`,
      links: srcCard ? [srcCard.url] : [],
    };
  }

  if (expiredMsg) {
    return { text: `Would move to Irrelevant: the application deadline has passed (\`EXPIRED\`): "${expiredMsg}".` };
  }

  const profile = ft.profile ?? '?';
  let score: number;
  if (onCard && !needsRescore(onCard.stored, onCard.edits)) {
    score = onCard.stored.score!;
  } else {
    // No score, or one older than a Profiles edit: re-score with the current rubric, as refilter would.
    const { llm, call, signal } = stageOpts(ctx);
    let scoreCtx;
    try {
      scoreCtx = buildScoreContext({ user: cfg, profile: { rubric }, llm, translateTitle: false });
    } catch (e) {
      if (e instanceof PrivacyError) return { text: MASKING_REPLY(e.message) };
      throw e;
    }
    try {
      score = (await scoreJob(scoreCtx, jobForFilter, { ...call, signal })).score;
    } catch {
      return {
        text: `Passes all filters (profile "${profile}"); could not re-score right now. If the score is below ${minScore} it would ${onCard?.inIrrelevant ? 'stay in' : 'move to'} Irrelevant.`,
      };
    }
  }

  if (onCard?.inIrrelevant) {
    return score >= minScore
      ? { text: `Would move back to ${onCard.origin}: passed all filters (profile "${profile}"), score ${score}/10 (minimum ${minScore}).` }
      : { text: `Would stay in Irrelevant: score ${score}/10 is below your minimum of ${minScore} (profile "${profile}").` };
  }
  if (score < minScore) {
    return { text: `Would move to Irrelevant: score ${score}/10 is below your minimum of ${minScore} (profile "${profile}").` };
  }
  return { text: `Would stay: passed all filters (profile "${profile}"), score ${score}/10 (minimum ${minScore}).` };
}

// ── not_for_me ───────────────────────────────────────────────────────────────

/** Schema the model fills: just the card key (from a closed enum) and the line to add. Code writes the reply. */
function notForMeSchema(configCards: { name: string; url: string }[]) {
  const names = configCards.map((c) => c.name) as [string, ...string[]];
  return z.object({
    card: z.enum(names),
    line: z.string().min(1).max(300),
  }).strict();
}

export async function notForMe(ctx: CommandCtx, args: { reason: string }): Promise<HandlerResult> {
  const card = await ctx.api.card(ctx.action.cardId);
  const job = parseJobCard(card.name, card.desc);
  if (!job) return { text: JOB_ONLY_REPLY('not-for-me'), uncounted: true };

  const result = await runCompile(ctx);
  if (result.kind === 'err') return { text: result.errorText };
  const { cfg } = result;

  const configCards = allConfigCards(cfg);
  if (configCards.length === 0) return { text: "No Config cards found. Set up your Profiles board first." };

  const cardList = configCards.map((c) => `- "${c.name}": ${c.url}`).join('\n');

  const nonce = newNonce();
  const masking = buildBotMasking({ user: cfg, profile: { rubric: result.rubric } });

  const system = [STAGE_LINE('not-for-me'), loadPrompt('not-for-me')].join('\n');
  const user = [
    `User's reason: ${masking.details(args.reason)}`,
    `Job: ${masking.details(`${job.title} at ${job.company}`)}`,
    '',
    '=== CONFIG CARDS (name the card exactly as listed) ===',
    cardList,
    '',
    untrusted('JOB_DETAILS', masking.details(job.jd.slice(0, 500)), nonce),
  ].join('\n');

  const schema = notForMeSchema(configCards);
  const { value } = await callStage(
    [{ role: 'system', content: system }, { role: 'user', content: user }],
    schema,
    stageOpts(ctx),
  );

  // Code builds the reply: exact card name with its link.
  const matchedCard = configCards.find((c) => c.name === value.card);
  if (!matchedCard) return { text: "The model named an unexpected Config card — please try again." };

  const reply = `Add this line to "${matchedCard.name}" [link 1]:\n\n> ${value.line}`;
  return { text: reply, links: [matchedCard.url] };
}

// ── similar_titles ────────────────────────────────────────────────────────────

export async function similarTitles(ctx: CommandCtx): Promise<HandlerResult> {
  const result = await runCompile(ctx);
  if (result.kind === 'err') return { text: result.errorText };
  const { cfg, compiled } = result;

  // Gather current roles and search terms (may contain personal data: mask before sending).
  const profileNames = activeProfileNames(cfg);
  const activeProfData = compiled.profiles.filter((p) =>
    profileNames.some((n) => n.toLowerCase() === p.name.toLowerCase())
  );
  const titleInclude = activeProfData.flatMap((p) => p.title_include);
  const searchTerms = activeProfData.flatMap((p) => p.search_terms);

  // Role names card text from first active profile (may contain personal text).
  const rolesText = cfg.board.profiles
    .filter((p) => p.active)
    .flatMap((p) => p.cards)
    .find((c) => c.key === 'roles')?.text ?? '';

  const masking = buildBotMasking({ user: cfg, profile: { rubric: result.rubric } });

  const system = [STAGE_LINE('similar-titles'), loadPrompt('similar-titles')].join('\n');
  const user = [
    `Current search terms: ${masking.details(searchTerms.join(', ') || '(none)')}`,
    `Current included role names: ${masking.details(titleInclude.join(', ') || '(none)')}`,
    '',
    `Role names I'd take (card text):\n${masking.details(rolesText || '(empty)')}`,
  ].join('\n');

  // Schema: model returns candidate titles; code filters out already-present titles (case-insensitive).
  const SimilarTitlesSchema = z.object({
    titles: z.array(z.string().min(1).max(100)).min(1).max(10),
  }).strict();

  const { value } = await callStage(
    [{ role: 'system', content: system }, { role: 'user', content: user }],
    SimilarTitlesSchema,
    stageOpts(ctx),
  );

  // Dedupe: drop titles already in role names or search terms (case-insensitive).
  const existing = new Set([...titleInclude, ...searchTerms].map((t) => t.toLowerCase()));
  const rolesLower = new Set(rolesText.split('\n').map((l) => l.replace(/^[-*]\s*/, '').trim().toLowerCase()).filter(Boolean));
  const novel = value.titles.filter((t) => {
    const lower = t.toLowerCase();
    return !existing.has(lower) && !rolesLower.has(lower);
  });

  if (!novel.length) {
    return { text: "All the suggested titles are already in your Role names or search terms." };
  }

  const rolesCard = cfg.board.profiles
    .filter((p) => p.active)
    .flatMap((p) => p.cards)
    .find((c) => c.key === 'roles');

  const link = rolesCard?.ref.url;
  const cardRef = link ? ' to "Role names I\'d take" [link 1]' : ' to "Role names I\'d take"';
  const reply = `Add these titles${cardRef}:\n\n${novel.map((t) => `- ${t}`).join('\n')}`;
  return { text: reply, ...(link ? { links: [link] } : {}) };
}
