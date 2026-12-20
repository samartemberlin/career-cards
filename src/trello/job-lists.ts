import type { TrelloApi } from './api.ts';
import { JOB_LISTS } from './cards.ts';

/** Ensures all standard Jobs lists exist on jobsBoardId.
 *  Matches by name case-insensitively; never renames or reorders existing lists.
 *  Creates any missing list at the bottom in JOB_LISTS order.
 *  Returns a map of canonical list name → list id. */
export async function ensureJobLists(
  api: TrelloApi,
  jobsBoardId: string,
): Promise<Record<(typeof JOB_LISTS)[number], string>> {
  const existing = await api.lists(jobsBoardId, 'all');

  const result = {} as Record<(typeof JOB_LISTS)[number], string>;

  for (const name of JOB_LISTS) {
    const found = existing.find((l) => l.name.trim().toLowerCase() === name.toLowerCase());
    if (found) {
      result[name] = found.id;
    } else {
      const created = await api.createList(jobsBoardId, name, 'bottom');
      result[name] = created.id;
    }
  }

  return result;
}
