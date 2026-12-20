import type { BotApi, TCard } from '../trello/api.ts';
import { isRunColumnName, normalizeListName, isRunSummaryTitle } from '../trello/cards.ts';
import { ensureJobLists } from '../trello/job-lists.ts';
import { isGuardError } from '../trello/scoped.ts';

/** Refresh's share of a nightly run's time budget. */
export const REFRESH_SHARE = 0.2;

// Fixed month abbreviations (same set as runColumnName in cards.ts).
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** "Dec 21" – the date string used in the "Posting closed on Dec 21" comment.
 *  Rendered in the given timeZone with stable English month abbreviations. */
export function closedDateLabel(d: Date, timeZone: string): string {
  const fmt = new Intl.DateTimeFormat('en-GB', { timeZone, month: 'numeric', day: 'numeric' });
  const parts = fmt.formatToParts(d);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const month = MONTHS[parseInt(get('month'), 10) - 1]!;
  return `${month} ${parseInt(get('day'), 10)}`;
}

type RefreshApi = Pick<BotApi, 'lists' | 'cards' | 'comment' | 'moveCard' | 'createList' | 'card'>;

/** Checks all cards in open run columns and "To apply".
 *  For each closed posting: comments "Posting closed on <Mon D>" then moves to Closed.
 *  Comment comes before move; a failed move counts as unknown and nothing more is posted.
 *  A card the user moved between listing and acting is skipped (re-read guard, invariant 13).
 *  Stops when the deadline is reached; `left` is how many cards were not checked. */
export async function refreshBoard(
  api: RefreshApi,
  jobsBoardId: string,
  o: {
    deadline: number;
    timeZone: string;
    now: () => Date;
    checkOpen: (card: TCard) => Promise<{ verdict: 'open' | 'closed' | 'unknown' }>;
    log: (s: string) => void;
  },
): Promise<{ moved: TCard[]; unknown: number; checked: number; left: number }> {
  const lists = await api.lists(jobsBoardId, 'open');

  // Lists to check: open (not archived) run columns + "To apply".
  const checkListIds = new Set(
    lists
      .filter((l) => !l.closed && (isRunColumnName(l.name) || normalizeListName(l.name) === 'to apply'))
      .map((l) => l.id),
  );

  if (checkListIds.size === 0) return { moved: [], unknown: 0, checked: 0, left: 0 };

  // Resolve the Closed list id lazily: only if we actually need to move a card.
  // This avoids creating standard lists when no cards need moving.
  let closedListId: string | null = null;
  const getClosedListId = async (): Promise<string> => {
    if (closedListId === null) {
      closedListId = (await ensureJobLists(api, jobsBoardId))['Closed'];
    }
    return closedListId;
  };

  // All open cards on the board, restricted to checkable lists; run summary cards are skipped.
  const allCards = await api.cards(jobsBoardId, { filter: 'open' });
  const cards = allCards.filter((c) => checkListIds.has(c.idList) && !isRunSummaryTitle(c.name));

  const moved: TCard[] = [];
  let unknown = 0;
  let checked = 0;
  let left = 0;

  for (let i = 0; i < cards.length; i++) {
    if (Date.now() >= o.deadline) {
      left = cards.length - i;
      break;
    }

    const card = cards[i]!;
    let verdict: 'open' | 'closed' | 'unknown';
    try {
      verdict = (await o.checkOpen(card)).verdict;
    } catch {
      unknown++;
      continue;
    }
    checked++;

    if (verdict === 'open') continue;
    if (verdict === 'unknown') { unknown++; continue; }

    // verdict === 'closed': re-read first (invariant 13: re-read right before changing a card).
    let fresh;
    try {
      fresh = await api.card(card.id);
    } catch {
      unknown++;
      continue;
    }
    // User moved or archived the card between listing and now — skip, don't count as unknown.
    if (fresh.closed || fresh.idList !== card.idList) continue;

    const label = closedDateLabel(o.now(), o.timeZone);
    let closedId: string;
    try {
      closedId = await getClosedListId();
    } catch (e) {
      if (isGuardError(e)) throw e;
      unknown++;
      continue;
    }

    try {
      await api.comment(card.id, `Posting closed on ${label}`);
    } catch (e) {
      if (isGuardError(e)) throw e;
      unknown++;
      continue;
    }

    try {
      const movedCard = await api.moveCard(card.id, closedId);
      moved.push(movedCard);
      o.log(`refresh: closed ${card.id}`);
    } catch (e) {
      if (isGuardError(e)) throw e;
      // Move failed: count as unknown, post nothing more.
      unknown++;
    }
  }

  return { moved, unknown, checked, left };
}
