// The re-filter keeps no state outside Trello: the bot's own comment on a card is the only record that it hid the card.
import type { TCloseAction, TComment } from './api.ts';

export const HIDE_MARKER = 'career-cards: hidden by re-filter';
export const RESTORE_MARKER = 'career-cards: restored by re-filter';
/** Posted when the archive after a hide marker failed, so that marker no longer counts. */
export const CANCEL_MARKER = 'career-cards: re-filter hide cancelled';

const newestFirst = (a: { date: string; id: string }, b: { date: string; id: string }) =>
  Date.parse(b.date) - Date.parse(a.date) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

function newestHide(comments: TComment[], botId: string): TComment | null {
  if (!botId) return null;
  const own = comments
    .filter((c) => c.idMemberCreator === botId && c.text.startsWith('career-cards: ') && c.text.includes('re-filter'))
    .sort(newestFirst);
  return own[0]?.text.startsWith(HIDE_MARKER) ? own[0] : null;
}

/** True when the newest of `botId`'s re-filter comments is a hide marker. */
export function markedHidden(comments: TComment[], botId: string): boolean {
  return newestHide(comments, botId) !== null;
}

/**
 * The bot hid the card and nobody touched it since: the newest re-filter comment is a hide marker, and the card's
 * newest close action archived it, by `botId`, no earlier than that marker. A card the user unarchived and archived
 * again fails the second part.
 */
export function hiddenByRefilter(comments: TComment[], closes: TCloseAction[], botId: string): boolean {
  const marker = newestHide(comments, botId);
  const close = [...closes].sort(newestFirst)[0];
  return marker !== null && close !== undefined && close.closed && close.idMemberCreator === botId
    && Date.parse(close.date) >= Date.parse(marker.date);
}
