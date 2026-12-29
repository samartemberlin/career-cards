import type { TList, TCard } from './api.ts';
import { DEAL_BREAKERS, NICE_TO_HAVE, PROFILE, ABOUT_ME, LISTS, answerOf } from '../config/cards.ts';
import type { CardKey, CardSpec } from '../config/cards.ts';
import type { CardRef, ConfigProblem } from './config.ts';
import { isProfileListName, isSharedListName, isCanonicalProfileListName, isSystemListName, isRunsListName, stripProfilePrefix, stripProfileEmoji } from './list-roles.ts';

export type BoardCard = { key: CardKey; name: string; text: string; ref: CardRef };
export type ProfileCards = { name: string; active: boolean; cards: BoardCard[] };
export type ProfilesBoard = {
  dealBreakers: BoardCard[];
  niceToHave: BoardCard[];
  profiles: ProfileCards[];
  cv: string;
  personalDetails: string[];
};

const norm = (s: string) => s.trim().toLowerCase();

function openCols(lists: TList[], cards: TCard[]): { list: TList; cards: TCard[] }[] {
  return lists
    .filter((l) => !l.closed)
    .sort((a, b) => a.pos - b.pos)
    .map((list) => ({
      list,
      cards: cards.filter((c) => !c.closed && c.idList === list.id).sort((a, b) => a.pos - b.pos),
    }));
}

function cardRef(card: TCard): CardRef {
  return { id: card.id, name: card.name, url: card.shortUrl, board: 'profiles' };
}

type Col = { name: string; cards: TCard[] };

function pickCard(col: Col, spec: CardSpec, problems: ConfigProblem[]): TCard | undefined {
  const found = col.cards.filter((c) => norm(c.name) === norm(spec.name));
  if (found.length > 1) {
    problems.push({
      message: `${found.length} cards titled "${spec.name}" in column "${col.name}", keep one: ${found.map((f) => f.shortUrl).join(', ')}`,
      where: `Profiles › ${col.name} › ${spec.name}`,
      card: cardRef(found[0]!),
    });
    return undefined;
  }
  if (!found.length && spec.required) {
    problems.push({
      message: `missing the "${spec.name}" card in column "${col.name}"`,
      where: `Profiles › ${col.name}`,
    });
    return undefined;
  }
  return found[0];
}

function toBoardCard(col: Col, spec: CardSpec, problems: ConfigProblem[]): BoardCard | undefined {
  const card = pickCard(col, spec, problems);
  if (!card) return undefined;
  const text = answerOf(spec, card.desc);
  if (spec.required && text === '') {
    problems.push({
      message: `the "${spec.name}" card is not filled in (it still holds only its questions)`,
      where: `Profiles › ${col.name} › ${spec.name}`,
      card: cardRef(card),
    });
  }
  return { key: spec.key, name: spec.name, text, ref: cardRef(card) };
}

/** Process personal details lines from the raw desc (before the whole-string trim of answerOf). */
function personalDetailsOf(spec: CardSpec, desc: string): string[] {
  const questionLines = new Set(spec.questions.map((q) => `_${q}_`));
  return desc
    .replace(/\r\n|\r/g, '\n')
    .split('\n')
    .filter((l) => !questionLines.has(l.trim()))
    .map((l) => (l.startsWith('- ') ? l.slice(2) : l.startsWith('* ') ? l.slice(2) : l))
    .filter((l) => l.trim() !== '');
}

function readFixedList(
  all: { list: TList; cards: TCard[] }[],
  listName: string,
  specs: CardSpec[],
  problems: ConfigProblem[],
  boardLabel = 'Profiles board',
): BoardCard[] {
  // Match bare name or the new canonical 👤-prefixed form (e.g. "About me" or "👤 About me").
  const col = all.find((x) => norm(stripProfileEmoji(x.list.name)) === norm(listName));
  if (!col) {
    problems.push({ message: `no "${listName}" column`, where: boardLabel });
    return [];
  }
  const c: Col = { name: col.list.name.trim(), cards: col.cards };
  return specs.flatMap((spec) => {
    const bc = toBoardCard(c, spec, problems);
    return bc ? [bc] : [];
  });
}

