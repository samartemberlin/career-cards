import test from 'node:test';
import assert from 'node:assert/strict';
import { createTrelloClient } from '../../src/trello/client.ts';
import { scopeUserBoards } from '../../src/trello/scoped.ts';
import { ConfigInvalid, readSettings, readUserConfig } from '../../src/trello/config.ts';
import type { ConfigProblem, UserBoards } from '../../src/trello/config.ts';
import { FakeTrello } from '../support/fake-trello.ts';
import { seedLayout } from '../support/seed-layout.ts';
import { LAYOUT, sourcesCardDesc } from '../../tools/sample/layout.ts';
import type { BoardLayout } from '../../tools/sample/layout.ts';
import { DEAL_BREAKERS, NICE_TO_HAVE, PROFILE, ABOUT_ME, LISTS, templateOf, specOf } from '../../src/config/cards.ts';

type Boards = { profiles: BoardLayout; system: BoardLayout };

/** The sample Profiles and System boards, editable before the fake is seeded. */
async function setup(edit: (b: Boards) => void = () => {}) {
  const b: Boards = structuredClone({ profiles: LAYOUT.profiles, system: LAYOUT.system });
  edit(b);
  const fake = new FakeTrello();
  const boards: UserBoards = { jobs: 'fa4e00000000000000000fff', profiles: await seedLayout(fake, b.profiles), system: await seedLayout(fake, b.system) };
  fake.requests = [];
  const api = scopeUserBoards(createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} }), boards);
  return { fake, api, boards };
}

const cardIn = (b: BoardLayout, list: string, name: string) => b.lists.find((l) => l.name === list)!.cards.find((c) => c.name === name)!;
const settingsOf = (b: Boards) => cardIn(b.system, 'Config', 'Settings');

async function problemsOf(s: Awaited<ReturnType<typeof setup>>): Promise<ConfigProblem[]> {
  try {
    await readUserConfig(s.api, s.boards);
  } catch (e) {
    assert.ok(e instanceof ConfigInvalid, `expected ConfigInvalid, got ${String(e)}`);
    assert.equal(e.message.split('\n').length, e.problems.length);
    return e.problems;
  }
  assert.fail('expected ConfigInvalid');
}

