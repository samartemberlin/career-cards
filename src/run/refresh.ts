import type { BotApi, TCard } from '../trello/api.ts';
import { isRunColumnName, normalizeListName, isRunSummaryTitle } from '../trello/cards.ts';
import { ensureJobLists } from '../trello/job-lists.ts';
import { isGuardError } from '../trello/scoped.ts';

/** Refresh's share of a nightly run's time budget. */
export const REFRESH_SHARE = 0.2;

/** Minimum time before the deadline at which a new card's check is started (ms). */
export const REFRESH_CARD_RESERVE_MS = 45_000;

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

type RefreshApi = Pick<BotApi, 'lists' | 'listCards' | 'comment' | 'moveCard' | 'createList' | 'card'>;

/** Checks all cards in open run columns and "To apply".
 *  For each closed posting: comments "Posting closed on <Mon D>" then moves to Closed.
 *  Comment comes before move; a failed move counts as unknown and nothing more is posted.
 *  A card the user moved between listing and acting is skipped (re-read guard, invariant 13).
 *  Stops when the deadline is reached or when ctx.signal aborts; `left` is how many cards were not checked. */
export async function refreshBoard(
  api: RefreshApi,
  jobsBoardId: string,
  o: {
    deadline: number;
    timeZone: string;
    now: () => Date;
    checkOpen: (card: TCard) => Promise<{ verdict: 'open' | 'closed' | 'unknown' }>;
    log: (s: string) => void;
    signal?: AbortSignal;
  },
): Promise<{ moved: TCard[]; unknown: number; checked: number; left: number }> {
  const lists = await api.lists(jobsBoardId, 'open');

  // To apply first (the user's own list, most urgently needed), then run columns oldest first so stale
  // columns are checked before tonight's fresh ones. Order by list id: older Trello ids sort smaller.
  const toApplyLists = lists.filter((l) => normalizeListName(l.name) === 'to apply');
  const runCols = lists.filter((l) => isRunColumnName(l.name))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const checkLists = [...toApplyLists, ...runCols];

  if (checkLists.length === 0) return { moved: [], unknown: 0, checked: 0, left: 0 };

  // Resolve the Closed list id lazily: only if we actually need to move a card.
  let closedListId: string | null = null;
  const getClosedListId = async (): Promise<string> => {
    if (closedListId === null) {
      closedListId = (await ensureJobLists(api, jobsBoardId))['Closed'];
    }
    return closedListId;
  };

  // Read each in-scope list directly (not the whole board) so we don't miss cards past Trello's
  // 1000-card board page. listCards returns all cards in the list; keep only open non-summary ones.
  const cards: TCard[] = [];
  for (const list of checkLists) {
    for (const c of await api.listCards(list.id)) {
      if (!c.closed && !isRunSummaryTitle(c.name)) cards.push(c);
    }
  }

  const moved: TCard[] = [];
  let unknown = 0;
  let checked = 0;
  let left = 0;

  for (let i = 0; i < cards.length; i++) {
    if (o.signal?.aborted || Date.now() >= o.deadline - REFRESH_CARD_RESERVE_MS) {
      left = cards.length - i;
      break;
    }

    const card = cards[i]!;
    checked++;
    let verdict: 'open' | 'closed' | 'unknown';
    try {
      verdict = (await o.checkOpen(card)).verdict;
    } catch {
      unknown++;
      continue;
    }

    if (verdict === 'open') continue;
    if (verdict === 'unknown') { unknown++; continue; }

    // Re-read before changing (invariant 13).
    let fresh;
    try {
      fresh = await api.card(card.id);
    } catch {
      unknown++;
      continue;
    }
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
      unknown++;
    }
  }

  return { moved, unknown, checked, left };
}