function readProfileCol(col: { list: TList; cards: TCard[] }, problems: ConfigProblem[], displayName?: string): ProfileCards {
  const listName = displayName ?? col.list.name.trim();
  const c: Col = { name: listName, cards: col.cards };

  const activeSpec = PROFILE.find((s) => s.key === 'active')!;
  const activeCard = pickCard(c, activeSpec, problems);
  let active = !activeCard;

  if (activeCard) {
    const text = answerOf(activeSpec, activeCard.desc).toLowerCase();
    if (!text.startsWith('yes') && !text.startsWith('no')) {
      problems.push({
        message: `the "${activeSpec.name}" card must start with yes or no`,
        where: `Profiles › ${listName} › ${activeSpec.name}`,
        card: cardRef(activeCard),
      });
    } else {
      active = text.startsWith('yes');
    }
  }

  const cards: BoardCard[] = [];
  if (active) {
    for (const spec of PROFILE.filter((s) => s.key !== 'active')) {
      const bc = toBoardCard(c, spec, problems);
      if (bc) cards.push(bc);
    }
  }

  return { name: listName, active, cards };
}

// Card names from all profile-card specs — used to detect ignored lists that look like profiles.
const PROFILE_SPEC_NAMES = new Set<string>([
  ...DEAL_BREAKERS, ...NICE_TO_HAVE, ...PROFILE, ...ABOUT_ME,
].map((s) => norm(s.name)));

/** Collects every problem, like readUserConfig; the caller throws ConfigInvalid.
 *  Pass `singleBoard: true` on the unified Settings board: only 👤-prefixed lists are profile columns,
 *  ⚙️ System/Runs lists are skipped, and other non-fixed lists emit a warning when they look like profiles. */
