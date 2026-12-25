// Free text goes to the router, which may only answer or pick one catalogued action. Whatever it picks, the handler runs at once.
import { CATALOGUE, REPLY_MAX, RouterOutputSchema } from './catalogue.ts';
import type { RouterOutput } from './catalogue.ts';
import { loadCardContext } from './context.ts';
import { HANDLERS } from './handlers.ts';
import type { CommandCtx, HandlerResult } from './handlers.ts';
import { routerMessages } from './prompt.ts';
import { linksIn } from './reply.ts';
import type { RouterInput, FilterContext } from './prompt.ts';
import { MASKING_REPLY, StageOutputInvalid, TIMEOUT_REPLY, callStage, stageErrorReply } from './stages/call.ts';
import { llmConfig } from '../pipeline/llm.ts';
import type { CallOpts, LlmConfig } from '../pipeline/llm.ts';
import { PrivacyError, buildBotMasking } from '../privacy.ts';
import { botRubric, activeProfileNames } from '../run/profiles.ts';
import { commandText } from './command.ts';
import type { Trigger } from './command.ts';

const QUESTION_STARTERS = new Set([
  'what', 'why', 'when', 'where', 'who', 'which', 'how',
  'would', 'will', 'could', 'can', 'should',
  'does', 'do', 'did', 'is', 'are', 'was', 'were', 'has', 'have',
]);

/** A request is a question when it contains '?' or its first word is an interrogative or auxiliary verb. */
export function isQuestion(request: string): boolean {
  if (request.includes('?')) return true;
  const first = /^\s*(\S+)/.exec(request)?.[1]?.toLowerCase().replace(/[^a-z]/g, '');
  return first !== undefined && QUESTION_STARTERS.has(first);
}

export const SORRY_REPLY = (): string => {
  const verbs = CATALOGUE.filter((s) => HANDLERS[s.id]).map((s) => s.verbs[0]);
  return [
    "Sorry, I couldn't work that out. Try asking in your own words, for example:",
    '"why does this job match me?" — "what should I change in my CV?" — "is this posting still open?"',
    `Or use a command: ${verbs.join(', ')}.`,
  ].join('\n');
};

export async function route(
  input: RouterInput,
  o: { llm: LlmConfig; call?: CallOpts; signal?: AbortSignal; log?: (s: string) => void },
): Promise<RouterOutput> {
  return (await callStage(routerMessages(input), RouterOutputSchema, o)).value;
}

/** What the comment gets: the reply, or a handler's result when the router picked an action. */
export async function handleFreeText(ctx: CommandCtx, t: Trigger): Promise<HandlerResult> {
  const request = commandText(ctx.action.text, t);
  const cc = await loadCardContext(ctx.api, ctx.boards, ctx.action, ctx.me.id, ctx.comments);

  const cfg = await ctx.config();
  let out: RouterOutput;
  try {
    // For job cards, include the filter trace and profile summary (from already-loaded data only — no extra LLM call).
    let filterCtx: FilterContext | undefined;
    if (cc.job) {
      filterCtx = {
        trace: cc.trace,
        activeProfiles: activeProfileNames(cfg),
        minScore: cfg.settings.min_score,
      };
    }
    const input: RouterInput = { request, ctx: cc, masking: buildBotMasking({ user: cfg, profile: { rubric: botRubric(cfg) } }), ...(filterCtx ? { filterCtx } : {}) };
    out = await route(input, { llm: llmConfig(ctx.env, ctx.settings), signal: ctx.signal, log: ctx.log, ...(ctx.call ? { call: ctx.call } : {}) });
  } catch (e) {
    // Masking runs before the model call, and the call itself never throws a PrivacyError.
    if (e instanceof PrivacyError) return { text: MASKING_REPLY(e.message), uncounted: true };
    if (e instanceof StageOutputInvalid) {
      ctx.log(`router output invalid on ${ctx.action.id}: ${e.message}`);
      // Both attempts gave prose: use it as a plain answer (no action, goes through the same sanitisation path).
      if (e.prose) return { text: e.prose.slice(0, REPLY_MAX) };
      return { text: SORRY_REPLY() };
    }
    return { text: stageErrorReply(e, ctx.log) };
  }

  const { action } = out;
  if (!action) return { text: out.reply.trim() || SORRY_REPLY() };
  const spec = CATALOGUE.find((s) => s.id === action.id)!;
  ctx.log(`router picked ${spec.id} on ${ctx.action.id}`);

  // Side-effect actions (start_run, refresh_board, refilter_column) only run when the user's own words ask for them.
  // Planted job text that talks the gullible model into picking one is refused with a shortcut hint.
  // Questions are always refused — "would this card stay if I refilter?" is not a refilter command.
  if (spec.covers && (!spec.covers.test(request) || isQuestion(request))) {
    ctx.log(`router covers mismatch on ${ctx.action.id}: ${spec.id}`);
    return { text: `To do that, write \`${t.keyword} ${spec.verbs[0]!}\`.` };
  }

  // A link the router passes on must be one the user wrote: a link planted in card text or an earlier reply can't
  // make the bot fetch it.
  const args = action.args as { link?: unknown };
  const foreignLink = typeof args.link === 'string' && !linksIn(request).includes(args.link);
  if (foreignLink) {
    ctx.log(`router link not in the request on ${ctx.action.id}`);
    return { text: SORRY_REPLY() };
  }

  const handler = HANDLERS[spec.id];
  if (!handler) return { text: `\`${spec.verbs[0]}\` isn't available yet.` };
  if (ctx.signal.aborted) return { text: TIMEOUT_REPLY };
  try {
    // The router call already counts, so a handler's `uncounted` doesn't apply here: it only keeps the class `model`.
    const { text, links, refilter } = await handler(ctx, action.args);
    return { text, ...(links ? { links } : {}), ...(refilter ? { refilter } : {}) };
  } catch (e) {
    if (ctx.signal.aborted) return { text: TIMEOUT_REPLY };
    ctx.log(`handler ${spec.id} failed on ${ctx.action.id}: ${(e instanceof Error ? `${e.name}: ${e.message}` : String(e)).split('\n')[0]}`);
    return { text: `Sorry, ${spec.verbs[0]} failed. The service log has details.` };
  }
}
