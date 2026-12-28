// What the onboarding tool would do to a user's boards. It creates what is missing and never edits.
// New users: two boards (Jobs + Settings). Existing three-board users: backward compat preserved.
import type { BotApi, TCard, TList } from '../../src/trello/api.ts';
import { TrelloError } from '../../src/trello/client.ts';
import { LISTS, answerOf, specOf } from '../../src/config/cards.ts';
import { ConfigInvalid, readSettings, readUserConfig } from '../../src/trello/config.ts';
import type { ConfigProblem } from '../../src/trello/config.ts';
import type { BoardLayout, CardSpec } from '../sample/layout.ts';
import { starterLayout } from './starter.ts';
import { isSystemListName, isRunsListName, isSharedListName, isProfileListName, stripProfileEmoji, stripProfilePrefix } from '../../src/trello/list-roles.ts';

export type Role = 'jobs' | 'profiles' | 'system';
/** system is optional: absent → single-board mode (Settings board = profiles + system). */
export type BoardIds = { jobs: string; profiles: string; system?: string };

const ALL_ROLES: Role[] = ['jobs', 'profiles', 'system'];
const TITLE: Record<Role, string> = { jobs: 'Jobs', profiles: 'Settings', system: 'System' };
/** Legacy board title for the profiles board (accepted in name checks for existing three-board users). */
const PROFILES_TITLE_LEGACY = 'Profiles';

export type ObservedList = { name: string; cards: string[] };
/** `exists: false` with an `id` is an id that was given but that neither client could read. */
export type ObservedBoard =
  | { exists: false; id?: string }
  | { exists: true; id: string; name: string; permissionLevel: string; closed: boolean; members: string[]; lists: ObservedList[] };

export type Observed = {
  bot: string;
  /** The account that holds the owner client, which creates boards; the bot when no owner token is given. */
  owner: string;
  boards: Record<Role, ObservedBoard>;
  /** True when no separate system board id was given (Settings board = profiles + system). */
  singleBoard: boolean;
  /** From the Settings card; undefined when the card is missing or unreadable. */
  allowedMembers?: string[];
  /** Answer lines on About me › Personal details; undefined when the card is missing. */
  personalDetails?: number;
  /** readUserConfig's problems ([] when it passes), or only the Settings card's without a Profiles board; undefined without a System board. */
  config?: { problems: ConfigProblem[] };
};

export type Action =
  | { kind: 'createBoard'; board: Role; name: string }
  | { kind: 'addMember'; board: Role; username: string }
  | { kind: 'createList'; board: Role; list: string }
  | { kind: 'createCard'; board: Role; list: string; card: CardSpec }
  | { kind: 'webhook'; board: Role; callbackURL: string };

export type OnboardPlan = { refuse: string[]; actions: Action[]; notes: string[] };

const norm = (s: string): string => s.trim().toLowerCase();
const PERSONAL_EMPTY = 'Personal details is empty: the run will refuse until it lists your name, email, phone';

/** Find an existing board list that matches a starter list by role-based rules (single-board mode)
 *  or exact case-insensitive name (three-board / jobs mode). */
function findExistingList(existingLists: ObservedList[], starterName: string, singleBoardProfiles: boolean): ObservedList | undefined {
  if (!singleBoardProfiles) return existingLists.find((l) => norm(l.name) === norm(starterName));
  if (isSharedListName(starterName)) {
    const bare = norm(stripProfileEmoji(starterName));
    return existingLists.find((l) => norm(stripProfileEmoji(l.name)) === bare);
  }
  if (isProfileListName(starterName)) {
    const profileName = norm(stripProfilePrefix(starterName));
    return existingLists.find((l) => isProfileListName(l.name) && norm(stripProfilePrefix(l.name)) === profileName);
  }
  if (isSystemListName(starterName)) return existingLists.find((l) => isSystemListName(l.name));
  if (isRunsListName(starterName)) return existingLists.find((l) => isRunsListName(l.name));
  return existingLists.find((l) => norm(l.name) === norm(starterName));
}

