// The re-filter keeps no state outside Trello: the bot's own comment on a card is the only record of where it came from.
import type { TComment, TListChangeAction } from './api.ts';

export const MOVE_TO_IRRELEVANT_MARKER = 'career-cards: moved to Irrelevant by refilter';
export const MOVE_BACK_MARKER = 'career-cards: moved back by refilter · passes your Config again';

const ZWNJ = '‌';
const REFILTER_URL_BASE = 'https://career-cards.invalid/refilter';

/** Build the full comment text: human-readable header + invisible machine link with the origin list id. */
export function moveMarker(reason: string, originListId: string): string {
  return `${MOVE_TO_IRRELEVANT_MARKER} · ${reason}\n[${ZWNJ}](${REFILTER_URL_BASE}/${originListId})`;
}

/** Comment posted after moving a card back from Irrelevant; carries the score so the next refilter keeps it. */
export function moveBackMarker(score: number): string {
  return `${MOVE_BACK_MARKER} · score ${score}/10`;
}

/**
 * The score a refilter or run comment recorded, or null (filter-rule marker, old move-back).
 * Anchored to the code-written start of the comment so evidence quoted from job text can't supply one.
 */
export function markerScore(text: string): number | null {
  const m = /^career-cards: moved to Irrelevant by refilter · SCORE_BELOW_MIN: "(\d{1,2})\/10"\n/.exec(text)
    ?? /^career-cards: moved back by refilter · passes your Config again · score (\d{1,2})\/10$/.exec(text);
  return m ? parseInt(m[1]!, 10) : null;
}

/** The bot's refilter comments on a card, newest first. */
export function refilterComments(comments: TComment[], botId: string): TComment[] {
  if (!botId) return [];
  return comments.filter((c) => c.idMemberCreator === botId && c.text.startsWith('career-cards: ')).sort(newestFirst);
}

/** Extract the origin list id from the machine line of a marker comment, or null if not present. */
export function parseMoveMarkerOrigin(text: string): string | null {
  // New form: [<ZWNJ>](https://career-cards.invalid/refilter/<listId>) — list id validated as 24 hex chars.
  const nm = /\n\[‌\]\(https:\/\/career-cards\.invalid\/refilter\/([0-9a-f]{24})\)$/.exec(text);
  if (nm) return nm[1] ?? null;
  // Old form — backward compat for existing comments.
  const m = /\ncareer-cards-refilter: from=(\S+)$/.exec(text);
  return m ? (m[1] ?? null) : null;
}

export function isMoveToIrrelevantMarker(text: string): boolean {
  return text.startsWith(MOVE_TO_IRRELEVANT_MARKER);
}

const newestFirst = (a: { date: string; id: string }, b: { date: string; id: string }) =>
  Date.parse(b.date) - Date.parse(a.date) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/** The newest move-to-Irrelevant comment by the bot on this card, or null if the most recent re-filter comment is not one. */
export function newestMoveMarker(comments: TComment[], botId: string): TComment | null {
  const own = refilterComments(comments, botId);
  return own[0] !== undefined && isMoveToIrrelevantMarker(own[0].text) ? own[0] : null;
}

/**
 * True when: the newest bot refilter comment is a move-to-Irrelevant marker AND
 * the card's most recent list-change action (updateCard:idList) into `irrelevantListId` was made by the bot after that marker.
 * This double-check prevents moving back a card the user manually moved or whose history was otherwise altered.
 */
export function movedToIrrelevantByBot(
  comments: TComment[],
  listChanges: TListChangeAction[],
  botId: string,
  irrelevantListId: string,
): boolean {
  const marker = newestMoveMarker(comments, botId);
  if (!marker) return false;
  // Only consider updateCard:idList actions (not createCard) for the move check.
  const movedIn = [...listChanges]
    .sort(newestFirst)
    .find((a) => a.listAfterId === irrelevantListId && a.actionType !== 'createCard');
  return movedIn !== undefined
    && movedIn.idMemberCreator === botId
    && Date.parse(movedIn.date) >= Date.parse(marker.date);
}

/**
 * True when: the bot created the card directly in Irrelevant (createCard action by bot into irrelevantListId)
 * carrying a move-to-Irrelevant marker comment, with no updateCard:idList action after the creation.
 * This covers below-min cards placed directly into Irrelevant at run time.
 */
export function createdInIrrelevantByBot(
  comments: TComment[],
  listChanges: TListChangeAction[],
  botId: string,
  irrelevantListId: string,
): boolean {
  const marker = newestMoveMarker(comments, botId);
  if (!marker) return false;
  const created = [...listChanges]
    .sort(newestFirst)
    .find((a) => a.actionType === 'createCard' && a.listAfterId === irrelevantListId && a.idMemberCreator === botId);
  if (!created) return false;
  // No updateCard:idList at or after creation: the card has not been relocated since.
  return !listChanges.some((a) => a.actionType === 'updateCard:idList' && Date.parse(a.date) >= Date.parse(created.date));
}

/** True when the bot placed the card in Irrelevant, either by moving it or by creating it there directly. */
export function botPlacedInIrrelevant(
  comments: TComment[],
  listChanges: TListChangeAction[],
  botId: string,
  irrelevantListId: string,
): boolean {
  return movedToIrrelevantByBot(comments, listChanges, botId, irrelevantListId)
    || createdInIrrelevantByBot(comments, listChanges, botId, irrelevantListId);
}
