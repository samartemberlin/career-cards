import type { TrelloApi } from './api.ts';
import { JOB_LISTS, normalizeListName } from './cards.ts';

export async function ensureJobLists(
  api: Pick<TrelloApi, 'lists' | 'createList'>,
  jobsBoardId: string,
): Promise<Record<(typeof JOB_LISTS)[number], string>> {
  const existing = await api.lists(jobsBoardId, 'open');

  const result = {} as Record<(typeof JOB_LISTS)[number], string>;

  for (const name of JOB_LISTS) {
    const found = existing.find((l) => normalizeListName(l.name) === normalizeListName(name));
    if (found) {
      result[name] = found.id;
    } else {
      const created = await api.createList(jobsBoardId, name, 'bottom');
      result[name] = created.id;
    }
  }

  return result;
}
