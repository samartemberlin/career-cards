// Emoji-prefix helpers for the unified Settings board (single-board mode).
// Profile lists start with 👤; system lists with ⚙ (with or without U+FE0F);
// shared lists (Deal-breakers, Nice to have, About me) accept an optional 👤 prefix.
import { LISTS } from '../config/cards.ts';

/** The set of shared-list names (Deal-breakers, Nice to have, About me). */
export const SHARED_LIST_NAMES = new Set<string>(Object.values(LISTS));
const SHARED_LIST_NAMES_LOWER = new Set<string>(Object.values(LISTS).map((n) => n.toLowerCase()));

/** U+1F464 — BUST IN SILHOUETTE */
export const PROFILE_EMOJI = '\u{1F464}';
/** The list name created by the bot for run status cards (single-board mode). */
export const RUNS_LIST_SINGLE = '\u2699\uFE0F Runs';
/** The list name created by the bot for Settings/Sources cards (single-board mode). */
export const SYSTEM_LIST_SINGLE = '\u2699\uFE0F System';

/** Strips the leading 👤 (U+1F464, with optional U+FE0F) and surrounding whitespace.
 *  Returns the trimmed original when no emoji is present. */
export function stripProfileEmoji(name: string): string {
  if (!name.startsWith(PROFILE_EMOJI)) return name.trim();
  return name.slice(PROFILE_EMOJI.length).replace(/^\uFE0F/, '').trimStart().trim();
}

/** True when the list name is a shared fixed column (Deal-breakers, Nice to have, About me).
 *  Accepts an optional leading 👤 prefix and is case-insensitive (like the rest of the reader). */
export function isSharedListName(name: string): boolean {
  return SHARED_LIST_NAMES_LOWER.has(stripProfileEmoji(name).toLowerCase());
}

/** True when the list name starts with 👤 (the profile-list marker). */
export function isProfileListName(name: string): boolean {
  return name.startsWith(PROFILE_EMOJI);
}

/** True when the list name uses the canonical "👤 Profile: <name>" form (emoji with/without
 *  U+FE0F, spaces around flexible, "Profile:" case-insensitive, space after colon optional). */
export function isCanonicalProfileListName(name: string): boolean {
  if (!name.startsWith(PROFILE_EMOJI)) return false;
  const rest = name.slice(PROFILE_EMOJI.length).replace(/^\uFE0F/, '').trimStart();
  return /^profile:\s*/i.test(rest);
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

/** Strips the 👤 prefix (with optional U+FE0F) and any following "Profile:" label and whitespace.
 *  So "👤 Profile: Coordination & events" → "Coordination & events".
 *  Legacy "👤 My profile" → "My profile".
 *  Returns the trimmed original when no 👤 prefix is present. */
export function stripProfilePrefix(name: string): string {
  if (!name.startsWith(PROFILE_EMOJI)) return name.trim();
  const rest = name.slice(PROFILE_EMOJI.length).replace(/^\uFE0F/, '').trimStart();
  const m = /^profile:\s*/i.exec(rest);
  if (m) return rest.slice(m[0].length).trim();
  return rest.trim();
}