export function planOnboarding(o: { observed: Observed; owner: string; url?: string; name?: string }): OnboardPlan {
  const { observed } = o;
  const starter = starterLayout(o.owner);
  const refuse: string[] = [];
  const actions: Action[] = [];
  const notes: string[] = [];
  const members = [o.owner, observed.bot];
  const allowed = new Set([...members, observed.owner].map(norm));

  const { singleBoard } = observed;
  // Roles to process: in single-board mode skip the system role (it lives on the profiles/settings board).
  const roles: Role[] = singleBoard ? ['jobs', 'profiles'] : ALL_ROLES;

  const isSystemList = (name: string): boolean => isSystemListName(name) || isRunsListName(name);

  // In three-board mode, split settings lists into profile-only and system-only layouts.
  // Three-board deployments use bare list names (no emoji prefix), so strip them.
  const profilesLayout: BoardLayout = singleBoard
    ? starter.settings
    : {
      labels: [],
      lists: starter.settings.lists
        .filter((l) => !isSystemList(l.name))
        .map((l) => ({ ...l, name: l.name.startsWith('\u{1F464}') ? stripProfilePrefix(l.name) : l.name })),
    };
  const systemLayout: BoardLayout = { labels: [], lists: starter.settings.lists.filter((l) => isSystemList(l.name)) };

  const layoutFor = (role: Role): BoardLayout =>
    role === 'profiles' ? profilesLayout : role === 'jobs' ? starter.jobs : systemLayout;

  for (const role of roles) {
    const b = observed.boards[role];
    const t = TITLE[role];
    if (!b.exists) {
      if ((b as { id?: string }).id !== undefined) {
        refuse.push(`${t}: the board id given cannot be read by the bot or the owner (wrong id, or no access)`);
        continue;
      }
      actions.push({ kind: 'createBoard', board: role, name: `${o.name ?? 'career-cards'} · ${t}` });
      for (const m of members) if (norm(m) !== norm(observed.owner)) actions.push({ kind: 'addMember', board: role, username: m });
      for (const ls of layoutFor(role).lists) {
        actions.push({ kind: 'createList', board: role, list: ls.name });
        for (const card of ls.cards) actions.push({ kind: 'createCard', board: role, list: ls.name, card });
      }
      continue;
    }

    const before = refuse.length;
    if (b.permissionLevel !== 'private') refuse.push(`${t}: not private (${b.permissionLevel})`);
    if (b.closed) refuse.push(`${t}: closed`);
    for (const m of b.members) if (!allowed.has(norm(m))) refuse.push(`${t}: extra member ${m}`);
    // A board id from the wrong role (or someone else's board) is caught by its name.
    // Profiles board accepts both "Settings" (new) and "Profiles" (legacy three-board).
    const validNames = role === 'profiles'
      ? [` · ${t}`, ` · ${PROFILES_TITLE_LEGACY}`]
      : [` · ${t}`];
    if (!validNames.some((suffix) => b.name.endsWith(suffix))) {
      refuse.push(`${t}: the board is named "${b.name}", not "… · ${t}" (wrong id?)`);
    }
    if (refuse.length > before) continue;

    const have = new Set(b.members.map(norm));
    for (const m of members) if (!have.has(norm(m))) actions.push({ kind: 'addMember', board: role, username: m });

    // Check that required lists and cards exist; create missing ones.
    // For the system board in three-board mode: check cards anywhere on the board (old list names may differ).
    const checkAnywhere = !singleBoard && role === 'system';
    const anywhere = checkAnywhere ? new Set(b.lists.flatMap((l) => l.cards.map(norm))) : null;
    for (const ls of layoutFor(role).lists) {
      const existing = checkAnywhere ? undefined : findExistingList(b.lists, ls.name, singleBoard && role === 'profiles');
      if (!existing && !checkAnywhere) actions.push({ kind: 'createList', board: role, list: ls.name });
      const targetList = existing?.name ?? ls.name;
      const inList = new Set((existing?.cards ?? []).map(norm));
      for (const card of ls.cards) {
        const there = checkAnywhere ? anywhere!.has(norm(card.name)) : inList.has(norm(card.name));
        if (!there) actions.push({ kind: 'createCard', board: role, list: targetList, card });
      }
    }
  }

  if (o.url !== undefined) {
    const callbackURL = `${o.url.replace(/\/+$/, '')}/trello`;
    // Only register webhooks on distinct boards (jobs + settings/profiles, deduped).
    const webhookRoles = singleBoard ? (['jobs', 'profiles'] as Role[]) : ALL_ROLES;
    for (const role of webhookRoles) if (!refuse.some((r) => r.startsWith(`${TITLE[role]}:`))) actions.push({ kind: 'webhook', board: role, callbackURL });
  }

  if (observed.allowedMembers && !observed.allowedMembers.some((m) => norm(m) === norm(o.owner))) {
    notes.push(`Settings: allowed_members does not include ${o.owner}`);
  }
  const personalEmpty = !observed.personalDetails;
  if (personalEmpty) notes.push(PERSONAL_EMPTY);
  for (const p of observed.config?.problems ?? []) {
    if (personalEmpty && /personal details/i.test(p.where)) continue;
    notes.push(`${p.where}: ${p.message}${p.card ? ` (${p.card.url})` : ''}`);
  }

  return { refuse, actions, notes };
}

