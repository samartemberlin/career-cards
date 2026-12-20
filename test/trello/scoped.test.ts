import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { scopeBotClient, scopeClient, scopeUserBoards, ScopeError, OriginalsWriteError, isOriginalsName } from '../../src/trello/scoped.ts';
import type { UserBoards } from '../../src/trello/scoped.ts';
import type { TrelloApi, TCard, TCardWithList, TList, TChecklist, TCheckItem, TBoard, TMember, TLabel } from '../../src/trello/api.ts';
import { createTrelloClient } from '../../src/trello/client.ts';
import { FakeTrello } from '../support/fake-trello.ts';
import type { Recording } from '../../tools/sample/scrub.ts';

// --- stub builder --------------------------------------------------------

type CallLog = { method: string; args: unknown[] }[];

function makeCard(overrides: Partial<TCard & { idBoard: string; list?: { id: string; name: string } }> = {}): TCardWithList {
  return {
    id: overrides.id ?? 'card1',
    name: overrides.name ?? 'Test Card',
    desc: '',
    idList: overrides.idList ?? 'list1',
    idBoard: overrides.idBoard ?? 'board1',
    closed: false,
    pos: 0,
    shortUrl: 'https://trello.com/c/sample001',
    list: overrides.list ?? { id: overrides.idList ?? 'list1', name: 'Open' },
  };
}

function makeList(overrides: Partial<TList> = {}): TList {
  return {
    id: overrides.id ?? 'list1',
    name: overrides.name ?? 'Open',
    closed: overrides.closed ?? false,
    pos: overrides.pos ?? 0,
    idBoard: overrides.idBoard ?? 'board1',
  };
}

function makeChecklist(overrides: Partial<TChecklist> = {}): TChecklist {
  return {
    id: overrides.id ?? 'check1',
    name: overrides.name ?? 'Checklist',
    idCard: overrides.idCard ?? 'card1',
    checkItems: [],
  };
}

type StubOpts = {
  cardResult?: () => TCardWithList;
  listResult?: () => TList;
  checklistResult?: () => TChecklist;
};

