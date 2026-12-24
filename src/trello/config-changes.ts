import type { BotApi } from './api.ts';

/** The Trello id's first 8 hex chars are a Unix timestamp in seconds. */
export function cardCreatedAt(cardId: string): Date {
  return new Date(parseInt(cardId.slice(0, 8), 16) * 1000);
}

/** Description edits of Profiles/Config cards on the given board since `since`, newest first. */
export async function configChangesSince(
  api: BotApi,
  profilesBoardId: string,
  since: Date,
): Promise<{ card: string; at: string }[]> {
  return api.boardDescActions(profilesBoardId, { since: since.toISOString() });
}
