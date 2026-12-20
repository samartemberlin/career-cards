// One model call per bot stage, retried once on a bad answer. The retry is safe: the
// second answer is checked against the same schema, and code decides what runs next.
import type { z } from 'zod';
import { QuotaExhausted, callLLM } from '../../pipeline/llm.ts';
import type { CallOpts, LlmConfig, Message, Usage } from '../../pipeline/llm.ts';
import { PrivacyError } from '../../privacy.ts';

export class StageOutputInvalid extends Error {
  /** Set when both attempts gave prose with no `{` at all; unset on a schema failure against a real object. */
  prose?: string;
  /** True when the answer contained no `{`, distinguishing pure prose from malformed JSON. */
  noJson: boolean;
  constructor(message: string, opts: { noJson?: boolean } = {}) {
    super(message);
    this.name = 'StageOutputInvalid';
    this.noJson = opts.noJson ?? false;
  }
}

export const QUOTA_REPLY = 'No AI provider is available right now (quota or outage). Try again later.';
export const MASKING_REPLY = (message: string): string =>
  `Masking failed, so nothing was sent to a model: ${message}. Check the Personal details card.`;
export const JOB_ONLY_REPLY = (verb: string): string => `\`${verb}\` works on job cards only.`;
// Model strings are rendered one line each, so they can't fake a line the code writes.
export const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

const INVALID_REPLY = "Sorry, the model's answer didn't check out. Try again.";
export const TIMEOUT_REPLY = 'Sorry, that took too long.';
const ERROR_REPLY = 'Sorry, something went wrong.';

/**
 * The JSON object in a model answer: the whole text, else the outermost `{…}`, after a code fence is removed.
 * Whole text that is valid JSON but not an object (an array, say) is rejected, not searched.
 */
export function parseJsonObject(text: string): unknown {
  const t = text.trim().replace(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i, '$1').trim();
  const isObject = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const tryParse = (s: string): { v: unknown } | null => { try { return { v: JSON.parse(s) }; } catch { return null; } };
  const whole = tryParse(t);
  if (whole) {
    if (isObject(whole.v)) return whole.v;
    throw new StageOutputInvalid('the answer is JSON but not an object');
  }
  const start = t.indexOf('{');
  if (start < 0) throw new StageOutputInvalid('no JSON object in the answer', { noJson: true });
  const end = t.lastIndexOf('}');
  const inner = end > start ? tryParse(t.slice(start, end + 1)) : null;
  if (inner && isObject(inner.v)) return inner.v;
  throw new StageOutputInvalid('no JSON object in the answer');
}

const tokenCount = (u: Usage): number => u.total_tokens ?? (u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0);

function trySchema<T>(text: string, schema: z.ZodType<T>): T {
  const obj = parseJsonObject(text); // throws StageOutputInvalid when no JSON object
  const parsed = schema.safeParse(obj);
  // Paths only: the values are model output.
  if (!parsed.success) throw new StageOutputInvalid(`schema: ${parsed.error.issues.map((i) => i.path.join('.') || '(root)').join(', ')}`);
  return parsed.data;
}

export async function callStage<T>(
  messages: Message[],
  schema: z.ZodType<T>,
  o: { llm: LlmConfig; call?: CallOpts; signal?: AbortSignal; log?: (s: string) => void },
): Promise<{ value: T; model: string; tokens: number }> {
  const opts: CallOpts = { ...o.call };
  if (o.signal) opts.signal = o.signal;
  if (o.log) opts.log = o.log;

  const r1 = await callLLM(o.llm, messages, opts);
  o.log?.(`bot: model ${r1.provider}/${r1.model}`);

  try {
    return { value: trySchema(r1.text, schema), model: r1.model, tokens: tokenCount(r1.usage) };
  } catch (e) {
    if (!(e instanceof StageOutputInvalid)) throw e;
  }

  // Retry once: append the first answer as the assistant turn and ask for JSON explicitly.
  const msgs2: Message[] = [
    ...messages,
    { role: 'assistant', content: r1.text },
    { role: 'user', content: 'Answer again as one JSON object only, matching the required format.' },
  ];
  const r2 = await callLLM(o.llm, msgs2, opts).catch((e: unknown) => {
    o.log?.(`bot: tokens (first call only) ${tokenCount(r1.usage)}`);
    throw e;
  });
  o.log?.(`bot: model ${r2.provider}/${r2.model}`);
  const tokens = tokenCount(r1.usage) + tokenCount(r2.usage);

  let err2: StageOutputInvalid;
  try {
    return { value: trySchema(r2.text, schema), model: r2.model, tokens };
  } catch (e) {
    if (!(e instanceof StageOutputInvalid)) throw e;
    err2 = e;
  }

  // If both answers were pure prose (no JSON object at all), attach the prose for the router's fallback.
  const err = new StageOutputInvalid(err2.message);
  if (err2.noJson) err.prose = r2.text.trim();
  throw err;
}

const isAbort = (e: unknown) => e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError');

/** The user-facing line for a failed stage; only unexpected errors are logged. */
export function stageErrorReply(e: unknown, log: (s: string) => void = console.error): string {
  if (e instanceof QuotaExhausted) return QUOTA_REPLY;
  if (e instanceof PrivacyError) return MASKING_REPLY(e.message);
  if (e instanceof StageOutputInvalid) return INVALID_REPLY;
  if (isAbort(e)) return TIMEOUT_REPLY;
  log(`stage failed: ${(e instanceof Error ? `${e.name}: ${e.message}` : String(e)).split('\n')[0]}`);
  return ERROR_REPLY;
}
