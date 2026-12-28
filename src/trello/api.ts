import { z } from 'zod';

// Zod schemas for Trello API response shapes.
// Each schema uses .strip() (the default) to drop unknown fields at the boundary.
// Field lists match the `fields=` query parameters the client requests.

export const TMemberSchema = z.object({ id: z.string(), username: z.string() }).strip();
export type TMember = z.infer<typeof TMemberSchema>;

export const TBoardSchema = z.object({
  id: z.string(),
  name: z.string(),
  closed: z.boolean(),
  idOrganization: z.string().nullable(),
  prefs: z.object({
    permissionLevel: z.union([z.literal('private'), z.literal('org'), z.literal('public'), z.string()]),
  }).strip(),
}).strip();
export type TBoard = z.infer<typeof TBoardSchema>;

export const TLabelSchema = z.object({
  id: z.string(),
  name: z.string(),
  color: z.string().nullable(),
}).strip();
export type TLabel = z.infer<typeof TLabelSchema>;

export const TListSchema = z.object({
  id: z.string(),
  name: z.string(),
  closed: z.boolean(),
  pos: z.number(),
  idBoard: z.string(),
}).strip();
export type TList = z.infer<typeof TListSchema>;

export const TCheckItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  state: z.union([z.literal('complete'), z.literal('incomplete')]),
  pos: z.number(),
}).strip();
export type TCheckItem = z.infer<typeof TCheckItemSchema>;

export const TChecklistSchema = z.object({
  id: z.string(),
  name: z.string(),
  idCard: z.string(),
  idBoard: z.string().optional(),
  checkItems: z.array(TCheckItemSchema),
}).strip();
export type TChecklist = z.infer<typeof TChecklistSchema>;

export const TCardSchema = z.object({
  id: z.string(),
  name: z.string(),
  desc: z.string(),
  idList: z.string(),
  idBoard: z.string(),
  closed: z.boolean(),
  pos: z.number(),
  shortUrl: z.string(),
  checklists: z.array(TChecklistSchema).optional(),
}).strip();
export type TCard = z.infer<typeof TCardSchema>;

export const TCardWithListSchema = TCardSchema.extend({
  list: z.object({ id: z.string(), name: z.string() }).strip(),
}).strip();
export type TCardWithList = z.infer<typeof TCardWithListSchema>;

export type NewCard = {
  idList: string;
  name: string;
  desc: string;
  pos: 'top' | 'bottom' | number;
  idLabels?: string[];
  start?: string;
  due?: string;
};

/** Flattened from a Trello `commentCard` action. */
export const TCommentActionSchema = z.object({
  id: z.string(),
  idMemberCreator: z.string(),
  date: z.string(),
  memberCreator: z.object({ username: z.string() }).strip().optional(),
  data: z.object({
    text: z.string(),
    card: z.object({ id: z.string() }).strip(),
    board: z.object({ id: z.string() }).strip(),
  }).strip(),
}).strip().transform((a) => ({
  id: a.id,
  idMemberCreator: a.idMemberCreator,
  username: a.memberCreator?.username,
  date: a.date,
  text: a.data.text,
  cardId: a.data.card.id,
  boardId: a.data.board.id,
}));
export type TComment = z.infer<typeof TCommentActionSchema>;

/** Flattened from a Trello `updateCard:idList` or `createCard` action: who placed a card into a list, and which list. */
export type TListChangeAction = { id: string; idMemberCreator: string; date: string; listAfterId: string; listAfterName: string; actionType?: 'createCard' | 'updateCard:idList' };
export const TListChangeActionSchema = z.object({
  id: z.string(),
  idMemberCreator: z.string(),
  date: z.string(),
  type: z.string().optional(),
  data: z.object({
    // listAfter is absent on moveCardToBoard (inter-board moves): those entries are dropped by the caller.
    listAfter: z.object({ id: z.string(), name: z.string() }).strip().optional(),
    listBefore: z.object({ id: z.string(), name: z.string() }).strip().optional(),
    // list is present on createCard actions.
    list: z.object({ id: z.string(), name: z.string() }).strip().optional(),
  }).strip(),
}).strip().transform((a): TListChangeAction | null => {
  if (a.data.listAfter) {
    return { id: a.id, idMemberCreator: a.idMemberCreator, date: a.date, listAfterId: a.data.listAfter.id, listAfterName: a.data.listAfter.name, actionType: 'updateCard:idList' };
  }
  if (a.data.list && a.type === 'createCard') {
    return { id: a.id, idMemberCreator: a.idMemberCreator, date: a.date, listAfterId: a.data.list.id, listAfterName: a.data.list.name, actionType: 'createCard' };
  }
  return null;
});

