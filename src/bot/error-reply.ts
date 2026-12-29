// Writes a plain-language error reason to BOT_ERROR_FILE when set.
// The workflow's "Reply on failure" step (Layer 2) reads that file for the user-facing message.
import { writeFileSync } from 'node:fs';
import { TrelloError } from '../trello/client.ts';
import { secretsFromEnv } from '../run/log.ts';
import type { Env } from '../pipeline/llm.ts';

/** Maps a caught error to a plain-language reason string, with secrets redacted. */
export function classifyReason(e: unknown, secrets: string[]): string {
  if (e instanceof TrelloError) {
    if (e.status === 401 || e.status === 403) return 'my Trello access was refused';
    if (e.status === 404) return 'one of the boards in my settings no longer exists (check the board ids)';
  }
  if (e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError')) return 'it took too long';
  const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  if (/quota|rate.?limit|overloaded/i.test(msg)) return 'the AI providers are busy or out of quota';
  let reason = msg.split('\n')[0]!;
  for (const s of secrets) reason = reason.split(s).join('***');
  return reason.slice(0, 200);
}

/**
 * Writes one reason line to the file named by BOT_ERROR_FILE when that env var is set.
 * The workflow failure step reads this file to include the reason in its reply.
 * Swallows write errors (the bot's exit code is already non-zero; don't add noise).
 */
export function writeErrorReason(e: unknown, env: Env, log: (s: string) => void): void {
  const file = env['BOT_ERROR_FILE'];
  if (!file) return;
  const secrets = secretsFromEnv(env);
  const reason = classifyReason(e, secrets);
  try {
    writeFileSync(file, reason);
  } catch (we) {
    log(`error-file: could not write ${file}: ${we instanceof Error ? we.message : String(we)}`);
  }
}
