import test from 'node:test';
import assert from 'node:assert/strict';
import { createTrelloClient } from '../../src/trello/client.ts';
import { FakeTrello } from '../support/fake-trello.ts';
import { seedLayout } from '../support/seed-layout.ts';
import { readProfilesBoard } from '../../src/trello/profiles-board.ts';
import { SAMPLE_PROFILES, starterProfiles } from '../../tools/sample/profiles.ts';
import { LAYOUT } from '../../tools/sample/layout.ts';
import { DEAL_BREAKERS, NICE_TO_HAVE, PROFILE, ABOUT_ME, LISTS, templateOf, specOf } from '../../src/config/cards.ts';
import { readUserConfig } from '../../src/trello/config.ts';
import type { TList, TCard } from '../../src/trello/api.ts';
import type { BoardLayout } from '../../tools/sample/layout.ts';

async function setup(layout: BoardLayout = SAMPLE_PROFILES): Promise<{ lists: TList[]; cards: TCard[] }> {
  const fake = new FakeTrello();
  const boardId = await seedLayout(fake, layout);
  const client = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  const [lists, cards] = await Promise.all([
    client.lists(boardId, 'open'),
    client.cards(boardId, { filter: 'open' }),
  ]);
  return { lists, cards };
}

const norm = (s: string) => s.trim().toLowerCase();

// ── happy path ─────────────────────────────────────────────────────────────

test('SAMPLE_PROFILES reads with no problems', async () => {
  const { lists, cards } = await setup();
  const { board, problems } = readProfilesBoard(lists, cards);

  assert.equal(problems.length, 0, `unexpected problems: ${problems.map((p) => p.message).join(', ')}`);
  assert.ok(board !== null);
  assert.equal(board.profiles.length, 2);
  assert.equal(board.profiles.filter((p) => p.active).length, 1);
  assert.equal(board.personalDetails.length, 5);

  const whereCard = board.dealBreakers.find((c) => c.key === 'where');
  assert.ok(whereCard, 'where card missing');
  assert.equal(whereCard.text, 'Berlin, onsite or hybrid. Remote is fine anywhere in Germany or the EU, but only full-time. Not Munich.');
});

test('starter yields 12 "not filled in" problems, none for examples card', async () => {
  const { lists, cards } = await setup(starterProfiles());
  const { problems } = readProfilesBoard(lists, cards);

  assert.equal(problems.length, 12, `got ${problems.length} problems: ${problems.map((p) => p.message).join('\n')}`);
  for (const p of problems) {
    assert.ok(p.message.includes('not filled in'), `unexpected problem: ${p.message}`);
  }
  const examplesSpec = specOf('examples');
  assert.ok(!problems.some((p) => p.message.includes(examplesSpec.name)), 'examples card should not cause a problem');
});

// ── case-insensitive matching ─────────────────────────────────────────────

test('card found when its name differs only in case', async () => {
  const { lists, cards } = await setup();
  const whereCard = cards.find((c) => norm(c.name) === norm(DEAL_BREAKERS[0]!.name));
  assert.ok(whereCard);
  whereCard.name = whereCard.name.toUpperCase();
  const { board, problems } = readProfilesBoard(lists, cards);
  assert.equal(problems.length, 0, problems.map((p) => p.message).join(', '));
  assert.ok(board !== null);
  assert.ok(board.dealBreakers.length > 0);
});

test('unknown card name in a list is ignored', async () => {
  const { lists, cards } = await setup();
  const firstList = lists[0]!;
  cards.push({
    id: 'fake000000000000000000a1',
    name: 'This card name is not in the spec',
    desc: 'some content',
    idList: firstList.id,
    idBoard: 'fake-board',
    closed: false,
    pos: 999999,
    shortUrl: 'https://trello.com/c/unknown01',
  });
  const { board, problems } = readProfilesBoard(lists, cards);
  assert.equal(problems.length, 0, problems.map((p) => p.message).join(', '));
  assert.ok(board !== null);
});

test('closed profile list is ignored', async () => {
  const { lists, cards } = await setup();
  const profileList = lists.find((l) => norm(l.name) === 'content editor');
  assert.ok(profileList);
  profileList.closed = true;
  const { board, problems } = readProfilesBoard(lists, cards);
  // Only Copywriter (inactive) remains; "at least one profile must be active" fires
  assert.ok(problems.some((p) => p.message === 'at least one profile must be active'));
  assert.ok(board === null);
});