export function readProfilesBoard(
  lists: TList[],
  cards: TCard[],
  opts: { singleBoard?: boolean } = {},
): { board: ProfilesBoard | null; problems: ConfigProblem[]; warnings: string[] } {
  const { singleBoard = false } = opts;
  const problems: ConfigProblem[] = [];
  const warnings: string[] = [];
  const all = openCols(lists, cards);

  const FIXED = new Set([norm(LISTS.dealBreakers), norm(LISTS.niceToHave), norm(LISTS.aboutMe), 'originals']);

  // Check for duplicate fixed/shared list names before they are silently resolved by all.find().
  // In single-board mode also count 👤-prefixed forms as the same shared list.
  const FIXED_NAMES = [LISTS.dealBreakers, LISTS.niceToHave, LISTS.aboutMe];
  for (const name of FIXED_NAMES) {
    const matches = singleBoard
      ? all.filter((c) => isSharedListName(c.list.name) && norm(stripProfileEmoji(c.list.name)) === norm(name))
      : all.filter((c) => norm(c.list.name) === norm(name));
    if (matches.length > 1) {
      problems.push({ message: `two open columns named "${name}", rename or archive one`, where: singleBoard ? 'Settings board' : 'Profiles board' });
    }
  }

  const boardLabel = singleBoard ? 'Settings board' : 'Profiles board';

  // Profile column map: key is the stripped display name (lowercase) so duplicates are caught after prefix removal.
  const profileColMap = new Map<string, { list: TList; cards: TCard[]; displayName: string }>();
  const dupeKeys = new Set<string>();

  for (const col of all) {
    const rawName = col.list.name;
    const key = norm(rawName);
    if (key === 'originals') continue;

    if (singleBoard) {
      if (isSystemListName(rawName) || isRunsListName(rawName)) continue;
      if (isSharedListName(rawName)) continue; // bare or 👤-prefixed shared lists (Deal-breakers, Nice to have, About me)
      if (isProfileListName(rawName)) {
        // 👤-prefixed: canonical "👤 Profile: <name>" or legacy "👤 <name>"
        const displayName = stripProfilePrefix(rawName);
        if (displayName === '') {
          problems.push({ message: `list "${rawName.trim()}" has no profile name after the "👤 Profile:" prefix`, where: 'Settings board' });
          continue;
        }
        const displayKey = norm(displayName);
        if (profileColMap.has(displayKey)) {
          if (!dupeKeys.has(displayKey)) {
            problems.push({ message: `two open columns with the same profile name "${displayName}", rename or archive one`, where: 'Settings board' });
            dupeKeys.add(displayKey);
          }
        } else {
          if (!isCanonicalProfileListName(rawName)) {
            // Legacy "👤 <name>" form — still used but should be renamed
            warnings.push(`rename list "${displayName}" to "👤 Profile: ${displayName}"`);
          }
          profileColMap.set(displayKey, { ...col, displayName });
        }
        continue;
      }
      if (FIXED.has(key)) continue; // bare shared list names (backward compat)
      // Other lists on the Settings board are ignored; warn if they look like profiles.
      const hasProfileCard = col.cards.some((c) => PROFILE_SPEC_NAMES.has(norm(c.name)));
      if (hasProfileCard) {
        warnings.push(`list "${rawName.trim()}" looks like a profile; start its name with "👤 Profile: " to use it`);
      }
    } else {
      if (isSharedListName(rawName)) continue; // bare or 👤-prefixed shared list names
      const displayName = stripProfilePrefix(rawName);
      const displayKey = norm(displayName);
      if (profileColMap.has(displayKey)) {
        if (!dupeKeys.has(displayKey)) {
          problems.push({ message: `two open columns named "${profileColMap.get(displayKey)!.displayName}", rename or archive one`, where: boardLabel });
          dupeKeys.add(displayKey);
        }
      } else {
        profileColMap.set(displayKey, { ...col, displayName });
      }
    }
  }

  const dealBreakers = readFixedList(all, LISTS.dealBreakers, DEAL_BREAKERS, problems, boardLabel);
  const niceToHave = readFixedList(all, LISTS.niceToHave, NICE_TO_HAVE, problems, boardLabel);

  const profileCols = [...profileColMap.values()];

  if (profileCols.length === 0) {
    problems.push({ message: 'no profile column found', where: boardLabel });
  }

  const profiles = profileCols.map((col) => readProfileCol(col, problems, col.displayName));

  if (profiles.length > 0 && profiles.every((p) => !p.active)) {
    problems.push({ message: 'at least one profile must be active', where: boardLabel });
  }

  // About me: CV and Personal details.
  let cv = '';
  let personalDetails: string[] = [];
  const aboutMeCol = all.find((x) => norm(stripProfileEmoji(x.list.name)) === norm(LISTS.aboutMe));

  if (!aboutMeCol) {
    problems.push({ message: `no "${LISTS.aboutMe}" column`, where: boardLabel });
  } else {
    const c: Col = { name: LISTS.aboutMe, cards: aboutMeCol.cards };

    const cvSpec = ABOUT_ME.find((s) => s.key === 'cv')!;
    const cvCard = pickCard(c, cvSpec, problems);
    if (cvCard) {
      const answer = answerOf(cvSpec, cvCard.desc);
      if (answer === '') {
        problems.push({
          message: `the "${cvSpec.name}" card is not filled in (it still holds only its questions)`,
          where: `Profiles › ${LISTS.aboutMe} › ${cvSpec.name}`,
          card: cardRef(cvCard),
        });
      } else if (/^none\.?$/i.test(answer)) {
        problems.push({
          message: `the ${cvSpec.name} card must hold your CV`,
          where: `Profiles › ${LISTS.aboutMe} › ${cvSpec.name}`,
          card: cardRef(cvCard),
        });
      } else {
        cv = answer;
      }
    }

    const detSpec = ABOUT_ME.find((s) => s.key === 'details')!;
    const detCard = pickCard(c, detSpec, problems);
    if (detCard) {
      const answer = answerOf(detSpec, detCard.desc);
      if (answer === '') {
        problems.push({
          message: `the "${detSpec.name}" card is not filled in (it still holds only its questions)`,
          where: `Profiles › ${LISTS.aboutMe} › ${detSpec.name}`,
          card: cardRef(detCard),
        });
      } else {
        personalDetails = personalDetailsOf(detSpec, detCard.desc);
        if (personalDetails.length === 0) {
          problems.push({
            message: 'Personal details: list at least one item, one per line',
            where: `Profiles › ${LISTS.aboutMe} › ${detSpec.name}`,
            card: cardRef(detCard),
          });
        }
      }
    }
  }

  if (problems.length > 0) return { board: null, problems, warnings };
  return { board: { dealBreakers, niceToHave, profiles, cv, personalDetails }, problems: [], warnings };
}
