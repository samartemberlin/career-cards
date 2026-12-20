// Scope guard for TrelloApi: restricts all calls to an allow-listed set of boards
// and prevents any write that would touch a list named "Originals" on the Profiles board.
// moveCard is additionally restricted to the Jobs board and a fixed set of target list names.
//
// Security boundary: the bot token can see boards belonging to other users.
// Every call that takes a board id is checked before any network request is made.
// Id-addressed reads (card, list, checklist) do one lookup to verify the board.
// Every write does a fresh lookup (never cached) so a card moved into Originals is caught.
import type { BotApi, TrelloApi, TCardWithList, TList } from './api.ts';
import { isMoveTargetName } from './cards.ts';

export class ScopeError extends Error {
  readonly target: string;
  constructor(target: string) {
    super(`Board ${target} is outside the allowed scope`);
    this.name = 'ScopeError';
    this.target = target;
  }
}

export class OriginalsWriteError extends Error {
  readonly cardId?: string;
  readonly listId?: string;
  constructor(o: { cardId?: string; listId?: string }) {
    super(
      o.cardId
        ? `Write to card ${o.cardId} rejected: card is in Originals on the Profiles board`
        : `Write to list ${o.listId} rejected: list is Originals on the Profiles board`,
    );
    this.name = 'OriginalsWriteError';
    this.cardId = o.cardId;
    this.listId = o.listId;
  }
}

export class ImmutableCardError extends Error {
  readonly cardId: string;
  constructor(cardId: string, why = 'the bot only changes cards it has just created') {
    super(`Write to card ${cardId} rejected: ${why}`);
    this.name = 'ImmutableCardError';
    this.cardId = cardId;
  }
}

/** A guard refused the call: the bug is in the caller, so it must end the run, never become a count or a warning. */
export function isGuardError(e: unknown): boolean {
  return e instanceof ScopeError || e instanceof OriginalsWriteError || e instanceof ImmutableCardError;
}

/** Returns true for any list name that trims to "originals" (case-insensitive). */
export function isOriginalsName(name: string): boolean {
  return name.trim().toLowerCase() === 'originals';
}

export type Scope = {
  /** Boards this client is allowed to touch. */
  boards: string[];
  /** If set, writes into any list named "Originals" on this board are blocked. */
  profilesBoard?: string;
  /** If set, moveCard requires both card and target to be on this board. */
  jobsBoard?: string;
};

/** The three boards that make up a user's career-cards workspace. */
export type UserBoards = { jobs: string; profiles: string; system: string };

/** Wraps api so that every call is restricted to the given scope.
 *  Board-addressed calls throw ScopeError before any request.
 *  Id-addressed reads verify the board with one lookup.
 *  Writes do a fresh lookup and throw ScopeError or OriginalsWriteError as needed. */