test('inactive profile with missing cards produces no problems', async () => {
  const { lists, cards } = await setup();
  // Keep only the Active card for the Copywriter (inactive) profile
  const copywriterList = lists.find((l) => norm(l.name) === 'copywriter');
  assert.ok(copywriterList);
  const copywriterCards = cards.filter((c) => c.idList === copywriterList.id);
  for (const card of copywriterCards) {
    if (norm(card.name) !== 'active') {
      cards.splice(cards.indexOf(card), 1);
    }
  }
  const { board, problems } = readProfilesBoard(lists, cards);
  assert.equal(problems.length, 0, problems.map((p) => p.message).join(', '));
  assert.ok(board !== null);
  const copywriter = board.profiles.find((p) => norm(p.name) === 'copywriter');
  assert.ok(copywriter);
  assert.equal(copywriter.active, false);
  assert.equal(copywriter.cards.length, 0);
});

// ── per-problem mutations ─────────────────────────────────────────────────

test('no "<list>" column', async () => {
  const { lists, cards } = await setup();
  const filtered = lists.filter((l) => norm(l.name) !== norm(LISTS.dealBreakers));
  const { problems } = readProfilesBoard(filtered, cards);
  assert.ok(problems.some((p) => p.message === `no "${LISTS.dealBreakers}" column`), JSON.stringify(problems));
});

test('missing required card in a column', async () => {
  const { lists, cards } = await setup();
  const whereSpec = DEAL_BREAKERS[0]!;
  const idx = cards.findIndex((c) => norm(c.name) === norm(whereSpec.name));
  assert.ok(idx >= 0);
  cards.splice(idx, 1);
  const { problems } = readProfilesBoard(lists, cards);
  const dbList = lists.find((l) => norm(l.name) === norm(LISTS.dealBreakers))!;
  assert.ok(problems.some((p) =>
    p.message === `missing the "${whereSpec.name}" card in column "${dbList.name.trim()}"`,
  ), JSON.stringify(problems));
});

test('duplicate cards in a column', async () => {
  const { lists, cards } = await setup();
  const whereSpec = DEAL_BREAKERS[0]!;
  const original = cards.find((c) => norm(c.name) === norm(whereSpec.name))!;
  cards.push({
    ...original,
    id: 'fake000000000000000000a2',
    shortUrl: 'https://trello.com/c/dupe0001',
    pos: original.pos + 1,
  });
  const { problems } = readProfilesBoard(lists, cards);
  assert.ok(
    problems.some((p) => p.message.startsWith(`2 cards titled "${whereSpec.name}" in column`)),
    JSON.stringify(problems),
  );
  assert.ok(problems.some((p) => p.message.includes(original.shortUrl)));
});

test('required card is not filled in', async () => {
  const { lists, cards } = await setup();
  const whereSpec = DEAL_BREAKERS[0]!;
  const card = cards.find((c) => norm(c.name) === norm(whereSpec.name))!;
  card.desc = templateOf(whereSpec);
  const { problems } = readProfilesBoard(lists, cards);
  assert.ok(
    problems.some((p) => p.message === `the "${whereSpec.name}" card is not filled in (it still holds only its questions)`),
    JSON.stringify(problems),
  );
});

test('Active card must start with yes or no', async () => {
  const { lists, cards } = await setup();
  const activeSpec = PROFILE.find((s) => s.key === 'active')!;
  const activeCard = cards.find((c) => norm(c.name) === 'active' &&
    lists.find((l) => l.id === c.idList && norm(l.name) === 'content editor'));
  assert.ok(activeCard);
  activeCard.desc = 'maybe';
  const { problems } = readProfilesBoard(lists, cards);
  assert.ok(
    problems.some((p) => p.message === `the "${activeSpec.name}" card must start with yes or no`),
    JSON.stringify(problems),
  );
});

test('two open columns with same name', async () => {
  const { lists, cards } = await setup();
  const contentEditorList = lists.find((l) => norm(l.name) === 'content editor')!;
  lists.push({
    id: 'fake000000000000000000b1',
    name: 'Content editor',
    closed: false,
    pos: contentEditorList.pos + 1,
    idBoard: contentEditorList.idBoard,
  });
  const { problems } = readProfilesBoard(lists, cards);
  assert.ok(
    problems.some((p) => p.message === `two open columns named "Content editor", rename or archive one`),
    JSON.stringify(problems),
  );
});