test('reads the sample boards: Settings, Sources and the free-text Profiles board', async () => {
  const s = await setup();
  const config = await readUserConfig(s.api, s.boards);
  assert.deepEqual(config.board.profiles.map((p) => [p.name, p.active]), [['Content editor', true], ['Copywriter', false]]);
  assert.deepEqual(config.board.dealBreakers.map((c) => c.key), ['where', 'contract', 'languages', 'never']);
  assert.match(config.sharedCv, /^# Alex Example/);
  assert.equal(config.sharedCv, config.board.cv);
  assert.equal(config.personalDetails.length, 5);
  assert.deepEqual(config.settings.providers, ['claude', 'gemini']);
  assert.equal(config.settings.timezone, 'Europe/Berlin');
  assert.equal(config.sources.add[0]!.name, 'Example GmbH');
  assert.deepEqual(config.sources.drop, ['Old Example AG']);
  assert.ok(!config.board.profiles.some((p) => p.name === 'Old profile' || p.name === 'Originals'));
  assert.ok(!JSON.stringify(config).includes('(original)'));
  assert.equal(s.fake.requests.length, 4);
});

test('Settings with locations: a problem on the Settings card naming the key', async () => {
  const s = await setup((b) => { settingsOf(b).desc = '```yaml\nproviders: [gemini]\nlocations: []\n```'; });
  const problems = await problemsOf(s);
  assert.equal(problems.length, 1);
  assert.equal(problems[0]!.where, 'System › Settings');
  assert.match(problems[0]!.message, /'locations'/);
});

test('bad timezone points to the Settings card', async () => {
  const s = await setup((b) => { settingsOf(b).desc = settingsOf(b).desc.replace('Europe/Berlin', 'Europe/Atlantis'); });
  const problems = await problemsOf(s);
  assert.equal(problems.length, 1);
  assert.equal(problems[0]!.where, 'System › Settings');
  assert.equal(problems[0]!.card?.board, 'system');
  assert.match(problems[0]!.message, /Europe\/Atlantis/);
});

test('Settings with no YAML content at all is a problem', async () => {
  // Bare key: value without a fence is now parsed via fallback; test with pure prose (no known keys).
  const s = await setup((b) => { settingsOf(b).desc = 'Fill in your settings here.'; });
  const problems = await problemsOf(s);
  assert.equal(problems.length, 1);
  assert.equal(problems[0]!.where, 'System › Settings');
  assert.match(problems[0]!.message, /yaml/i);
});

test('unknown Sources checklist "Add company" is a problem on the Sources card', async () => {
  const s = await setup((b) => { cardIn(b.system, 'Config', 'Sources').checklists![0]!.name = 'Add company'; });
  const problems = await problemsOf(s);
  assert.equal(problems.length, 1);
  assert.equal(problems[0]!.where, 'System › Sources');
  assert.equal(problems[0]!.card?.name, 'Sources');
  assert.match(problems[0]!.message, /"Add company"/);
});

test('no Sources card means nothing added or dropped', async () => {
  const s = await setup((b) => {
    const config = b.system.lists.find((l) => l.name === 'Config')!;
    config.cards = config.cards.filter((c) => c.name !== 'Sources');
  });
  assert.deepEqual((await readUserConfig(s.api, s.boards)).sources, { add: [], drop: [] });
});

test('System and Profiles board problems are reported together, each with its card', async () => {
  const s = await setup((b) => {
    settingsOf(b).desc = settingsOf(b).desc.replace('providers: [claude, gemini]', 'providers: []');
    cardIn(b.system, 'Config', 'Sources').checklists![0]!.items[0] = 'No url here';
    cardIn(b.profiles, 'Content editor', 'My dream job').desc = '_Describe it in a few sentences: role, kind of company, what it does, pay, team._';
  });
  const problems = await problemsOf(s);
  assert.deepEqual(problems.map((p) => p.where), ['System › Settings', 'System › Sources', 'Profiles › Content editor › My dream job']);
  for (const p of problems) assert.match(p.card?.url ?? '', /^https:\/\/trello\.com\/c\//, `${p.where}: ${p.message}`);
});

test('readSettings returns Settings and throws ConfigInvalid naming the card', async () => {
  const s = await setup();
  const settings = await readSettings(s.api, s.boards);
  assert.deepEqual(settings.providers, ['claude', 'gemini']);
  assert.deepEqual(settings.allowed_members, ['samplebot']);
  assert.equal(settings.caps.model_per_day, 30);
  assert.ok(s.fake.requests.every((r) => r.path.includes(s.boards.system)), 'reads only the System board');

  const broken = await setup((b) => { settingsOf(b).desc = '```yaml\nproviders: [x\n```'; });
  const e = await readSettings(broken.api, broken.boards).catch((x: unknown) => x);
  assert.ok(e instanceof ConfigInvalid, `expected ConfigInvalid, got ${String(e)}`);
  assert.equal(e.problems.length, 1);
  assert.equal(e.problems[0]!.where, 'System › Settings');
  assert.match(e.problems[0]!.card!.url, /^https:\/\/trello\.com\//);

  const invalid = await setup((b) => { settingsOf(b).desc = '```yaml\nproviders: [x]\nscoring_cap: -1\n```'; });
  const e2 = await readSettings(invalid.api, invalid.boards).catch((x: unknown) => x);
  assert.ok(e2 instanceof ConfigInvalid);
  assert.deepEqual(e2.problems.map((p) => p.where), ['System › Settings']);
  assert.match(e2.problems[0]!.message, /scoring_cap/);
});

// ── YAML fence and no-fence parsing ──────────────────────────────────────────

test('parseYamlBlock: ```yml fence accepted', async () => {
  const s = await setup((b) => { settingsOf(b).desc = '```yml\nproviders: [claude]\n```'; });
  const config = await readUserConfig(s.api, s.boards);
  assert.deepEqual(config.settings.providers, ['claude']);
});

test('parseYamlBlock: bare ``` fence (no tag) accepted', async () => {
  const s = await setup((b) => { settingsOf(b).desc = '```\nproviders: [claude]\n```'; });
  const config = await readUserConfig(s.api, s.boards);
  assert.deepEqual(config.settings.providers, ['claude']);
});

test('parseYamlBlock: fence tag in any case accepted', async () => {
  const s = await setup((b) => { settingsOf(b).desc = '```YAML\nproviders: [claude]\n```'; });
  const config = await readUserConfig(s.api, s.boards);
  assert.deepEqual(config.settings.providers, ['claude']);
});

test('parseYamlBlock: prose before and after fence is ignored', async () => {
  const s = await setup((b) => {
    settingsOf(b).desc = 'Settings for the run.\n```yaml\nproviders: [claude]\n```\nEdit the block above.';
  });
  const config = await readUserConfig(s.api, s.boards);
  assert.deepEqual(config.settings.providers, ['claude']);
});

test('parseYamlBlock: no-fence line fallback with known keys', async () => {
  const s = await setup((b) => {
    settingsOf(b).desc = 'Here are my settings:\nproviders: [claude]\ntimezone: Europe/Berlin';
  });
  const config = await readUserConfig(s.api, s.boards);
  assert.deepEqual(config.settings.providers, ['claude']);
  assert.equal(config.settings.timezone, 'Europe/Berlin');
});

test('parseYamlBlock: no-fence with # comments in fallback', async () => {
  const s = await setup((b) => {
    settingsOf(b).desc = '# My settings\nproviders: [claude]\n# timezone comment\ntimezone: Europe/Berlin';
  });
  const config = await readUserConfig(s.api, s.boards);
  assert.deepEqual(config.settings.providers, ['claude']);
});

test('parseYamlBlock: no-fence with blank line before list items (M6 fix)', async () => {
  const s = await setup((b) => {
    settingsOf(b).desc = 'providers: [claude]\nallowed_members:\n\n- samplebot';
  });
  const config = await readUserConfig(s.api, s.boards);
  assert.deepEqual(config.settings.allowed_members, ['samplebot']);
});

test('parseYamlBlock: unknown key with "did you mean" hint', async () => {
  const s = await setup((b) => {
    settingsOf(b).desc = '```yaml\nproviders: [claude]\nlinkedin_description: 100\n```';
  });
  const problems = await problemsOf(s);
  assert.equal(problems.length, 1);
  assert.match(problems[0]!.message, /linkedin_description/);
  assert.match(problems[0]!.message, /did you mean.*linkedin_descriptions/);
});


// ── I-A: single-board readUserConfig end-to-end ───────────────────────────────

/** Full single-board layout: shared lists (👤-prefixed), three canonical 👤 Profile: lists (each with Active + Feedback),
 *  👤 About me, ⚙️ System (Settings + Sources + Schedule), ⚙️ Runs. */
function singleBoardLayout(): BoardLayout {
  const fill = (s: ReturnType<typeof specOf>) => ({
    name: s.name,
    desc: templateOf(s) + '\nSome answer here, not just the template.',
  });
  const profileList = (name: string) => ({
    name,
    cards: [
      ...PROFILE.filter((s) => s.key !== 'active').map(fill),
      { name: specOf('active').name, desc: templateOf(specOf('active')) }, // template default = yes
      { name: 'Feedback', desc: 'Job feedback for this profile arrives here as bot comments.' },
    ],
  });
  return {
    labels: [],
    lists: [
      { name: `👤 ${LISTS.dealBreakers}`, cards: DEAL_BREAKERS.map(fill) },
      { name: `👤 ${LISTS.niceToHave}`, cards: NICE_TO_HAVE.map(fill) },
      profileList('👤 Profile: Alpha'),
      profileList('👤 Profile: Beta'),
      profileList('👤 Profile: Gamma'),
      { name: `👤 ${LISTS.aboutMe}`, cards: [
        { name: specOf('cv').name, desc: '# My CV\n\nSoftware engineer in Berlin.\n\n## Experience\n- 2024–now: Some company' },
        { name: specOf('details').name, desc: 'Example Person\nexample@example.com\n+49 30 1234567\nBerlin, Germany' },
      ]},
      { name: '⚙️ System', cards: [
        { name: 'Settings', desc: '```yaml\nproviders: [claude]\ntimezone: Europe/Berlin\n```' },
        { name: 'Sources', desc: sourcesCardDesc(), checklists: [{ name: 'Add', items: ['Acme GmbH — https://acme.example/careers'] }, { name: 'Drop', items: [] }] },
        { name: 'Schedule', desc: 'The nightly run is started by a Trello automation rule at 01:00.' },
      ]},
      { name: '⚙️ Runs', cards: [
        { name: '✅ Dec 28 · 15:46 · manual · +4 cards', desc: 'career-cards-run: 2026-12-28T15:46:00.000Z ok' },
      ]},
    ],
  };
}

async function setupSingleBoard() {
  const layout = singleBoardLayout();
  const fake = new FakeTrello();
  const settingsId = await seedLayout(fake, layout);
  const boards: UserBoards = { jobs: 'fa4e00000000000000000fff', profiles: settingsId, system: settingsId };
  fake.requests = [];
  const api = scopeUserBoards(createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} }), boards);
  return { fake, api, boards };
}