function makeStub(opts: StubOpts = {}): { api: TrelloApi; log: CallLog } {
  const log: CallLog = [];

  const api: TrelloApi = {
    me: async () => { log.push({ method: 'me', args: [] }); return { id: 'u1', username: 'bot' }; },
    board: async (id) => { log.push({ method: 'board', args: [id] }); return { id, name: 'B', closed: false, idOrganization: null, prefs: { permissionLevel: 'private' } }; },
    boardMembers: async (id) => { log.push({ method: 'boardMembers', args: [id] }); return []; },
    organizationMembers: async (orgId) => { log.push({ method: 'organizationMembers', args: [orgId] }); return []; },
    myOrganizations: async () => { log.push({ method: 'myOrganizations', args: [] }); return []; },
    lists: async (boardId, filter) => { log.push({ method: 'lists', args: [boardId, filter] }); return []; },
    list: async (id) => { log.push({ method: 'list', args: [id] }); return (opts.listResult ?? (() => makeList({ id })))(); },
    cards: async (boardId, o) => { log.push({ method: 'cards', args: [boardId, o] }); return []; },
    allCards: async (boardId) => { log.push({ method: 'allCards', args: [boardId] }); return []; },
    listCards: async (listId) => { log.push({ method: 'listCards', args: [listId] }); return []; },
    card: async (id) => { log.push({ method: 'card', args: [id] }); return (opts.cardResult ?? (() => makeCard({ id })))(); },
    checklist: async (id) => { log.push({ method: 'checklist', args: [id] }); return (opts.checklistResult ?? (() => makeChecklist({ id })))(); },
    labels: async (boardId) => { log.push({ method: 'labels', args: [boardId] }); return []; },
    createLabel: async (boardId, name, color) => { log.push({ method: 'createLabel', args: [boardId, name, color] }); return { id: 'lbl1', name, color }; },
    createBoard: async (name, idOrg) => { log.push({ method: 'createBoard', args: [name, idOrg] }); return { id: 'brd1', name, closed: false, idOrganization: idOrg, prefs: { permissionLevel: 'private' } }; },
    createList: async (boardId, name, pos) => { log.push({ method: 'createList', args: [boardId, name, pos] }); return makeList({ id: 'lst-new', name, idBoard: boardId }); },
    setListClosed: async (listId, closed) => { log.push({ method: 'setListClosed', args: [listId, closed] }); return makeList({ id: listId }); },
    createCard: async (c) => { log.push({ method: 'createCard', args: [c] }); return { id: 'card-new', name: c.name, desc: c.desc, idList: c.idList, idBoard: 'board1', closed: false, pos: typeof c.pos === 'number' ? c.pos : 0, shortUrl: 'https://trello.com/c/sample001' }; },
    setCardClosed: async (cardId, closed) => { log.push({ method: 'setCardClosed', args: [cardId, closed] }); return { id: cardId, name: '', desc: '', idList: 'list1', idBoard: 'board1', closed, pos: 0, shortUrl: 'https://trello.com/c/sample001' }; },
    comment: async (cardId, text) => { log.push({ method: 'comment', args: [cardId, text] }); return { id: 'act1' }; },
    attachText: async (cardId, name, text) => { log.push({ method: 'attachText', args: [cardId, name, text] }); return { id: 'att1' }; },
    createChecklist: async (cardId, name) => { log.push({ method: 'createChecklist', args: [cardId, name] }); return makeChecklist({ idCard: cardId, name }); },
    addCheckItem: async (checklistId, name, checked) => { log.push({ method: 'addCheckItem', args: [checklistId, name, checked] }); return { id: 'ci1', name, state: 'incomplete', pos: 0 }; },
    cardComments: async (cardId, o) => { log.push({ method: 'cardComments', args: [cardId, o] }); return []; },
    cardCloseActions: async (cardId) => { log.push({ method: 'cardCloseActions', args: [cardId] }); return []; },
    cardListActions: async (cardId) => { log.push({ method: 'cardListActions', args: [cardId] }); return []; },
    boardComments: async (boardId, o) => { log.push({ method: 'boardComments', args: [boardId, o] }); return []; },
    moveCard: async (cardId, listId) => { log.push({ method: 'moveCard', args: [cardId, listId] }); return { id: cardId, name: '', desc: '', idList: listId, idBoard: 'board1', closed: false, pos: 0, shortUrl: 'https://trello.com/c/sample001' }; },
    member: async (idOrUsername) => { log.push({ method: 'member', args: [idOrUsername] }); return { id: 'u1', username: idOrUsername }; },
    addBoardMember: async (boardId, memberId) => { log.push({ method: 'addBoardMember', args: [boardId, memberId] }); },
    createWebhook: async (idModel, callbackURL, description) => { log.push({ method: 'createWebhook', args: [idModel, callbackURL, description] }); return { id: 'wh1' }; },
    tokenWebhooks: async () => { log.push({ method: 'tokenWebhooks', args: [] }); return []; },
    deleteWebhook: async (id) => { log.push({ method: 'deleteWebhook', args: [id] }); },
    action: async (id) => { log.push({ method: 'action', args: [id] }); return {}; },
  };

  return { api, log };
}

// --- isOriginalsName tests -----------------------------------------------

test('isOriginalsName: exact match', () => {
  assert.ok(isOriginalsName('Originals'));
});

test('isOriginalsName: case-insensitive', () => {
  assert.ok(isOriginalsName('originals'));
  assert.ok(isOriginalsName('ORIGINALS'));
  assert.ok(isOriginalsName('OrIgInAlS'));
});

test('isOriginalsName: trims whitespace', () => {
  assert.ok(isOriginalsName('  Originals  '));
  assert.ok(isOriginalsName(' ORIGINALS '));
});

test('isOriginalsName: list named " ORIGINALS " counts', () => {
  assert.ok(isOriginalsName(' ORIGINALS '));
});

test('isOriginalsName: other names do not match', () => {
  assert.ok(!isOriginalsName('Open'));
  assert.ok(!isOriginalsName('Jobs'));
  assert.ok(!isOriginalsName('original'));
  assert.ok(!isOriginalsName('Originals2'));
});

// --- scope guard: board calls --------------------------------------------

test('board call outside scope throws before any request', async () => {
  const { api, log } = makeStub();
  const scoped = scopeClient(api, { boards: ['board1'] });
  await assert.rejects(() => scoped.board('board-other'), ScopeError);
  assert.equal(log.length, 0, 'no requests should be made before scope check');
});