test('no profile column found', async () => {
  const { lists, cards } = await setup();
  const fixedNames = new Set([norm(LISTS.dealBreakers), norm(LISTS.niceToHave), norm(LISTS.aboutMe), 'originals']);
  const profileListIds = new Set(
    lists.filter((l) => !fixedNames.has(norm(l.name))).map((l) => l.id),
  );
  const filteredLists = lists.filter((l) => !profileListIds.has(l.id));
  const filteredCards = cards.filter((c) => !profileListIds.has(c.idList));
  const { problems } = readProfilesBoard(filteredLists, filteredCards);
  assert.ok(
    problems.some((p) => p.message === 'no profile column found'),
    JSON.stringify(problems),
  );
});

test('at least one profile must be active', async () => {
  const { lists, cards } = await setup();
  for (const card of cards) {
    if (norm(card.name) === 'active') card.desc = 'no';
  }
  const { problems } = readProfilesBoard(lists, cards);
  assert.ok(
    problems.some((p) => p.message === 'at least one profile must be active'),
    JSON.stringify(problems),
  );
});

test('Personal details: list at least one item, one per line', async () => {
  const { lists, cards } = await setup();
  const detailsSpec = ABOUT_ME.find((s) => s.key === 'details')!;
  const detailsCard = cards.find((c) => norm(c.name) === norm(detailsSpec.name))!;
  // Template question + a bare bullet "- " with no content.
  // answerOf strips the question and trims "- " to "-" (non-empty → no "not filled in").
  // personalDetailsOf sees "- " with its trailing space intact → strips prefix → "" → blank → drops.
  detailsCard.desc = `${templateOf(detailsSpec)}\n- `;
  const { problems } = readProfilesBoard(lists, cards);
  assert.ok(
    problems.some((p) => p.message === 'Personal details: list at least one item, one per line'),
    JSON.stringify(problems),
  );
});

// ── about me: CV ──────────────────────────────────────────────────────────

test('ProfilesBoard.cv is the user text without the template question', async () => {
  const { lists, cards } = await setup();
  const cvSpec = specOf('cv');
  const cvCard = cards.find((c) => norm(c.name) === norm(cvSpec.name))!;
  cvCard.desc = `${templateOf(cvSpec)}\nEditor, 5 years at a magazine.`;
  const { board, problems } = readProfilesBoard(lists, cards);
  assert.equal(problems.length, 0);
  assert.ok(board !== null);
  assert.equal(board.cv, 'Editor, 5 years at a magazine.');
});

test('a CV card that says only "none" is a problem', async () => {
  const { lists, cards } = await setup();
  const cvSpec = specOf('cv');
  const cvCard = cards.find((c) => norm(c.name) === norm(cvSpec.name))!;
  cvCard.desc = `${templateOf(cvSpec)}\nNone.`;
  const { board, problems } = readProfilesBoard(lists, cards);
  assert.equal(board, null);
  assert.deepEqual(problems.map((p) => p.message), ['the CV card must hold your CV']);
});

test('the CV question asks for the CV text, with no "none" hint', () => {
  const q = specOf('cv').questions.join('\n');
  assert.match(q, /CV/);
  assert.doesNotMatch(q, /none|shared/i);
});

// ── single-board mode ──────────────────────────────────────────────────────

