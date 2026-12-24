import test from 'node:test';
import assert from 'node:assert/strict';
import { createTrelloClient } from '../../src/trello/client.ts';
import { scopeUserBoards } from '../../src/trello/scoped.ts';
import type { UserBoards } from '../../src/trello/scoped.ts';
import { jobCardDesc, normalizeListName } from '../../src/trello/cards.ts';
import type { TCard } from '../../src/trello/api.ts';
import { FakeTrello } from '../support/fake-trello.ts';
import { refreshBoard, REFRESH_SHARE, closedDateLabel } from '../../src/run/refresh.ts';

const JOBS_BOARD = 'fa4e00000000000000000005';
const BOARDS: UserBoards = {
  jobs: JOBS_BOARD,
  profiles: 'fa4e0000000000000000000c',
  system: 'fa4e0000000000000000000d',
};

function makeJobDesc(url: string): string {
  return jobCardDesc({
    key: `test:co:${url.split('/').at(-1) ?? 'role'}`,
    company: 'Co', title: 'Role', url,
    location: 'Berlin', posted: '', deadline: '', jd: 'Job description.',
    source: 'test',
  }).desc;
}

/** Build a checkOpen function keyed by URL. */
function byUrl(verdicts: Record<string, 'open' | 'closed' | 'unknown'>): (card: TCard) => Promise<{ verdict: 'open' | 'closed' | 'unknown' }> {
  return async (card) => {
    // Scan desc for the **Link:** line
    const m = /^\*\*Link:\*\* (\S+)/m.exec(card.desc);
    const url = m?.[1] ?? '';
    return { verdict: verdicts[url] ?? 'unknown' };
  };
}

function setup() {
  const fake = new FakeTrello();
  const inner = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  const api = scopeUserBoards(inner, BOARDS);
  return { fake, inner, api };
}

// ── closedDateLabel ──────────────────────────────────────────────────────────

test('closedDateLabel: Dec 21 in UTC', () => {
  assert.equal(closedDateLabel(new Date('2026-12-21T10:00:00Z'), 'UTC'), 'Dec 21');
});

test('closedDateLabel: Dec 20 in UTC-5 (New York) when UTC is Dec 21 00:30', () => {
  assert.equal(closedDateLabel(new Date('2026-12-21T00:30:00Z'), 'America/New_York'), 'Dec 20');
});

test('REFRESH_SHARE is 0.2', () => {
  assert.equal(REFRESH_SHARE, 0.2);
});

// ── refreshBoard main cases ──────────────────────────────────────────────────

test('refreshBoard: closed cards in run columns move to Closed with comment; open and unknown stay', async () => {
  const { fake, inner, api } = setup();

  // Set up two run columns and To apply
  const col1 = await inner.createList(JOBS_BOARD, 'Nov 10 · 01:00', 'bottom');
  const col2 = await inner.createList(JOBS_BOARD, 'Nov 11 · 02:00', 'bottom');
  const toApply = await inner.createList(JOBS_BOARD, 'To apply', 'bottom');

  const closedCard1 = await inner.createCard({ idList: col1.id, name: '7 · A — Job1', desc: makeJobDesc('https://a.example/1'), pos: 'bottom' });
  const openCard = await inner.createCard({ idList: col1.id, name: '8 · A — Job2', desc: makeJobDesc('https://a.example/2'), pos: 'bottom' });
  const unknownCard = await inner.createCard({ idList: col2.id, name: '6 · A — Job3', desc: makeJobDesc('https://a.example/3'), pos: 'bottom' });
  const closedCard2 = await inner.createCard({ idList: toApply.id, name: '9 · A — Job4', desc: makeJobDesc('https://a.example/4'), pos: 'bottom' });

  const NOW = new Date('2026-11-10T10:00:00Z');
  const result = await refreshBoard(api, JOBS_BOARD, {
    deadline: Date.now() + 60_000,
    timeZone: 'UTC',
    now: () => NOW,
    checkOpen: byUrl({
      'https://a.example/1': 'closed',
      'https://a.example/2': 'open',
      'https://a.example/3': 'unknown',
      'https://a.example/4': 'closed',
    }),
    log: () => {},
  });

  assert.equal(result.checked, 4);
  assert.equal(result.moved.length, 2, 'two cards moved');
  assert.equal(result.unknown, 1, 'one unknown');
  assert.equal(result.left, 0);

  // Closed cards should have moved to the Closed list
  const lists = await inner.lists(JOBS_BOARD, 'open');
  const closedList = lists.find((l) => normalizeListName(l.name) === 'closed');
  assert.ok(closedList, 'Closed list exists');

  const boardCards = await inner.cards(JOBS_BOARD, { filter: 'open' });
  const closedListCards = boardCards.filter((c) => c.idList === closedList!.id);
  const closedIds = new Set(closedListCards.map((c) => c.id));
  assert.ok(closedIds.has(closedCard1.id), 'closedCard1 moved to Closed');
  assert.ok(closedIds.has(closedCard2.id), 'closedCard2 moved to Closed');

  // Open and unknown cards stay in their original lists
  const openCardNow = boardCards.find((c) => c.id === openCard.id);
  assert.equal(openCardNow?.idList, col1.id, 'open card stays in col1');
  const unknownCardNow = boardCards.find((c) => c.id === unknownCard.id);
  assert.equal(unknownCardNow?.idList, col2.id, 'unknown card stays in col2');

  // Comment on closed cards: "Posting closed on Nov 10"
  const comments1 = fake.commentsOn(closedCard1.id);
  assert.ok(comments1.some((c) => c === 'Posting closed on Nov 10'), `expected comment, got: ${JSON.stringify(comments1)}`);
  const comments2 = fake.commentsOn(closedCard2.id);
  assert.ok(comments2.some((c) => c === 'Posting closed on Nov 10'), `expected comment on closedCard2, got: ${JSON.stringify(comments2)}`);
});