test('board call inside scope passes through', async () => {
  const { api } = makeStub();
  const scoped = scopeClient(api, { boards: ['board1'] });
  const result = await scoped.board('board1');
  assert.equal(result.id, 'board1');
});

test('lists outside scope throws before any request', async () => {
  const { api, log } = makeStub();
  const scoped = scopeClient(api, { boards: ['board1'] });
  await assert.rejects(() => scoped.lists('board-other', 'open'), ScopeError);
  assert.equal(log.length, 0);
});

test('cards outside scope throws before any request', async () => {
  const { api, log } = makeStub();
  const scoped = scopeClient(api, { boards: ['board1'] });
  await assert.rejects(() => scoped.cards('board-other', { filter: 'open' }), ScopeError);
  assert.equal(log.length, 0);
});

test('allCards outside scope throws before any request', async () => {
  const { api, log } = makeStub();
  const scoped = scopeClient(api, { boards: ['board1'] });
  await assert.rejects(() => scoped.allCards('board-other'), ScopeError);
  assert.equal(log.length, 0);
});

test('labels outside scope throws before any request', async () => {
  const { api, log } = makeStub();
  const scoped = scopeClient(api, { boards: ['board1'] });
  await assert.rejects(() => scoped.labels('board-other'), ScopeError);
  assert.equal(log.length, 0);
});

test('createLabel outside scope throws before any request', async () => {
  const { api, log } = makeStub();
  const scoped = scopeClient(api, { boards: ['board1'] });
  await assert.rejects(() => scoped.createLabel('board-other', 'Tag', 'blue'), ScopeError);
  assert.equal(log.length, 0);
});

test('createList outside scope throws before any request', async () => {
  const { api, log } = makeStub();
  const scoped = scopeClient(api, { boards: ['board1'] });
  await assert.rejects(() => scoped.createList('board-other', 'New', 'top'), ScopeError);
  assert.equal(log.length, 0);
});

test('boardMembers outside scope throws before any request', async () => {
  const { api, log } = makeStub();
  const scoped = scopeClient(api, { boards: ['board1'] });
  await assert.rejects(() => scoped.boardMembers('board-other'), ScopeError);
  assert.equal(log.length, 0);
});

test('createBoard always throws ScopeError', async () => {
  const { api, log } = makeStub();
  const scoped = scopeClient(api, { boards: ['board1', 'board2', 'board3'] });
  await assert.rejects(() => scoped.createBoard('New Board', 'org1'), ScopeError);
  assert.equal(log.length, 0, 'no requests should be made');
});

// --- scope guard: passthrough calls --------------------------------------

test('me passes through', async () => {
  const { api } = makeStub();
  const scoped = scopeClient(api, { boards: ['board1'] });
  const result = await scoped.me();
  assert.equal(result.username, 'bot');
});

test('tokenWebhooks passes through', async () => {
  const { api } = makeStub();
  const scoped = scopeClient(api, { boards: ['board1'] });
  const result = await scoped.tokenWebhooks();
  assert.deepEqual(result, []);
});

test('deleteWebhook on a scoped client throws ScopeError (onboarding-only)', async () => {
  const { api } = makeStub();
  const scoped = scopeClient(api, { boards: ['board1'] });
  await assert.rejects(
    () => scoped.deleteWebhook('wh1'),
    (err: unknown) => {
      assert.ok(err instanceof ScopeError, `expected ScopeError, got ${err}`);
      assert.match((err as ScopeError).message, /onboarding-only/);
      return true;
    },
  );
});

test('myOrganizations passes through', async () => {
  const { api } = makeStub();
  const scoped = scopeClient(api, { boards: ['board1'] });
  const result = await scoped.myOrganizations();
  assert.deepEqual(result, []);
});

test('organizationMembers passes through', async () => {
  const { api } = makeStub();
  const scoped = scopeClient(api, { boards: ['board1'] });
  const result = await scoped.organizationMembers('org1');
  assert.deepEqual(result, []);
});

// --- id-addressed reads: card --------------------------------------------