/** Build a single-board layout: 👤-prefixed shared lists + 👤 Profile: <name> lists + ⚙️ System + ⚙️ Runs. */
function singleBoardLayout(profileListNames: string[] = ['👤 Profile: My profile']): BoardLayout {
  const profileLists = profileListNames.map((name) => ({
    name,
    cards: [
      ...PROFILE.filter((s) => s.key !== 'active').map((s) => ({
        name: s.name,
        desc: `${templateOf(s)}\nSome answer here, not just the template.`,
      })),
    ],
  }));
  return {
    labels: [],
    lists: [
      { name: `👤 ${LISTS.dealBreakers}`, cards: DEAL_BREAKERS.map((s) => ({ name: s.name, desc: `${templateOf(s)}\nSome content here.` })) },
      { name: `👤 ${LISTS.niceToHave}`, cards: NICE_TO_HAVE.map((s) => ({ name: s.name, desc: `${templateOf(s)}\nSome content here.` })) },
      ...profileLists,
      { name: `👤 ${LISTS.aboutMe}`, cards: [
        { name: ABOUT_ME.find(s => s.key === 'cv')!.name, desc: '# My CV\n\nContent editor in Berlin.\n\n## Experience\n- 2023–now: Some job' },
        { name: ABOUT_ME.find(s => s.key === 'details')!.name, desc: 'Example Person\nexample@example.com\n+49 30 1234567' },
      ]},
      { name: '⚙️ System', cards: [
        { name: 'Settings', desc: '```yaml\nproviders: [claude]\n```' },
        { name: 'Sources', desc: '', checklists: [{ name: 'Add', items: [] }, { name: 'Drop', items: [] }] },
      ]},
      { name: '⚙️ Runs', cards: [
        { name: '✅ Dec 28 · 15:46 · manual · +4 cards', desc: 'career-cards-run: 2026-12-28T15:46:00.000Z ok' },
      ]},
    ],
  };
}

test('single-board mode: realistic layout reads correctly with canonical 👤 Profile: names', async () => {
  const fake = new FakeTrello();
  const boardId = await seedLayout(fake, singleBoardLayout(['👤 Profile: My profile']));
  const client = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  const [lists, cards] = await Promise.all([
    client.lists(boardId, 'open'),
    client.cards(boardId, { filter: 'open' }),
  ]);
  const { board, problems, warnings } = readProfilesBoard(lists, cards, { singleBoard: true });
  assert.equal(problems.length, 0, `unexpected problems: ${problems.map(p => p.message).join(', ')}`);
  assert.ok(board !== null);
  assert.equal(board.profiles.length, 1);
  assert.equal(board.profiles[0]!.name, 'My profile');
  assert.equal(board.profiles[0]!.active, true);
  assert.equal(warnings.length, 0, `unexpected warnings: ${warnings.join(', ')}`);
});

test('single-board mode: three canonical 👤 Profile: lists all read and names are stripped', async () => {
  const fake = new FakeTrello();
  const boardId = await seedLayout(fake, singleBoardLayout([
    '👤 Profile: My profile', '👤 Profile: Freelance', '👤 Profile: Part-time',
  ]));
  const client = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  const [lists, cards] = await Promise.all([
    client.lists(boardId, 'open'),
    client.cards(boardId, { filter: 'open' }),
  ]);
  const { board, problems, warnings } = readProfilesBoard(lists, cards, { singleBoard: true });
  assert.equal(problems.length, 0, `unexpected problems: ${problems.map(p => p.message).join(', ')}`);
  assert.ok(board !== null);
  assert.equal(board.profiles.length, 3);
  assert.deepEqual(board.profiles.map(p => p.name), ['My profile', 'Freelance', 'Part-time']);
  assert.equal(warnings.length, 0, `unexpected warnings: ${warnings.join(', ')}`);
});

test('single-board mode: ⚙️ System and ⚙️ Runs lists are skipped (not treated as profiles)', async () => {
  const fake = new FakeTrello();
  const boardId = await seedLayout(fake, singleBoardLayout());
  const client = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  const [lists, cards] = await Promise.all([
    client.lists(boardId, 'open'),
    client.cards(boardId, { filter: 'open' }),
  ]);
  const { board } = readProfilesBoard(lists, cards, { singleBoard: true });
  assert.ok(board !== null);
  // Profile names must not include ⚙️ System or ⚙️ Runs
  assert.ok(!board.profiles.some(p => /system|runs/i.test(p.name)));
});

test('single-board mode: ignored list with profile-like card emits look-alike warning', async () => {
  const fake = new FakeTrello();
  const layout: BoardLayout = {
    ...singleBoardLayout(),
    lists: [
      ...singleBoardLayout().lists,
      // A list without 👤 prefix but with a profile card — should trigger warning
      { name: 'Old profile', cards: [{ name: 'My dream job', desc: 'Looking for a marketing role.' }] },
    ],
  };
  const boardId = await seedLayout(fake, layout);
  const client = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  const [lists, cards] = await Promise.all([
    client.lists(boardId, 'open'),
    client.cards(boardId, { filter: 'open' }),
  ]);
  const { warnings } = readProfilesBoard(lists, cards, { singleBoard: true });
  assert.ok(
    warnings.some(w => w.includes('Old profile') && w.includes('👤')),
    `expected look-alike warning, got: ${warnings.join(', ')}`,
  );
});