test('refreshBoard: cards in Applied, Interview, Rejected, Irrelevant, archived columns are never checked', async () => {
  const { inner, api } = setup();

  const applied = await inner.createList(JOBS_BOARD, 'Applied', 'bottom');
  const interview = await inner.createList(JOBS_BOARD, 'Interview', 'bottom');
  const rejected = await inner.createList(JOBS_BOARD, 'Rejected', 'bottom');
  const irrelevant = await inner.createList(JOBS_BOARD, 'Irrelevant', 'bottom');
  // Archived run column
  const archivedCol = await inner.createList(JOBS_BOARD, 'Oct 1 · 01:00', 'bottom');
  await inner.setListClosed(archivedCol.id, true);

  await inner.createCard({ idList: applied.id, name: '5 · A — J1', desc: makeJobDesc('https://a.example/applied'), pos: 'bottom' });
  await inner.createCard({ idList: interview.id, name: '5 · A — J2', desc: makeJobDesc('https://a.example/interview'), pos: 'bottom' });
  await inner.createCard({ idList: rejected.id, name: '5 · A — J3', desc: makeJobDesc('https://a.example/rejected'), pos: 'bottom' });
  await inner.createCard({ idList: irrelevant.id, name: '5 · A — J4', desc: makeJobDesc('https://a.example/irrelevant'), pos: 'bottom' });
  await inner.createCard({ idList: archivedCol.id, name: '5 · A — J5', desc: makeJobDesc('https://a.example/archived'), pos: 'bottom' });

  let checkCount = 0;
  const result = await refreshBoard(api, JOBS_BOARD, {
    deadline: Date.now() + 60_000,
    timeZone: 'UTC',
    now: () => new Date('2026-11-10T10:00:00Z'),
    checkOpen: async () => { checkCount++; return { verdict: 'closed' }; },
    log: () => {},
  });

  assert.equal(checkCount, 0, 'no cards checked in skip-only lists');
  assert.equal(result.checked, 0);
  assert.equal(result.moved.length, 0);
});

test('refreshBoard: card moved by user between listing and acting is skipped', async () => {
  const { fake, inner, api } = setup();

  const col = await inner.createList(JOBS_BOARD, 'Nov 10 · 01:00', 'bottom');
  const applied = await inner.createList(JOBS_BOARD, 'Applied', 'bottom');
  const card = await inner.createCard({ idList: col.id, name: '7 · A — J1', desc: makeJobDesc('https://a.example/job'), pos: 'bottom' });

  const result = await refreshBoard(api, JOBS_BOARD, {
    deadline: Date.now() + 60_000,
    timeZone: 'UTC',
    now: () => new Date('2026-11-10T10:00:00Z'),
    checkOpen: async (c) => {
      // Simulate user moving the card between listing and re-read
      if (c.id === card.id) fake.moveCard(card.id, applied.id);
      return { verdict: 'closed' };
    },
    log: () => {},
  });

  assert.equal(result.checked, 1, 'check ran');
  assert.equal(result.moved.length, 0, 'card not moved by bot (user already moved it)');
  // Not counted as unknown: user deliberate move, not an error
  assert.equal(result.unknown, 0);

  // No "Posting closed on" comment posted (card was not in target list when re-read)
  const comments = fake.commentsOn(card.id);
  assert.equal(comments.length, 0, 'no comment posted after user move');
});