test('reading a card on another board throws ScopeError and returns nothing', async () => {
  const { api, log } = makeStub({
    cardResult: () => makeCard({ id: 'card-other', idBoard: 'board-other' }),
  });
  const scoped = scopeClient(api, { boards: ['board1'] });
  await assert.rejects(() => scoped.card('card-other'), ScopeError);
  // The lookup was made (one call to verify board), but nothing was returned
  assert.equal(log.filter(c => c.method === 'card').length, 1, 'one lookup to check the board');
});

test('reading a card on an in-scope board passes through', async () => {
  const { api } = makeStub({
    cardResult: () => makeCard({ id: 'card1', idBoard: 'board1' }),
  });
  const scoped = scopeClient(api, { boards: ['board1'] });
  const result = await scoped.card('card1');
  assert.equal(result.id, 'card1');
});

test('list outside scope throws ScopeError after lookup', async () => {
  const { api, log } = makeStub({
    listResult: () => makeList({ id: 'list-other', idBoard: 'board-other' }),
  });
  const scoped = scopeClient(api, { boards: ['board1'] });
  await assert.rejects(() => scoped.list('list-other'), ScopeError);
  assert.equal(log.filter(c => c.method === 'list').length, 1);
});

test('listCards on a list from another board throws ScopeError', async () => {
  const { api, log } = makeStub({
    listResult: () => makeList({ id: 'list-other', idBoard: 'board-other' }),
  });
  const scoped = scopeClient(api, { boards: ['board1'] });
  await assert.rejects(() => scoped.listCards('list-other'), ScopeError);
  assert.equal(log.filter(c => c.method === 'list').length, 1, 'one lookup to check the board');
  assert.equal(log.filter(c => c.method === 'listCards').length, 0, 'no listCards call after scope rejection');
});

test('checklist outside scope throws ScopeError after lookup of checklist then card', async () => {
  const { api, log } = makeStub({
    checklistResult: () => makeChecklist({ id: 'check-other', idCard: 'card-other' }),
    cardResult: () => makeCard({ id: 'card-other', idBoard: 'board-other' }),
  });
  const scoped = scopeClient(api, { boards: ['board1'] });
  await assert.rejects(() => scoped.checklist('check-other'), ScopeError);
  assert.equal(log.filter(c => c.method === 'checklist').length, 1);
});

// --- write guard: exact one lookup then write ----------------------------

test('write to a Jobs-board card makes exactly one lookup then the write', async () => {
  const { api, log } = makeStub({
    cardResult: () => makeCard({ id: 'card1', idBoard: 'board1', idList: 'list1', list: { id: 'list1', name: 'Open' } }),
  });
  const scoped = scopeClient(api, { boards: ['board1'] });
  await scoped.comment('card1', 'hello');
  const cardLookups = log.filter(c => c.method === 'card');
  const commentCalls = log.filter(c => c.method === 'comment');
  assert.equal(cardLookups.length, 1, 'exactly one fresh lookup');
  assert.equal(commentCalls.length, 1, 'exactly one write');
  assert.ok(log.indexOf(cardLookups[0]!) < log.indexOf(commentCalls[0]!), 'lookup before write');
});

// --- Originals write guard -----------------------------------------------

const PROFILES_BOARD = 'profiles-board';
const JOBS_BOARD = 'board1';

function makeOriginalsCard(): TCardWithList {
  return makeCard({ idBoard: PROFILES_BOARD, idList: 'orig-list', list: { id: 'orig-list', name: 'Originals' } });
}

function makeOriginalsScope(): ReturnType<typeof scopeClient> {
  return scopeClient(
    makeStub({ cardResult: makeOriginalsCard }).api,
    { boards: [JOBS_BOARD, PROFILES_BOARD], profilesBoard: PROFILES_BOARD },
  );
}

test('comment on a card in Originals list throws OriginalsWriteError', async () => {
  const scoped = makeOriginalsScope();
  await assert.rejects(() => scoped.comment('card1', 'hello'), OriginalsWriteError);
});

test('setCardClosed on a card in Originals list throws OriginalsWriteError', async () => {
  const scoped = makeOriginalsScope();
  await assert.rejects(() => scoped.setCardClosed('card1', true), OriginalsWriteError);
});

test('attachText on a card in Originals list throws OriginalsWriteError', async () => {
  const scoped = makeOriginalsScope();
  await assert.rejects(() => scoped.attachText('card1', 'notes.md', 'content'), OriginalsWriteError);
});

