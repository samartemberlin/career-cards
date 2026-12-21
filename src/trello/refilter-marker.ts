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

/** Comment posted before moving a card back from Irrelevant to its origin list. */
export function moveBackMarker(): string {
  return MOVE_BACK_MARKER;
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
  if (!botId) return null;
  const own = comments
    .filter((c) => c.idMemberCreator === botId && c.text.startsWith('career-cards: '))
    .sort(newestFirst);
  return own[0] !== undefined && isMoveToIrrelevantMarker(own[0].text) ? own[0] : null;
}

/**
 * True when: the newest bot refilter comment is a move-to-Irrelevant marker AND
 * the card's most recent list-change action into `irrelevantListId` was made by the bot after that marker.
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
  const movedIn = [...listChanges]
    .sort(newestFirst)
    .find((a) => a.listAfterId === irrelevantListId);
  return movedIn !== undefined
    && movedIn.idMemberCreator === botId
    && Date.parse(movedIn.date) >= Date.parse(marker.date);
}