test('refreshBoard: deadline reached mid-way → left > 0, stops', async () => {
  const { inner, api } = setup();

  const col = await inner.createList(JOBS_BOARD, 'Nov 10 · 01:00', 'bottom');
  for (let i = 0; i < 5; i++) {
    await inner.createCard({ idList: col.id, name: `7 · A — J${i}`, desc: makeJobDesc(`https://a.example/${i}`), pos: 'bottom' });
  }

  // Use a deadline that is already past, so we stop immediately
  const result = await refreshBoard(api, JOBS_BOARD, {
    deadline: Date.now() - 1,
    timeZone: 'UTC',
    now: () => new Date('2026-11-10T10:00:00Z'),
    checkOpen: async () => { return { verdict: 'open' }; },
    log: () => {},
  });

  assert.equal(result.left, 5, 'all 5 cards left unprocessed');
  assert.equal(result.checked, 0, 'no cards checked');
});

test('refreshBoard: run summary cards are not checked', async () => {
  const { inner, api } = setup();

  const col = await inner.createList(JOBS_BOARD, 'Nov 10 · 01:00', 'bottom');
  // A run summary card
  await inner.createCard({ idList: col.id, name: 'ℹ️ Run · 5 new · 10 filtered · 0 deferred', desc: '', pos: 'bottom' });
  // A real job card
  const jobCard = await inner.createCard({ idList: col.id, name: '7 · A — J1', desc: makeJobDesc('https://a.example/job'), pos: 'bottom' });

  let checked: string[] = [];
  await refreshBoard(api, JOBS_BOARD, {
    deadline: Date.now() + 60_000,
    timeZone: 'UTC',
    now: () => new Date('2026-11-10T10:00:00Z'),
    checkOpen: async (c) => { checked.push(c.id); return { verdict: 'open' }; },
    log: () => {},
  });

  assert.deepEqual(checked, [jobCard.id], 'only the job card is checked');
});

