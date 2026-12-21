// The steps every model-stage handler shares: the call options.
import { llmConfig } from '../../pipeline/llm.ts';
import type { CallOpts, LlmConfig } from '../../pipeline/llm.ts';
import type { CommandCtx } from '../handlers.ts';

export function stageOpts(ctx: CommandCtx): { llm: LlmConfig; call?: CallOpts; signal: AbortSignal; log: (s: string) => void } {
  return { llm: llmConfig(ctx.env, ctx.settings), signal: ctx.signal, log: ctx.log, ...(ctx.call ? { call: ctx.call } : {}) };
}
