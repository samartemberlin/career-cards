import type { BotApi } from './api.ts';
import { parseStatusCard } from '../run/status.ts';

/** The Trello id's first 8 hex chars are a Unix timestamp in seconds. */
export function cardCreatedAt(cardId: string): Date {
  return new Date(parseInt(cardId.slice(0, 8), 16) * 1000);
}

/** Returns true for card names that belong to run status cards (created by the bot in the Runs list).
 *  Used to filter out Runs-card desc edits that are not user config changes. */
function isStatusCardName(name: string): boolean {
  // Status cards are created by createStatusCard with names from statusTitle, which start with ✅ ❌ ⏭️.
  return parseStatusCard({ name, desc: '' }) !== null || /^[✅❌⏭]/.test(name);
}

/** Description edits of Settings/Profiles cards on the given board since `since`, newest first.
 *  Filters out run status card edits so they do not count as config changes. */
export async function configChangesSince(
  api: BotApi,
  profilesBoardId: string,
  since: Date,
): Promise<{ card: string; at: string }[]> {
  const all = await api.boardDescActions(profilesBoardId, { since: since.toISOString() });
  return all.filter((a) => !isStatusCardName(a.card));
}