export const actionLine = (a: Action): string => {
  const t = TITLE[a.board];
  switch (a.kind) {
    case 'createBoard': return `${t}: create board "${a.name}"`;
    case 'addMember': return `${t}: add member ${a.username}`;
    case 'createList': return `${t}: create list "${a.list}"`;
    case 'createCard': return `${t}: create card "${a.card.name}" in "${a.list}"`;
    case 'webhook': return `${t}: webhook to ${a.callbackURL}`;
  }
};

/** Card descriptions are never printed: only titles. */
export function formatPlan(p: OnboardPlan): string {
  const section = (title: string, lines: string[]): string[] => [title, ...(lines.length ? lines : ['(none)']).map((l) => `  ${l}`)];
  return [
    ...section('Refused:', p.refuse),
    ...section('Will do:', p.actions.map(actionLine)),
    ...section('Check by hand:', p.notes),
  ].join('\n');
}

export type BoardReader = Pick<BotApi, 'me' | 'board' | 'boardMembers' | 'lists' | 'cards'>;

// Trello answers 401 for a private board the token's account is not a member of.
const noAccess = (e: unknown): boolean => e instanceof TrelloError && [401, 403, 404].includes(e.status);

type Read = { board: ObservedBoard; reader?: BoardReader; lists: TList[]; cards: TCard[] };

async function readOne(id: string, readers: BoardReader[]): Promise<Read> {
  for (const r of readers) {
    let b;
    try {
      b = await r.board(id);
    } catch (e) {
      if (noAccess(e)) continue;
      throw e;
    }
    const [members, lists, cards] = await Promise.all([r.boardMembers(id), r.lists(id, 'open'), r.cards(id, { filter: 'open', checklists: true })]);
    const open = lists.filter((l) => !l.closed).sort((x, y) => x.pos - y.pos);
    return {
      board: {
        exists: true, id, name: b.name, permissionLevel: b.prefs.permissionLevel, closed: b.closed,
        members: members.map((m) => m.username),
        lists: open.map((l) => ({
          name: l.name,
          cards: cards.filter((c) => !c.closed && c.idList === l.id).sort((x, y) => x.pos - y.pos).map((c) => c.name),
        })),
      },
      reader: r, lists: open, cards,
    };
  }
  return { board: { exists: false, id }, lists: [], cards: [] };
}

/**
 * Reads only the boards whose ids are given, with the bot, or with the owner where the bot is not a member yet.
 * It never lists boards: the bot's token also sees real users' boards.
 */
export async function readBoards(owner: BoardReader, bot: BoardReader, ids: Partial<BoardIds>): Promise<Observed> {
  const readers = bot === owner ? [bot] : [bot, owner];
  const [botMe, ownerMe] = await Promise.all([bot.me(), owner.me()]);
  const read = {} as Record<Role, Read>;
  for (const role of ALL_ROLES) {
    const id = ids[role];
    read[role] = id === undefined ? { board: { exists: false }, lists: [], cards: [] } : await readOne(id, readers);
  }
  // In single-board mode, the system board is the same as the profiles board.
  const isSingleBoard = ids.system === undefined;
  const systemRead = isSingleBoard ? read.profiles : read.system;

  const observed: Observed = {
    bot: botMe.username,
    owner: ownerMe.username,
    boards: { jobs: read.jobs.board, profiles: read.profiles.board, system: systemRead.board },
    singleBoard: isSingleBoard,
  };

  const spec = specOf('details');
  const aboutMe = read.profiles.lists.find((l) => norm(stripProfileEmoji(l.name)) === norm(LISTS.aboutMe));
  const details = read.profiles.cards.find((c) => !c.closed && c.idList === aboutMe?.id && norm(c.name) === norm(spec.name));
  if (details) observed.personalDetails = answerOf(spec, details.desc).split('\n').filter((l) => l.trim()).length;

  const p = read.profiles.reader;
  const s = systemRead.reader;
  if (p || s) {
    const anyReader = p ?? s!;
    const lists = (boardId: string, f: 'open' | 'all') => anyReader.lists(boardId, f);
    const cards: BoardReader['cards'] = (boardId, o) => anyReader.cards(boardId, o);
    // In single-board mode, system = profiles board id.
    const systemId = ids.system ?? ids.profiles ?? '';
    const boards = { jobs: ids.jobs ?? '', profiles: ids.profiles ?? '', system: systemId };
    try {
      observed.allowedMembers = (await readSettings({ lists, cards }, boards)).allowed_members;
      if (!p) observed.config = { problems: [] };
    } catch (e) {
      if (!(e instanceof ConfigInvalid)) throw e;
      if (!p) observed.config = { problems: e.problems };
    }
    if (p) {
      try {
        await readUserConfig({ lists, cards }, boards);
        observed.config = { problems: [] };
      } catch (e) {
        if (!(e instanceof ConfigInvalid)) throw e;
        observed.config = { problems: e.problems };
      }
    }
  }
  return observed;
}
