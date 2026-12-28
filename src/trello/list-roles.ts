// Emoji-prefix helpers for the unified Settings board (single-board mode).
// Profile lists start with 👤; system lists with ⚙ (with or without U+FE0F);
// shared lists (Deal-breakers, Nice to have, About me) keep their exact names.
import { LISTS } from '../config/cards.ts';

/** The set of shared-list names that keep their exact names on the Settings board (no prefix). */
export const SHARED_LIST_NAMES = new Set<string>(Object.values(LISTS));

/** True when the list name is a shared fixed column (Deal-breakers, Nice to have, About me). */
export function isSharedListName(name: string): boolean {
  return SHARED_LIST_NAMES.has(name.trim());
}

/** U+1F464 — BUST IN SILHOUETTE */
export const PROFILE_EMOJI = '\u{1F464}';
/** The list name created by the bot for run status cards (single-board mode). */
export const RUNS_LIST_SINGLE = '\u2699\uFE0F Runs';
/** The list name created by the bot for Settings/Sources cards (single-board mode). */
export const SYSTEM_LIST_SINGLE = '\u2699\uFE0F System';

/** True when the list name starts with 👤 (the profile-list marker). */
export function isProfileListName(name: string): boolean {
  return name.startsWith(PROFILE_EMOJI);
}

/** True when the list name matches ⚙[️] System (case-insensitive, outer spaces ignored).
 *  U+2699 ⚙ prefix is optional for backward compat with old three-board deployments ("System"). */
export function isSystemListName(name: string): boolean {
  return /^(\u2699\uFE0F?)?\s*system\s*$/i.test(name.trim());
}

/** True when the list name matches ⚙[️] Runs or plain "Runs" (case-insensitive, outer spaces ignored).
 *  U+2699 ⚙ prefix is optional for backward compat with old three-board deployments. */
export function isRunsListName(name: string): boolean {
  return /^(\u2699\uFE0F?)?\s*runs\s*$/i.test(name.trim());
}

/** Strips the 👤 prefix and any following whitespace from a profile list name.
 *  Returns the trimmed original when no prefix is present. */
export function stripProfilePrefix(name: string): string {
  if (name.startsWith(PROFILE_EMOJI)) return name.slice(PROFILE_EMOJI.length).trimStart();
  return name.trim();
}