test('single-board mode: ignored list without profile-like cards emits no warning', async () => {
  const fake = new FakeTrello();
  const layout: BoardLayout = {
    ...singleBoardLayout(),
    lists: [
      ...singleBoardLayout().lists,
      { name: 'Notes', cards: [{ name: 'General notes', desc: 'Some notes here.' }] },
    ],
  };
  const boardId = await seedLayout(fake, layout);
  const client = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  const [lists, cards] = await Promise.all([
    client.lists(boardId, 'open'),
    client.cards(boardId, { filter: 'open' }),
  ]);
  const { warnings } = readProfilesBoard(lists, cards, { singleBoard: true });
  assert.equal(warnings.length, 0, `unexpected warnings: ${warnings.join(', ')}`);
});

test('single-board mode: 👤 About me is the canonical shared list form, not a warning', async () => {
  // "👤 About me" is now the canonical form; it should be treated as the shared About me list.
  const fake = new FakeTrello();
  const boardId = await seedLayout(fake, singleBoardLayout(['👤 Profile: My profile']));
  const client = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  const [lists, cards] = await Promise.all([
    client.lists(boardId, 'open'),
    client.cards(boardId, { filter: 'open' }),
  ]);
  const { board, problems, warnings } = readProfilesBoard(lists, cards, { singleBoard: true });
  assert.equal(problems.length, 0, `unexpected problems: ${problems.map(p => p.message).join(', ')}`);
  assert.ok(board !== null);
  assert.equal(warnings.length, 0, `unexpected warnings: ${warnings.join(', ')}`);
  // CV from the 👤 About me list should be found
  assert.ok(board.cv.length > 0, 'CV should be found under 👤 About me');
});

test('single-board mode: duplicate shared list (bare + 👤-prefixed) is a problem', async () => {
  // Having both "About me" and "👤 About me" resolves to two About me columns — a problem.
  const fake = new FakeTrello();
  const layout: BoardLayout = {
    ...singleBoardLayout(),
    lists: [
      ...singleBoardLayout().lists,
      { name: LISTS.aboutMe, cards: [] }, // extra bare-name duplicate
    ],
  };
  const boardId = await seedLayout(fake, layout);
  const client = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  const [lists, cards] = await Promise.all([
    client.lists(boardId, 'open'),
    client.cards(boardId, { filter: 'open' }),
  ]);
  const { problems } = readProfilesBoard(lists, cards, { singleBoard: true });
  assert.ok(
    problems.some(p => p.message.includes(LISTS.aboutMe) && p.message.includes('two open columns')),
    `expected duplicate shared list problem, got: ${problems.map(p => p.message).join(', ')}`,
  );
});

test('single-board mode: duplicate shared list is a problem', async () => {
  const fake = new FakeTrello();
  const layout: BoardLayout = {
    ...singleBoardLayout(),
    lists: [
      { name: LISTS.dealBreakers, cards: [] },
      { name: LISTS.dealBreakers, cards: [] }, // duplicate
      { name: LISTS.niceToHave, cards: NICE_TO_HAVE.map(s => ({ name: s.name, desc: `${templateOf(s)}\nSome content.` })) },
      { name: '👤 My profile', cards: PROFILE.filter(s => s.key !== 'active').map(s => ({ name: s.name, desc: `${templateOf(s)}\nSome content.` })) },
      { name: LISTS.aboutMe, cards: [
        { name: ABOUT_ME.find(s => s.key === 'cv')!.name, desc: '# CV' },
        { name: ABOUT_ME.find(s => s.key === 'details')!.name, desc: 'Example Person' },
      ]},
    ],
  };
  const boardId = await seedLayout(fake, layout);
  const client = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  const [lists, cards] = await Promise.all([
    client.lists(boardId, 'open'),
    client.cards(boardId, { filter: 'open' }),
  ]);
  const { problems } = readProfilesBoard(lists, cards, { singleBoard: true });
  assert.ok(
    problems.some(p => p.message.includes(LISTS.dealBreakers) && p.message.includes('two open columns')),
    `expected duplicate shared list problem, got: ${problems.map(p => p.message).join(', ')}`,
  );
});