test('createChecklist on a card in Originals list throws OriginalsWriteError', async () => {
  const scoped = makeOriginalsScope();
  await assert.rejects(() => scoped.createChecklist('card1', 'Tasks'), OriginalsWriteError);
});

test('addCheckItem via checklist in Originals card throws OriginalsWriteError', async () => {
  // The checklist points to a card in Originals
  const { api } = makeStub({
    checklistResult: () => makeChecklist({ id: 'check1', idCard: 'card1' }),
    cardResult: makeOriginalsCard,
  });
  const scoped = scopeClient(api, { boards: [JOBS_BOARD, PROFILES_BOARD], profilesBoard: PROFILES_BOARD });
  await assert.rejects(() => scoped.addCheckItem('check1', 'Item'), OriginalsWriteError);
});

test('createCard into the Originals list throws OriginalsWriteError', async () => {
  // createCard checks the list it targets
  const { api } = makeStub({
    listResult: () => makeList({ id: 'orig-list', name: 'Originals', idBoard: PROFILES_BOARD }),
  });
  const scoped = scopeClient(api, { boards: [JOBS_BOARD, PROFILES_BOARD], profilesBoard: PROFILES_BOARD });
  await assert.rejects(
    () => scoped.createCard({ idList: 'orig-list', name: 'New', desc: '', pos: 'bottom' }),
    OriginalsWriteError,
  );
});

test('setListClosed on Originals throws OriginalsWriteError', async () => {
  const { api } = makeStub({
    listResult: () => makeList({ id: 'orig-list', name: 'Originals', idBoard: PROFILES_BOARD }),
  });
  const scoped = scopeClient(api, { boards: [JOBS_BOARD, PROFILES_BOARD], profilesBoard: PROFILES_BOARD });
  await assert.rejects(() => scoped.setListClosed('orig-list', true), OriginalsWriteError);
});

// --- Originals on Jobs board (not Profiles board) -------------------------

test('a list named Originals on the Jobs board does not trigger OriginalsWriteError', async () => {
  // Originals guard only applies to the Profiles board
  const { api } = makeStub({
    cardResult: () => makeCard({
      id: 'card1',
      idBoard: JOBS_BOARD,
      idList: 'orig-list-jobs',
      list: { id: 'orig-list-jobs', name: 'Originals' },
    }),
  });
  const scoped = scopeClient(api, { boards: [JOBS_BOARD, PROFILES_BOARD], profilesBoard: PROFILES_BOARD });
  // Should NOT throw OriginalsWriteError — only Profiles board is guarded
  const result = await scoped.comment('card1', 'hello');
  assert.equal(result.id, 'act1');
});

// --- card moved into Originals after being read --------------------------

test('card moved into Originals after it was read: comment throws OriginalsWriteError', async () => {
  // First card() call returns the card in a normal list;
  // second (fresh lookup for comment) returns it in Originals.
  let callCount = 0;
  const { api } = makeStub({
    cardResult: () => {
      callCount++;
      if (callCount === 1) {
        // First read: card is in a normal list
        return makeCard({ id: 'card1', idBoard: PROFILES_BOARD, idList: 'list-normal', list: { id: 'list-normal', name: 'Open' } });
      }
      // Second read (fresh lookup for the write): card moved to Originals
      return makeCard({ id: 'card1', idBoard: PROFILES_BOARD, idList: 'orig-list', list: { id: 'orig-list', name: 'Originals' } });
    },
  });
  const scoped = scopeClient(api, { boards: [JOBS_BOARD, PROFILES_BOARD], profilesBoard: PROFILES_BOARD });

  // First read: should succeed
  const card = await scoped.card('card1');
  assert.equal(card.list.name, 'Open');

  // Now try to comment: the write guard does a fresh lookup and finds it in Originals
  await assert.rejects(() => scoped.comment('card1', 'hello'), OriginalsWriteError);
});

// --- ScopeError and OriginalsWriteError have expected properties ----------

test('ScopeError has target property', async () => {
  const { api } = makeStub();
  const scoped = scopeClient(api, { boards: ['board1'] });
  try {
    await scoped.board('board-other');
    assert.fail('should have thrown');
  } catch (err) {
    assert.ok(err instanceof ScopeError);
    assert.equal(err.target, 'board-other');
  }
});