export interface TrelloApi {
  me(): Promise<TMember>;
  member(idOrUsername: string): Promise<TMember>;
  board(id: string): Promise<TBoard>;
  boardMembers(id: string): Promise<TMember[]>;
  organizationMembers(orgId: string): Promise<TMember[]>;
  /** GET /members/me/organizations — workspaces, not boards */
  myOrganizations(): Promise<{ id: string; displayName: string }[]>;
  lists(boardId: string, filter: 'open' | 'all'): Promise<TList[]>;
  list(id: string): Promise<TList>;
  cards(boardId: string, opts: { filter: 'open' | 'all'; checklists?: boolean; before?: string; limit?: number }): Promise<TCard[]>;
  /** Open and archived cards, paged by 1,000 */
  allCards(boardId: string): Promise<TCard[]>;
  /** GET /lists/{id}/cards?filter=all — open and archived cards in one list */
  listCards(listId: string): Promise<TCard[]>;
  /** GET /cards/{id} with list=true&list_fields=name */
  card(id: string): Promise<TCardWithList>;
  checklist(id: string): Promise<TChecklist>;
  labels(boardId: string): Promise<TLabel[]>;
  createLabel(boardId: string, name: string, color: string): Promise<TLabel>;
  /** defaultLists=false, prefs_permissionLevel=private */
  createBoard(name: string, idOrganization: string): Promise<TBoard>;
  createList(boardId: string, name: string, pos: 'top' | 'bottom' | number): Promise<TList>;
  setListClosed(listId: string, closed: boolean): Promise<TList>;
  createCard(c: NewCard): Promise<TCard>;
  setCardClosed(cardId: string, closed: boolean): Promise<TCard>;
  moveCard(cardId: string, listId: string): Promise<TCard>;
  /** text in the JSON body, not the query */
  comment(cardId: string, text: string): Promise<{ id: string }>;
  /** multipart, text/markdown */
  attachText(cardId: string, name: string, text: string): Promise<{ id: string }>;
  createChecklist(cardId: string, name: string): Promise<TChecklist>;
  addCheckItem(checklistId: string, name: string, checked?: boolean): Promise<TCheckItem>;
  /** GET /cards/{id}/actions?filter=commentCard&limit=50&memberCreator=true — newest first */
  cardComments(cardId: string, o?: { limit?: number; pageSize?: number }): Promise<TComment[]>;
  /** GET /cards/{id}/actions?filter=updateCard:idList — newest first, up to 50 */
  cardListActions(cardId: string): Promise<TListChangeAction[]>;
  /** GET /boards/{id}/actions?filter=commentCard&since=...&limit=1000 — newest first */
  boardComments(boardId: string, o: { since: string }): Promise<TComment[]>;
  /** GET /boards/{id}/actions?filter=updateCard:desc&since=...&limit=50 — newest first */
  boardDescActions(boardId: string, o: { since: string }): Promise<Array<{ card: string; at: string; listName: string | undefined }>>;
  /** PUT /boards/{id}/members/{memberId}?type=normal — adds the member as a normal member */
  addBoardMember(boardId: string, memberId: string): Promise<void>;
  /** POST /webhooks — idModel, callbackURL, description in the JSON body.
   *  Throws WebhookExists when Trello returns its "already exists" 400. */
  createWebhook(idModel: string, callbackURL: string, description: string): Promise<{ id: string }>;
  /** GET /tokens/{token}/webhooks — all webhooks registered under this client's token. */
  tokenWebhooks(): Promise<{ id: string; idModel: string; callbackURL: string }[]>;
  /** DELETE /webhooks/{id} — removes the webhook. */
  deleteWebhook(id: string): Promise<void>;
  /** GET /actions/{id} — returns the raw action object for parseWebhook. */
  action(id: string): Promise<unknown>;
}

/** The only Trello surface `src/` sees. It can create, archive, move and comment, and cannot change an existing card:
 *  no checklists, no list close, `attachText` only on a card this same client just created. */
export type BotApi = Pick<
  TrelloApi,
  | 'me' | 'board' | 'boardMembers' | 'lists' | 'list' | 'cards' | 'allCards' | 'listCards' | 'card' | 'checklist' | 'labels'
  | 'createLabel' | 'createList' | 'createCard' | 'comment' | 'attachText'
  | 'cardComments' | 'boardComments' | 'boardDescActions'
> & {
  archiveCard(cardId: string): Promise<TCard>;
  moveCard(cardId: string, listId: string): Promise<TCard>;
  /** GET /cards/{id}/actions?filter=updateCard:idList — newest first */
  cardListActions(cardId: string): Promise<TListChangeAction[]>;
  /** GET /actions/{id} — returns the raw action object for parseWebhook. */
  action(id: string): Promise<unknown>;
};