test('three-board mode: duplicate shared list is still reported', async () => {
  // Regression guard for I2: three-board mode should also detect duplicate shared lists.
  const fake = new FakeTrello();
  const layout: BoardLayout = {
    ...SAMPLE_PROFILES,
    lists: [
      { name: LISTS.dealBreakers, cards: DEAL_BREAKERS.map(s => ({ name: s.name, desc: `${templateOf(s)}\nSome content.` })) },
      { name: LISTS.dealBreakers, cards: [] }, // duplicate
      ...SAMPLE_PROFILES.lists.filter(l => l.name !== LISTS.dealBreakers),
    ],
  };
  const boardId = await seedLayout(fake, layout);
  const client = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  const [lists, cards] = await Promise.all([
    client.lists(boardId, 'open'),
    client.cards(boardId, { filter: 'open' }),
  ]);
  const { problems } = readProfilesBoard(lists, cards);
  assert.ok(
    problems.some(p => p.message.includes(LISTS.dealBreakers) && p.message.includes('two open columns')),
    `expected duplicate shared list problem in three-board mode, got: ${problems.map(p => p.message).join(', ')}`,
  );
});

// ── Active card: optional, yes/no/garbage ────────────────────────────────────

test('missing Active card: profile is active by default', async () => {
  const { lists, cards } = await setup();
  // Remove the Active card from the active profile
  const activeSpec = specOf('active');
  const idx = cards.findIndex(c => c.name.trim().toLowerCase() === activeSpec.name.toLowerCase() &&
    c.desc.toLowerCase().startsWith('yes'));
  assert.ok(idx >= 0, 'could not find active=yes card');
  cards.splice(idx, 1);
  const { board, problems } = readProfilesBoard(lists, cards);
  assert.ok(board !== null, `unexpected problems: ${problems.map(p => p.message).join(', ')}`);
  // Profile that had "yes" active card is now active by default.
  assert.ok(board.profiles.some(p => p.active));
});

test('Active card "no": profile is inactive', async () => {
  const { lists, cards } = await setup();
  // Both profiles in SAMPLE_PROFILES: one is 'yes' (active), one is 'no' (inactive).
  const { board, problems } = readProfilesBoard(lists, cards);
  assert.equal(problems.length, 0);
  assert.ok(board !== null);
  assert.equal(board.profiles.filter(p => p.active).length, 1);
  assert.equal(board.profiles.filter(p => !p.active).length, 1);
});

test('Active card garbage text is a problem', async () => {
  const { lists, cards } = await setup();
  const activeSpec = specOf('active');
  // Set desc to only the question template lines (no "yes"/"no" answer) so answerOf returns "maybe"
  const questionTemplate = activeSpec.questions.map(q => `_${q}_`).join('\n');
  for (const card of cards) {
    if (card.name.trim().toLowerCase() === activeSpec.name.toLowerCase()) {
      card.desc = questionTemplate + '\nmaybe';
    }
  }
  const { problems } = readProfilesBoard(lists, cards);
  assert.ok(
    problems.some(p => p.message.includes('yes or no')),
    `expected yes/no problem, got: ${problems.map(p => p.message).join(', ')}`,
  );
});

test('Feedback card is never reported as missing or unexpected', async () => {
  // The Feedback card is gone since #113; it must not appear in problems or warnings even when present.
  // Use LAYOUT.profiles which already has a Feedback card in the "Content editor" list.
  const { lists, cards } = await setup(LAYOUT.profiles);
  // Confirm the Feedback card was seeded.
  assert.ok(cards.some(c => c.name === 'Feedback'), 'test setup: no Feedback card found');
  const { problems, warnings } = readProfilesBoard(lists, cards);
  const all = [...problems.map(p => p.message), ...warnings];
  assert.ok(!all.some(m => /feedback/i.test(m)), `unexpected Feedback mention: ${all.join(', ')}`);
});

// ── canonical vs legacy profile list names ────────────────────────────────────