test('OriginalsWriteError has cardId when thrown for a card write', async () => {
  const scoped = makeOriginalsScope();
  try {
    await scoped.comment('card1', 'hello');
    assert.fail('should have thrown');
  } catch (err) {
    assert.ok(err instanceof OriginalsWriteError);
    assert.equal(err.cardId, 'card1');
  }
});

test('OriginalsWriteError has listId when thrown for setListClosed', async () => {
  const { api } = makeStub({
    listResult: () => makeList({ id: 'orig-list', name: 'Originals', idBoard: PROFILES_BOARD }),
  });
  const scoped = scopeClient(api, { boards: [JOBS_BOARD, PROFILES_BOARD], profilesBoard: PROFILES_BOARD });
  try {
    await scoped.setListClosed('orig-list', true);
    assert.fail('should have thrown');
  } catch (err) {
    assert.ok(err instanceof OriginalsWriteError);
    assert.equal(err.listId, 'orig-list');
  }
});

// --- scopeUserBoards: required profilesBoard entry point -----------------

const SYSTEM_BOARD = 'system-board';

function makeUserBoards(): UserBoards {
  return { jobs: JOBS_BOARD, profiles: PROFILES_BOARD, system: SYSTEM_BOARD };
}

test('scopeUserBoards restricts to the three boards', async () => {
  const { api } = makeStub();
  const scoped = scopeUserBoards(api, makeUserBoards());
  // In-scope boards pass
  await scoped.board(JOBS_BOARD);
  await scoped.board(PROFILES_BOARD);
  await scoped.board(SYSTEM_BOARD);
  // Out-of-scope throws
  await assert.rejects(() => scoped.board('other-board'), ScopeError);
});

test('scopeUserBoards: Originals guard is always active (profilesBoard is required)', async () => {
  const { api } = makeStub({
    cardResult: makeOriginalsCard,
  });
  const scoped = scopeUserBoards(api, makeUserBoards());
  await assert.rejects(() => scoped.comment('card1', 'hello'), OriginalsWriteError);
});

// --- cardComments: id-addressed, one lookup ----------------------------------

test('cardComments on a foreign card throws ScopeError after one lookup', async () => {
  const { api, log } = makeStub({
    cardResult: () => makeCard({ id: 'card-other', idBoard: 'board-other' }),
  });
  const scoped = scopeClient(api, { boards: ['board1'] });
  await assert.rejects(() => scoped.cardComments('card-other'), ScopeError);
  assert.equal(log.filter((c) => c.method === 'card').length, 1, 'one lookup to check the board');
  assert.equal(log.filter((c) => c.method === 'cardComments').length, 0, 'no call when board is out of scope');
});

test('cardComments on an in-scope card passes through', async () => {
  const { api, log } = makeStub({
    cardResult: () => makeCard({ id: 'card1', idBoard: 'board1' }),
  });
  const scoped = scopeClient(api, { boards: ['board1'] });
  await scoped.cardComments('card1');
  assert.equal(log.filter((c) => c.method === 'cardComments').length, 1);
});

test('cardCloseActions: a foreign card throws ScopeError before the read; an in-scope card passes through', async () => {
  const foreign = makeStub({ cardResult: () => makeCard({ id: 'card-other', idBoard: 'board-other' }) });
  await assert.rejects(() => scopeClient(foreign.api, { boards: ['board1'] }).cardCloseActions('card-other'), ScopeError);
  assert.equal(foreign.log.filter((c) => c.method === 'cardCloseActions').length, 0);
  const own = makeStub({ cardResult: () => makeCard({ id: 'card1', idBoard: 'board1' }) });
  await scopeClient(own.api, { boards: ['board1'] }).cardCloseActions('card1');
  assert.equal(own.log.filter((c) => c.method === 'cardCloseActions').length, 1);
});

// --- boardComments: board-addressed, check before any request ----------------

test('boardComments on a foreign board throws before any request', async () => {
  const { api, log } = makeStub();
  const scoped = scopeClient(api, { boards: ['board1'] });
  await assert.rejects(() => scoped.boardComments('board-other', { since: '2026-01-01T00:00:00.000Z' }), ScopeError);
  assert.equal(log.length, 0, 'no requests should be made before scope check');
});