test('refreshBoard: move failure counts as unknown, no additional comment', async () => {
  const { fake, inner, api } = setup();

  const col = await inner.createList(JOBS_BOARD, 'Nov 10 · 01:00', 'bottom');
  const card = await inner.createCard({ idList: col.id, name: '7 · A — J1', desc: makeJobDesc('https://a.example/job'), pos: 'bottom' });

  // Fail the move
  fake.failNext('PUT', /\/cards\//, 400, 1);

  const result = await refreshBoard(api, JOBS_BOARD, {
    deadline: Date.now() + 60_000,
    timeZone: 'UTC',
    now: () => new Date('2026-11-10T10:00:00Z'),
    checkOpen: async () => ({ verdict: 'closed' }),
    log: () => {},
  });

  assert.equal(result.moved.length, 0);
  assert.equal(result.unknown, 1, 'move failure → unknown');
  assert.equal(result.checked, 1);

  // The comment was posted before the move attempt
  const comments = fake.commentsOn(card.id);
  assert.ok(comments.some((c) => c.startsWith('Posting closed on')), 'comment was posted');
});

test('refreshBoard: card archived between listing and acting is skipped (re-read guard, invariant 13)', async () => {
  const { inner, api } = setup();

  const col = await inner.createList(JOBS_BOARD, 'Nov 10 · 01:00', 'bottom');
  const card = await inner.createCard({ idList: col.id, name: '7 · A — J1', desc: makeJobDesc('https://a.example/job'), pos: 'bottom' });

  const result = await refreshBoard(api, JOBS_BOARD, {
    deadline: Date.now() + 60_000,
    timeZone: 'UTC',
    now: () => new Date('2026-11-10T10:00:00Z'),
    checkOpen: async (c) => {
      // Archive the card during the check (simulates user archiving concurrently)
      if (c.id === card.id) await api.archiveCard(card.id);
      return { verdict: 'closed' };
    },
    log: () => {},
  });

  assert.equal(result.checked, 1, 'check ran');
  assert.equal(result.moved.length, 0, 'archived card not moved');
  assert.equal(result.unknown, 0, 'not counted as unknown — user action');
});

test('refreshBoard: a checkOpen that throws counts as checked and unknown', async () => {
  const { inner, api } = setup();

  const col = await inner.createList(JOBS_BOARD, 'Nov 10 · 01:00', 'bottom');
  for (let i = 0; i < 3; i++) {
    await inner.createCard({ idList: col.id, name: `7 · A — J${i}`, desc: makeJobDesc(`https://a.example/${i}`), pos: 'bottom' });
  }

  let calls = 0;
  const result = await refreshBoard(api, JOBS_BOARD, {
    deadline: Date.now() + 60_000,
    timeZone: 'UTC',
    now: () => new Date('2026-11-10T10:00:00Z'),
    checkOpen: async () => { calls++; throw new Error('network timeout'); },
    log: () => {},
  });

  assert.equal(calls, 3, 'all 3 cards attempted');
  assert.equal(result.checked, 3, 'threw cards count as checked');
  assert.equal(result.unknown, 3, 'threw cards count as unknown');
  assert.equal(result.moved.length, 0);
});

test('refreshBoard: closed posting past the 1000-card board page is still found via listCards', async () => {
  // The old api.cards(board, {filter:'open'}) call was capped at 1000. Cards with smaller IDs (created
  // earlier in the test) would fall off the end of the page once 1000 newer cards existed on the board.
  // The fix reads each in-scope list with listCards, which is not board-paged.
  const { inner, api } = setup();

  const col = await inner.createList(JOBS_BOARD, 'Nov 10 · 01:00', 'bottom');
  // Target card — created before the 1000 noise cards, so it has a smaller ID.
  const target = await inner.createCard({ idList: col.id, name: '7 · A — Target', desc: makeJobDesc('https://a.example/target'), pos: 'bottom' });

  // 1000 noise cards in a non-scope list push the target card past the 1000-card board page.
  const noise = await inner.createList(JOBS_BOARD, 'Applied', 'bottom');
  for (let i = 0; i < 1000; i++) {
    await inner.createCard({ idList: noise.id, name: `Noise ${i}`, desc: '', pos: 'bottom' });
  }

  const result = await refreshBoard(api, JOBS_BOARD, {
    deadline: Date.now() + 60_000,
    timeZone: 'UTC',
    now: () => new Date('2026-11-10T10:00:00Z'),
    checkOpen: byUrl({ 'https://a.example/target': 'closed' }),
    log: () => {},
  });

  assert.equal(result.moved.length, 1, 'closed posting found and moved despite being past 1000-card page');
  assert.equal(result.moved[0]!.id, target.id);
});

test('refreshBoard: To apply checked before run columns, run columns oldest first (I1 order)', async () => {
  // The first list refreshBoard calls checkOpen on is To apply, then run columns from oldest ID
  // (earliest created) to newest. This ensures stale run columns are processed before fresh ones.
  const { inner, api } = setup();

  const col_new = await inner.createList(JOBS_BOARD, 'Nov 20 · 01:00', 'bottom'); // newer ID
  const col_old = await inner.createList(JOBS_BOARD, 'Nov 10 · 01:00', 'bottom'); // older ID (but created later in test)
  // Note: col_old has a larger fake ID than col_new because it was created after col_new.
  // We want to test actual ID order, so create col_a first (smaller ID = older) and col_b second.
  // IDs from FakeTrello are sequential: col_new.id < col_b.id. We'll check col_a < col_b ordering.
  const toApply = await inner.createList(JOBS_BOARD, 'To apply', 'bottom');

  const taCard = await inner.createCard({ idList: toApply.id, name: '1 · A — TA', desc: makeJobDesc('https://a.example/ta'), pos: 'bottom' });
  const newCard = await inner.createCard({ idList: col_new.id, name: '2 · A — New', desc: makeJobDesc('https://a.example/new'), pos: 'bottom' });
  const oldCard = await inner.createCard({ idList: col_old.id, name: '3 · A — Old', desc: makeJobDesc('https://a.example/old'), pos: 'bottom' });

  const checkedOrder: string[] = [];
  const result = await refreshBoard(api, JOBS_BOARD, {
    deadline: Date.now() + 60_000,
    timeZone: 'UTC',
    now: () => new Date('2026-11-20T10:00:00Z'),
    checkOpen: async (card) => {
      checkedOrder.push(card.id);
      return { verdict: 'open' };
    },
    log: () => {},
  });

  // To apply card checked first, then run columns in list-ID order (col_new before col_old since
  // col_new was created first and has smaller ID).
  assert.deepEqual(checkedOrder, [taCard.id, newCard.id, oldCard.id],
    'check order: To apply first, then run columns oldest-ID first');
});