test('single-board mode: canonical "👤 Profile: <name>" emits no notice', async () => {
  const fake = new FakeTrello();
  const boardId = await seedLayout(fake, singleBoardLayout(['👤 Profile: Coordination & events']));
  const client = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  const [lists, cards] = await Promise.all([
    client.lists(boardId, 'open'),
    client.cards(boardId, { filter: 'open' }),
  ]);
  const { board, problems, warnings } = readProfilesBoard(lists, cards, { singleBoard: true });
  assert.equal(problems.length, 0, `unexpected problems: ${problems.map(p => p.message).join(', ')}`);
  assert.ok(board !== null);
  assert.equal(board.profiles[0]!.name, 'Coordination & events');
  assert.equal(warnings.length, 0, `unexpected warnings: ${warnings.join(', ')}`);
});

test('single-board mode: legacy "👤 <name>" emits a rename notice', async () => {
  const fake = new FakeTrello();
  const boardId = await seedLayout(fake, singleBoardLayout(['👤 Coordination & events']));
  const client = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  const [lists, cards] = await Promise.all([
    client.lists(boardId, 'open'),
    client.cards(boardId, { filter: 'open' }),
  ]);
  const { board, problems, warnings } = readProfilesBoard(lists, cards, { singleBoard: true });
  assert.equal(problems.length, 0, `unexpected problems: ${problems.map(p => p.message).join(', ')}`);
  assert.ok(board !== null);
  assert.equal(board.profiles[0]!.name, 'Coordination & events');
  assert.ok(
    warnings.some(w => w.includes('Coordination & events') && w.includes('👤 Profile:')),
    `expected rename notice, got: ${warnings.join(', ')}`,
  );
});

test('single-board mode: "Profile:" matching is case-insensitive and space after colon optional', async () => {
  for (const listName of [
    '👤 Profile: My profile',
    '👤 profile: My profile',
    '👤 PROFILE: My profile',
    '👤 Profile:My profile',           // no space after colon
    '👤\uFE0F Profile: My profile',    // U+FE0F
  ]) {
    const fake = new FakeTrello();
    const boardId = await seedLayout(fake, singleBoardLayout([listName]));
    const client = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
    const [lists, cards] = await Promise.all([
      client.lists(boardId, 'open'),
      client.cards(boardId, { filter: 'open' }),
    ]);
    const { board, problems, warnings } = readProfilesBoard(lists, cards, { singleBoard: true });
    assert.equal(problems.length, 0, `${listName}: unexpected problems: ${problems.map(p => p.message).join(', ')}`);
    assert.ok(board !== null, `${listName}: board is null`);
    assert.equal(board.profiles[0]!.name, 'My profile', `${listName}: unexpected profile name`);
    assert.equal(warnings.length, 0, `${listName}: unexpected warnings: ${warnings.join(', ')}`);
  }
});

test('single-board mode: shared lists work with both bare and 👤-prefixed names', async () => {
  // Bare names still work (backward compat for boards not yet migrated)
  const fake = new FakeTrello();
  const baseLayout = singleBoardLayout(['👤 Profile: My profile']);
  const bareLayout: BoardLayout = {
    ...baseLayout,
    lists: baseLayout.lists.map((l) =>
      l.name.startsWith('👤 ') && !l.name.startsWith('👤 Profile:')
        ? { ...l, name: l.name.slice('👤 '.length) }  // strip 👤 prefix from shared lists
        : l,
    ),
  };
  const boardId = await seedLayout(fake, bareLayout);
  const client = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  const [lists, cards] = await Promise.all([
    client.lists(boardId, 'open'),
    client.cards(boardId, { filter: 'open' }),
  ]);
  const { board, problems, warnings } = readProfilesBoard(lists, cards, { singleBoard: true });
  assert.equal(problems.length, 0, `unexpected problems: ${problems.map(p => p.message).join(', ')}`);
  assert.ok(board !== null);
  assert.equal(warnings.length, 0, `unexpected warnings: ${warnings.join(', ')}`);
});

test('single-board mode: ignored list warning says "👤 Profile: " not just "👤"', async () => {
  const fake = new FakeTrello();
  const layout: BoardLayout = {
    ...singleBoardLayout(),
    lists: [
      ...singleBoardLayout().lists,
      { name: 'Old profile', cards: [{ name: 'My dream job', desc: 'Looking for a marketing role.' }] },
    ],
  };
  const boardId = await seedLayout(fake, layout);
  const client = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  const [lists, cards] = await Promise.all([
    client.lists(boardId, 'open'),
    client.cards(boardId, { filter: 'open' }),
  ]);
  const { warnings } = readProfilesBoard(lists, cards, { singleBoard: true });
  assert.ok(
    warnings.some(w => w.includes('Old profile') && w.includes('👤 Profile: ')),
    `expected warning with "👤 Profile: ", got: ${warnings.join(', ')}`,
  );
});