test('single-board readUserConfig: Settings and Sources come from ⚙️ System list', async () => {
  const s = await setupSingleBoard();
  const config = await readUserConfig(s.api, s.boards);
  assert.deepEqual(config.settings.providers, ['claude']);
  assert.equal(config.settings.timezone, 'Europe/Berlin');
  assert.equal(config.sources.add[0]!.name, 'Acme GmbH');
});

test('single-board readUserConfig: three 👤 profiles are read, each active', async () => {
  const s = await setupSingleBoard();
  const config = await readUserConfig(s.api, s.boards);
  assert.equal(config.board.profiles.length, 3);
  assert.deepEqual(config.board.profiles.map(p => p.name), ['Alpha', 'Beta', 'Gamma']);
  assert.ok(config.board.profiles.every(p => p.active), 'all three profiles should be active');
});

test('single-board readUserConfig: Runs and Schedule cards not taken as system cards, no problems', async () => {
  const s = await setupSingleBoard();
  const config = await readUserConfig(s.api, s.boards);
  assert.equal(config.board.profiles.length, 3, 'should not get a problem from Runs/Schedule');
  // Runs card name must not appear as a problem
  const fake2 = s.fake;
  void fake2;
  assert.deepEqual(s.fake.requests.map(r => r.path).filter(p => !p.includes(s.boards.profiles)), [], 'all requests should be on the single board');
});