export function scopeClient(api: TrelloApi, scope: Scope): TrelloApi {
  const allowed = new Set(scope.boards);

  function assertBoard(boardId: string): void {
    if (!allowed.has(boardId)) throw new ScopeError(boardId);
  }

  async function verifyCard(cardId: string): Promise<TCardWithList> {
    const c = await api.card(cardId);
    assertBoard(c.idBoard);
    return c;
  }

  async function verifyList(listId: string): Promise<TList> {
    const l = await api.list(listId);
    assertBoard(l.idBoard);
    return l;
  }

  function assertNotOriginals(card: TCardWithList, cardId: string): void {
    if (
      scope.profilesBoard !== undefined &&
      card.idBoard === scope.profilesBoard &&
      isOriginalsName(card.list.name)
    ) {
      throw new OriginalsWriteError({ cardId });
    }
  }

  function assertListNotOriginals(list: TList): void {
    if (
      scope.profilesBoard !== undefined &&
      list.idBoard === scope.profilesBoard &&
      isOriginalsName(list.name)
    ) {
      throw new OriginalsWriteError({ listId: list.id });
    }
  }

  return {
    me: () => api.me(),
    member: (idOrUsername) => api.member(idOrUsername),
    myOrganizations: () => api.myOrganizations(),
    organizationMembers: (orgId) => api.organizationMembers(orgId),

    // Board-addressed: check before any request (async so the check is always a Promise rejection)
    board: async (id) => { assertBoard(id); return api.board(id); },
    boardMembers: async (id) => { assertBoard(id); return api.boardMembers(id); },
    lists: async (boardId, filter) => { assertBoard(boardId); return api.lists(boardId, filter); },
    cards: async (boardId, opts) => { assertBoard(boardId); return api.cards(boardId, opts); },
    allCards: async (boardId) => { assertBoard(boardId); return api.allCards(boardId); },
    listCards: async (listId) => {
      await verifyList(listId);
      return api.listCards(listId);
    },
    labels: async (boardId) => { assertBoard(boardId); return api.labels(boardId); },
    createLabel: async (boardId, name, color) => { assertBoard(boardId); return api.createLabel(boardId, name, color); },
    createList: async (boardId, name, pos) => { assertBoard(boardId); return api.createList(boardId, name, pos); },

    createBoard: async (_name, _idOrganization) => {
      throw new ScopeError('(new board)');
    },

    // Id-addressed reads: one lookup to verify board
    card: async (id) => {
      return verifyCard(id);
    },

    list: async (id) => {
      return verifyList(id);
    },

    checklist: async (id) => {
      const cl = await api.checklist(id);
      const c = await api.card(cl.idCard);
      assertBoard(c.idBoard);
      return cl;
    },

    // Writes: fresh lookup, then scope + Originals check

    setCardClosed: async (cardId, closed) => {
      const c = await api.card(cardId);
      assertBoard(c.idBoard);
      assertNotOriginals(c, cardId);
      return api.setCardClosed(cardId, closed);
    },

    moveCard: async (cardId, listId) => {
      if (scope.jobsBoard === undefined) throw new ScopeError(cardId);
      const c = await api.card(cardId);
      assertBoard(c.idBoard);
      assertNotOriginals(c, cardId);
      const l = await api.list(listId);
      assertBoard(l.idBoard);
      if (c.idBoard !== scope.jobsBoard) throw new ScopeError(c.idBoard);
      if (l.idBoard !== scope.jobsBoard) throw new ScopeError(l.idBoard);
      if (l.closed) throw new ScopeError(listId);
      if (!isMoveTargetName(l.name)) throw new ScopeError(listId);
      return api.moveCard(cardId, listId);
    },

    comment: async (cardId, text) => {
      const c = await api.card(cardId);
      assertBoard(c.idBoard);
      assertNotOriginals(c, cardId);
      return api.comment(cardId, text);
    },

    attachText: async (cardId, name, text) => {
      const c = await api.card(cardId);
      assertBoard(c.idBoard);
      assertNotOriginals(c, cardId);
      return api.attachText(cardId, name, text);
    },

    createChecklist: async (cardId, name) => {
      const c = await api.card(cardId);
      assertBoard(c.idBoard);
      assertNotOriginals(c, cardId);
      return api.createChecklist(cardId, name);
    },

    addCheckItem: async (checklistId, name, checked) => {
      const cl = await api.checklist(checklistId);
      const c = await api.card(cl.idCard);
      assertBoard(c.idBoard);
      assertNotOriginals(c, c.id);
      return api.addCheckItem(checklistId, name, checked);
    },

    setListClosed: async (listId, closed) => {
      const l = await api.list(listId);
      assertBoard(l.idBoard);
      assertListNotOriginals(l);
      return api.setListClosed(listId, closed);
    },

    createCard: async (c) => {
      const l = await api.list(c.idList);
      assertBoard(l.idBoard);
      assertListNotOriginals(l);
      return api.createCard(c);
    },

    cardComments: async (cardId, o) => {
      const c = await api.card(cardId);
      assertBoard(c.idBoard);
      return api.cardComments(cardId, o);
    },

    cardCloseActions: async (cardId) => {
      const c = await api.card(cardId);
      assertBoard(c.idBoard);
      return api.cardCloseActions(cardId);
    },

    cardListActions: async (cardId) => {
      const c = await api.card(cardId);
      assertBoard(c.idBoard);
      return api.cardListActions(cardId);
    },

    boardComments: async (boardId, o) => { assertBoard(boardId); return api.boardComments(boardId, o); },

    addBoardMember: async (boardId, memberId) => { assertBoard(boardId); return api.addBoardMember(boardId, memberId); },

    createWebhook: async (idModel, callbackURL, description) => { assertBoard(idModel); return api.createWebhook(idModel, callbackURL, description); },

    // token-level reads are not board-scoped; deletes are onboarding-only (use the raw client)
    tokenWebhooks: () => api.tokenWebhooks(),
    deleteWebhook: () => Promise.reject(new ScopeError('deleteWebhook is onboarding-only')),

    // action is not board-scoped: the caller re-checks the board after fetching
    action: (id) => api.action(id),
  };
}

/** Narrows a scoped client to `BotApi`. Members are listed one by one (never spread), so no `TrelloApi`
 *  method can leak through at runtime. Cards created through this instance are the only ones `attachText` accepts. */
export function scopeBotClient(api: TrelloApi, scope: Scope): BotApi {
  const inner = scopeClient(api, scope);
  const created = new Set<string>();

  return {
    me: () => inner.me(),
    board: (id) => inner.board(id),
    boardMembers: (id) => inner.boardMembers(id),
    lists: (boardId, filter) => inner.lists(boardId, filter),
    list: (id) => inner.list(id),
    cards: (boardId, opts) => inner.cards(boardId, opts),
    allCards: (boardId) => inner.allCards(boardId),
    listCards: (listId) => inner.listCards(listId),
    card: (id) => inner.card(id),
    checklist: (id) => inner.checklist(id),
    labels: (boardId) => inner.labels(boardId),
    createLabel: (boardId, name, color) => inner.createLabel(boardId, name, color),
    createList: (boardId, name, pos) => inner.createList(boardId, name, pos),
    comment: (cardId, text) => inner.comment(cardId, text),

    createCard: async (c) => {
      const card = await inner.createCard(c);
      created.add(card.id);
      return card;
    },

    attachText: async (cardId, name, text) => {
      if (!created.has(cardId)) throw new ImmutableCardError(cardId);
      return inner.attachText(cardId, name, text);
    },

    archiveCard: (cardId) => inner.setCardClosed(cardId, true),
    moveCard: (cardId, listId) => inner.moveCard(cardId, listId),

    cardComments: (cardId, o) => inner.cardComments(cardId, o),
    cardCloseActions: (cardId) => inner.cardCloseActions(cardId),
    cardListActions: (cardId) => inner.cardListActions(cardId),
    boardComments: (boardId, o) => inner.boardComments(boardId, o),

    action: (id) => inner.action(id),
  };
}

/** Entry point for src/: scopes the client to the user's three boards with Originals protection always on.
 * Use this instead of scopeBotClient when profilesBoard is known — it cannot be accidentally omitted. */
export function scopeUserBoards(api: TrelloApi, boards: UserBoards): BotApi {
  return scopeBotClient(api, {
    boards: [boards.jobs, boards.profiles, boards.system],
    profilesBoard: boards.profiles,
    jobsBoard: boards.jobs,
  });
}