test('single-board mode: duplicate canonical profiles is a problem', async () => {
  // "👤 Profile: Alice" and "👤 profile: alice" resolve to the same profile name (case-insensitive)
  const fake = new FakeTrello();
  const layout = singleBoardLayout(['👤 Profile: Alice', '👤 profile: alice']);
  const boardId = await seedLayout(fake, layout);
  const client = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  const [lists, cards] = await Promise.all([
    client.lists(boardId, 'open'),
    client.cards(boardId, { filter: 'open' }),
  ]);
  const { problems } = readProfilesBoard(lists, cards, { singleBoard: true });
  assert.ok(
    problems.some(p => /alice/i.test(p.message) && p.message.includes('two open columns')),
    `expected duplicate profile problem, got: ${problems.map(p => p.message).join(', ')}`,
  );
});

// ── realistic migrated layout via readUserConfig ──────────────────────────────

test('realistic migrated layout reads via readUserConfig with system === profiles', async () => {
  // The exact layout specified in the brief:
  // 👤 Deal-breakers, 👤 Nice to have, 👤 Profile: Coordination & events,
  // 👤 Profile: Communications & publishing, 👤 Profile: Assistant & research support,
  // 👤 About me, ⚙️ System (Settings, Sources, Schedule), ⚙️ Runs
  const profileCards = (active: 'yes' | 'no') => PROFILE.filter(s => s.key !== 'active').map(s => ({
    name: s.name,
    desc: `${templateOf(s)}\nSome answer here, not just the template.`,
  })).concat([{ name: 'Active', desc: active }]);

  const layout: BoardLayout = {
    labels: [],
    lists: [
      { name: '👤 Deal-breakers', cards: DEAL_BREAKERS.map(s => ({ name: s.name, desc: `${templateOf(s)}\nSome content here.` })) },
      { name: '👤 Nice to have', cards: NICE_TO_HAVE.map(s => ({ name: s.name, desc: `${templateOf(s)}\nSome content here.` })) },
      { name: '👤 Profile: Coordination & events', cards: profileCards('yes') },
      { name: '👤 Profile: Communications & publishing', cards: profileCards('no') },
      { name: '👤 Profile: Assistant & research support', cards: profileCards('no') },
      { name: '👤 About me', cards: [
        { name: ABOUT_ME.find(s => s.key === 'cv')!.name, desc: '# My CV\n\nContent editor in Berlin.\n\n## Experience\n- 2023–now: Some job' },
        { name: ABOUT_ME.find(s => s.key === 'details')!.name, desc: 'Example Person\nexample@example.com\n+49 30 1234567' },
      ]},
      { name: '⚙️ System', cards: [
        { name: 'Settings', desc: '```yaml\nproviders: [claude]\ntimezone: Europe/Berlin\nallowed_members: [usera]\nbot_keyword: /bot\n```' },
        { name: 'Sources', desc: '', checklists: [{ name: 'Add', items: [] }, { name: 'Drop', items: [] }] },
        { name: 'Schedule', desc: 'Automation rule details here.' },
      ]},
      { name: '⚙️ Runs', cards: [] },
    ],
  };

  const fake = new FakeTrello();
  const boardId = await seedLayout(fake, layout);
  const client = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  const boards = { jobs: 'unused', profiles: boardId, system: boardId };
  const config = await readUserConfig(client, boards);
  assert.equal(config.board.profiles.length, 3);
  assert.deepEqual(config.board.profiles.map(p => p.name), [
    'Coordination & events',
    'Communications & publishing',
    'Assistant & research support',
  ]);
  assert.equal(config.board.profiles[0]!.active, true);
  assert.equal(config.board.profiles[1]!.active, false);
  assert.equal(config.board.profiles[2]!.active, false);
  assert.ok(config.board.cv.length > 0, 'CV should be found under 👤 About me');
  assert.ok(config.notices.length === 0, `unexpected notices: ${config.notices.join(', ')}`);
});