test('boardComments on an in-scope board passes through', async () => {
  const { api, log } = makeStub();
  const scoped = scopeClient(api, { boards: ['board1'] });
  await scoped.boardComments('board1', { since: '2026-01-01T00:00:00.000Z' });
  assert.equal(log.filter((c) => c.method === 'boardComments').length, 1);
});

// --- onboarding calls: scope checks ----------------------------------------

test('createWebhook on a board outside the scope throws ScopeError before any request', async () => {
  const { api, log } = makeStub();
  const scoped = scopeClient(api, { boards: ['board1'] });
  await assert.rejects(() => scoped.createWebhook('board-other', 'https://example.com/hook', 'desc'), ScopeError);
  assert.equal(log.length, 0, 'no requests should be made before scope check');
});

test('createWebhook on an in-scope board passes through', async () => {
  const { api, log } = makeStub();
  const scoped = scopeClient(api, { boards: ['board1'] });
  await scoped.createWebhook('board1', 'https://example.com/hook', 'desc');
  assert.equal(log.filter((c) => c.method === 'createWebhook').length, 1);
});

test('addBoardMember outside the scope throws ScopeError before any request', async () => {
  const { api, log } = makeStub();
  const scoped = scopeClient(api, { boards: ['board1'] });
  await assert.rejects(() => scoped.addBoardMember('board-other', 'member1'), ScopeError);
  assert.equal(log.length, 0, 'no requests should be made before scope check');
});

test('addBoardMember inside the scope passes through', async () => {
  const { api, log } = makeStub();
  const scoped = scopeClient(api, { boards: ['board1'] });
  await scoped.addBoardMember('board1', 'member1');
  assert.equal(log.filter((c) => c.method === 'addBoardMember').length, 1);
});

test('member is a read and passes through without a scope check', async () => {
  const { api, log } = makeStub();
  const scoped = scopeClient(api, { boards: ['board1'] });
  const result = await scoped.member('alice');
  assert.equal(result.username, 'alice');
  assert.equal(log.filter((c) => c.method === 'member').length, 1);
});

// --- moveCard guard ----------------------------------------------------------

function makeMoveSetup(opts: {
  cardBoard?: string;
  listBoard?: string;
  listName?: string;
  jobsBoard?: string;
}) {
  const cardBoard = opts.cardBoard ?? JOBS_BOARD;
  const listBoard = opts.listBoard ?? JOBS_BOARD;
  const listName = opts.listName ?? 'Closed';
  const { api, log } = makeStub({
    cardResult: () => makeCard({ id: 'card1', idBoard: cardBoard }),
    listResult: () => makeList({ id: 'list1', name: listName, idBoard: listBoard }),
  });
  const scope = {
    boards: [JOBS_BOARD, PROFILES_BOARD],
    ...(opts.jobsBoard !== undefined ? { jobsBoard: opts.jobsBoard } : {}),
  };
  return { api, log, scoped: scopeClient(api, scope) };
}

test('moveCard to Closed on the Jobs board passes', async () => {
  const { scoped, log } = makeMoveSetup({ jobsBoard: JOBS_BOARD, listName: 'Closed' });
  await scoped.moveCard('card1', 'list1');
  assert.equal(log.filter((c) => c.method === 'moveCard').length, 1);
});

test('moveCard to Irrelevant on the Jobs board passes', async () => {
  const { scoped, log } = makeMoveSetup({ jobsBoard: JOBS_BOARD, listName: 'Irrelevant' });
  await scoped.moveCard('card1', 'list1');
  assert.equal(log.filter((c) => c.method === 'moveCard').length, 1);
});

test('moveCard to To apply (restore) on the Jobs board passes', async () => {
  const { scoped, log } = makeMoveSetup({ jobsBoard: JOBS_BOARD, listName: 'To apply' });
  await scoped.moveCard('card1', 'list1');
  assert.equal(log.filter((c) => c.method === 'moveCard').length, 1);
});

test('moveCard to a run column (isRunColumnName) on the Jobs board passes', async () => {
  const { scoped, log } = makeMoveSetup({ jobsBoard: JOBS_BOARD, listName: 'Nov 10 · 01:00' });
  await scoped.moveCard('card1', 'list1');
  assert.equal(log.filter((c) => c.method === 'moveCard').length, 1);
});