test('single-board readUserConfig: notices empty, no problems, only 2 API calls (lists + cards)', async () => {
  const s = await setupSingleBoard();
  const config = await readUserConfig(s.api, s.boards);
  assert.deepEqual(config.notices, [], `unexpected notices: ${config.notices.join(', ')}`);
  // Single-board mode: 2 calls (lists + cards on the one board)
  assert.equal(s.fake.requests.length, 2, `expected 2 requests, got ${s.fake.requests.length}: ${s.fake.requests.map(r => r.path).join(', ')}`);
});

test('single-board readUserConfig: Feedback card in profile list causes no problems or warnings', async () => {
  const s = await setupSingleBoard();
  const config = await readUserConfig(s.api, s.boards);
  // No problem or notice mentioning Feedback
  const all = [...config.notices];
  assert.ok(!all.some(m => /feedback/i.test(m)), `unexpected Feedback mention: ${all.join(', ')}`);
});

// ── m1: blank line after inline-value key drops list continuation ─────────────

test('parseYamlBlock: no-fence: prose bullet after blank on inline-value key is dropped', async () => {
  // Regression guard for m1: "providers: [claude]" has an inline value.
  // A blank line + "- remember to add gemini" must NOT be included as a list item.
  const s = await setup((b) => {
    settingsOf(b).desc = 'providers: [claude]\n\n- remember to add gemini';
  });
  const config = await readUserConfig(s.api, s.boards);
  // providers parsed correctly and no YAML error thrown
  assert.deepEqual(config.settings.providers, ['claude']);
});

test('parseYamlBlock: no-fence: list item after blank on block-value key is kept', async () => {
  // "allowed_members:" has no inline value → list item after blank is a valid YAML continuation.
  const s = await setup((b) => {
    settingsOf(b).desc = 'providers: [claude]\nallowed_members:\n\n- samplebot';
  });
  const config = await readUserConfig(s.api, s.boards);
  assert.deepEqual(config.settings.allowed_members, ['samplebot']);
});

