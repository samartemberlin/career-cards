import type { BotApi } from './api.ts';
import { isRunsListName } from './list-roles.ts';

/** The Trello id's first 8 hex chars are a Unix timestamp in seconds. */
export function cardCreatedAt(cardId: string): Date {
  return new Date(parseInt(cardId.slice(0, 8), 16) * 1000);
}

/** Description edits of Settings/Profiles cards on the given board since `since`, newest first.
 *  Filters out run status card edits (cards in the Runs list) so they do not count as config changes. */
export async function configChangesSince(
  api: BotApi,
  profilesBoardId: string,
  since: Date,
): Promise<{ card: string; at: string }[]> {
  const all = await api.boardDescActions(profilesBoardId, { since: since.toISOString() });
  return all.filter((a) => !isRunsListName(a.listName ?? ''));
}
