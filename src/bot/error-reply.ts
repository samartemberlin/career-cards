// Writes a plain-language error reason to BOT_ERROR_FILE when set.
// The workflow's "Reply on failure" step (Layer 2) reads that file for the user-facing message.
import { writeFileSync } from 'node:fs';
import { TrelloError } from '../trello/client.ts';
import type { Env } from '../pipeline/llm.ts';

/** All fixed reasons classifyReason may return; also the workflow's whitelist. */
export const MAPPED_REASONS = [
  'my Trello access was refused',
  'one of the boards in my settings no longer exists (check the board ids)',
  'it took too long',
  'the AI providers are busy or out of quota',
  'something unexpected went wrong',
] as const;

/** Maps a caught error to one of the MAPPED_REASONS strings. Never returns free text. */
export function classifyReason(e: unknown): string {
  if (e instanceof TrelloError) {
    if (e.status === 401 || e.status === 403) return MAPPED_REASONS[0];
    if (e.status === 404 && e.message.includes('/boards/')) return MAPPED_REASONS[1];
  }
  if (e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError')) return MAPPED_REASONS[2];
  const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  if (/quota|rate.?limit|overloaded/i.test(msg)) return MAPPED_REASONS[3];
  return MAPPED_REASONS[4];
}

/**
 * Writes one reason line to the file named by BOT_ERROR_FILE when that env var is set.
 * The workflow failure step reads this file to include the reason in its reply.
 * Swallows write errors (the bot's exit code is already non-zero; don't add noise).
 */
export function writeErrorReason(e: unknown, env: Env, log: (s: string) => void): void {
  const file = env['BOT_ERROR_FILE'];
  if (!file) return;
  const reason = classifyReason(e);
  try {
    writeFileSync(file, reason);
  } catch (we) {
    log(`error-file: could not write ${file}: ${we instanceof Error ? we.message : String(we)}`);
  }
}