test('moveCard to Applied on the Jobs board throws ScopeError before any write', async () => {
  const { scoped, log } = makeMoveSetup({ jobsBoard: JOBS_BOARD, listName: 'Applied' });
  await assert.rejects(() => scoped.moveCard('card1', 'list1'), ScopeError);
  assert.equal(log.filter((c) => c.method === 'moveCard').length, 0, 'no write when guard rejects');
});

test('moveCard to a list on another board throws ScopeError before any write', async () => {
  const { api, log } = makeStub({
    cardResult: () => makeCard({ id: 'card1', idBoard: JOBS_BOARD }),
    listResult: () => makeList({ id: 'list-other', name: 'Closed', idBoard: 'other-board' }),
  });
  const scoped = scopeClient(api, { boards: [JOBS_BOARD, PROFILES_BOARD, 'other-board'], jobsBoard: JOBS_BOARD });
  await assert.rejects(() => scoped.moveCard('card1', 'list-other'), ScopeError);
  assert.equal(log.filter((c) => c.method === 'moveCard').length, 0);
});

test('moveCard does fresh lookups: card and list are looked up, then the write fires', async () => {
  const { scoped, log } = makeMoveSetup({ jobsBoard: JOBS_BOARD, listName: 'Closed' });
  await scoped.moveCard('card1', 'list1');
  const cardLookups = log.filter((c) => c.method === 'card');
  const listLookups = log.filter((c) => c.method === 'list');
  const moves = log.filter((c) => c.method === 'moveCard');
  assert.equal(cardLookups.length, 1, 'one card lookup');
  assert.equal(listLookups.length, 1, 'one list lookup');
  assert.equal(moves.length, 1, 'one write');
  assert.ok(cardLookups[0]! && log.indexOf(cardLookups[0]!) < log.indexOf(moves[0]!), 'card lookup before write');
  assert.ok(listLookups[0]! && log.indexOf(listLookups[0]!) < log.indexOf(moves[0]!), 'list lookup before write');
});

test('moveCard with no jobsBoard in scope throws ScopeError before any lookup', async () => {
  const { api, log } = makeStub({
    cardResult: () => makeCard({ id: 'card1', idBoard: JOBS_BOARD }),
    listResult: () => makeList({ id: 'list1', name: 'Closed', idBoard: JOBS_BOARD }),
  });
  const scoped = scopeClient(api, { boards: [JOBS_BOARD] });
  await assert.rejects(() => scoped.moveCard('card1', 'list1'), ScopeError);
  assert.equal(log.filter((c) => c.method === 'card').length, 0, 'no lookup when jobsBoard absent');
  assert.equal(log.filter((c) => c.method === 'moveCard').length, 0, 'no write logged');
});

test('moveCard to a run-column-named list on the Profiles board (not Jobs board) throws ScopeError', async () => {
  const { api, log } = makeStub({
    cardResult: () => makeCard({ id: 'card1', idBoard: PROFILES_BOARD }),
    listResult: () => makeList({ id: 'list1', name: 'Nov 10 · 01:00', idBoard: PROFILES_BOARD }),
  });
  const scoped = scopeClient(api, { boards: [JOBS_BOARD, PROFILES_BOARD], jobsBoard: JOBS_BOARD });
  await assert.rejects(() => scoped.moveCard('card1', 'list1'), ScopeError);
  assert.equal(log.filter((c) => c.method === 'moveCard').length, 0, 'no write when board mismatch');
});

test('moveCard to a closed target list throws ScopeError', async () => {
  const { api, log } = makeStub({
    cardResult: () => makeCard({ id: 'card1', idBoard: JOBS_BOARD }),
    listResult: () => makeList({ id: 'list1', name: 'Closed', idBoard: JOBS_BOARD, closed: true }),
  });
  const scoped = scopeClient(api, { boards: [JOBS_BOARD, PROFILES_BOARD], jobsBoard: JOBS_BOARD });
  await assert.rejects(() => scoped.moveCard('card1', 'list1'), ScopeError);
  assert.equal(log.filter((c) => c.method === 'moveCard').length, 0);
});

test('moveCard accepts target list name case-insensitively (e.g. "closed" passes)', async () => {
  const { scoped, log } = makeMoveSetup({ jobsBoard: JOBS_BOARD, listName: 'closed' });
  await scoped.moveCard('card1', 'list1');
  assert.equal(log.filter((c) => c.method === 'moveCard').length, 1);
});
