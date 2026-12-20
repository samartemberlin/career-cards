import test from 'node:test';
import assert from 'node:assert/strict';
import { createTrelloClient } from '../../src/trello/client.ts';
import { scopeUserBoards } from '../../src/trello/scoped.ts';
import type { UserBoards } from '../../src/trello/scoped.ts';
import { jobCardDesc } from '../../src/trello/cards.ts';
import { FakeTrello } from '../support/fake-trello.ts';
import type { CommandCtx } from '../../src/bot/handlers.ts';
import { HANDLERS, helpText } from '../../src/bot/handlers.ts';
import { CATALOGUE, matchStatic } from '../../src/bot/catalogue.ts';
import { capClassOf } from '../../src/bot/caps.ts';
import { fakeModel } from '../support/fake-model.ts';
import { testConfig } from '../support/user-config.ts';

const JOBS_BOARD = 'fa4e00000000000000000005';
const BOARDS: UserBoards = {
  jobs: JOBS_BOARD,
  profiles: 'fa4e0000000000000000000c',
  system: 'fa4e0000000000000000000d',
};
const ENV = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };

const cfg = testConfig({
  settings: {
    timezone: 'UTC', providers: ['gemini'], scoring_cap: 150, min_score: 4,
    linkedin: false, allowed_members: [], bot_keyword: '/bot',
    caps: { model_per_day: 30, model_per_card_per_day: 8, research_per_day: 10, static_per_day: 100 },
  },
  dream: 'Looking for editor work.', cv: 'CV of Test Person', personalDetails: ['Test Person'],
});

const LEGIT_OK = JSON.stringify({
  tier: 'high_confidence',
  signals: [{ signal: 'freshness', finding: 'Recently posted.', weight: 'positive' }],
  notes: 'Looks real.',
});

function setup(checkOpenFn?: (url: string) => Promise<{ verdict: 'open' | 'closed' | 'unknown'; reason: string }>, modelReply?: string) {
  const fake = new FakeTrello();
  const llm = fakeModel(() => modelReply ?? LEGIT_OK);
  const raw = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });

  const makeCtx = (cardId: string): CommandCtx => ({
    api: scopeUserBoards(raw, BOARDS),
    boards: BOARDS,
    me: { id: 'bot1', username: 'samplebot' },
    settings: cfg.settings,
    action: { id: 'act1', idMemberCreator: 'u1', text: '', cardId, boardId: JOBS_BOARD, date: new Date(Date.now() - 1000).toISOString() },
    now: new Date('2026-11-12T12:00:00Z'),
    config: async () => cfg,
    starter: { isRunning: async () => false, start: async () => {} },
    net: {
      fetchJd: async () => null,
      checkOpen: checkOpenFn ?? (async () => ({ verdict: 'open' as const, reason: 'live' })),
    },
    log: () => {},
    env: { ...ENV, GEMINI_API_KEY: 'gem-0000', LLM_RPM: '0' },
    call: { ...llm.call, retries: 0 },
    signal: new AbortController().signal,
    comments: [],
    researchCap: async () => null,
  }) as unknown as CommandCtx;

  return { fake, raw, llm, makeCtx };
}

async function makeJobCard(raw: ReturnType<typeof setup>['raw']) {
  const list = await raw.createList(JOBS_BOARD, 'Nov 12 · 01:00', 'bottom');
  const card = await raw.createCard({
    idList: list.id,
    name: '5 · Acme — Editor',
    desc: jobCardDesc({
      key: 'sample:acme:editor', company: 'Acme', title: 'Editor',
      url: 'https://acme.example/apply', location: 'Berlin', posted: '2026-11-02',
      deadline: '', jd: 'Join our editing team.', source: 'sample',
    }).desc,
    pos: 'bottom',
  });
  return card;
}

// --- check_posting handler ---

test('check: non-job card → job-card hint, uncounted, no model call', async () => {
  const { raw, llm, makeCtx } = setup();
  const list = await raw.createList(JOBS_BOARD, 'Nov 12', 'bottom');
  const card = await raw.createCard({ idList: list.id, name: 'Some notes', desc: 'No key here', pos: 'bottom' });
  const ctx = makeCtx(card.id);
  const handler = HANDLERS.check_posting!;
  const result = await handler(ctx, {});
  assert.ok(result.text.includes('`check` works on a job card'), `unexpected: ${result.text}`);
  assert.equal(result.uncounted, true);
  assert.equal(llm.calls.length, 0);
});

test('check: closed posting in a run column → comment posted, card moved to Closed, reply says so', async () => {
  const { raw, fake, llm, makeCtx } = setup(async () => ({ verdict: 'closed' as const, reason: 'posting removed' }));
  const card = await makeJobCard(raw); // card is in 'Nov 12 · 01:00' (a run column)
  const ctx = makeCtx(card.id);
  const handler = HANDLERS.check_posting!;
  const result = await handler(ctx, {});
  assert.ok(result.text.includes('Looks closed: posting removed.'), `unexpected text: ${result.text}`);
  assert.ok(result.text.includes('Closed'), `expected mention of Closed: ${result.text}`);
  assert.equal(result.uncounted, true);
  assert.equal(llm.calls.length, 0);

  // A "Posting closed on …" comment was posted on the card
  const comments = fake.commentsOn(card.id);
  assert.ok(comments.some((c) => c.startsWith('Posting closed on')), `expected closed comment, got: ${JSON.stringify(comments)}`);

  // Card is now in the Closed list
  const lists = await raw.lists(JOBS_BOARD, 'open');
  const closedList = lists.find((l) => l.name.trim().toLowerCase() === 'closed');
  assert.ok(closedList, 'Closed list exists after check');
  const boardCards = await raw.cards(JOBS_BOARD, { filter: 'open' });
  const updatedCard = boardCards.find((c) => c.id === card.id);
  assert.equal(updatedCard?.idList, closedList!.id, 'card moved to Closed list');
});

test('check: closed posting, card moved to Applied during the check → no bot move, no comment', async () => {
  const fake = new FakeTrello();
  const llm = fakeModel(() => LEGIT_OK);
  const raw = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });

  const col = await raw.createList(JOBS_BOARD, 'Nov 12 · 01:00', 'bottom');
  const applied = await raw.createList(JOBS_BOARD, 'Applied', 'bottom');
  const card = await raw.createCard({
    idList: col.id, name: '5 · Acme — Editor',
    desc: jobCardDesc({ key: 'sample:acme:editor', company: 'Acme', title: 'Editor', url: 'https://acme.example/apply', location: 'Berlin', posted: '2026-11-02', deadline: '', jd: 'Join our editing team.', source: 'sample' }).desc,
    pos: 'bottom',
  });

  // checkOpen moves the card mid-check to simulate concurrent user action
  const checkFn = async (_url: string) => {
    fake.moveCard(card.id, applied.id);
    return { verdict: 'closed' as const, reason: 'gone' };
  };
  const ctx: CommandCtx = {
    api: scopeUserBoards(raw, BOARDS), boards: BOARDS,
    me: { id: 'bot1', username: 'samplebot' }, settings: cfg.settings,
    action: { id: 'act1', idMemberCreator: 'u1', text: '', cardId: card.id, boardId: JOBS_BOARD, date: new Date(Date.now() - 1000).toISOString() },
    now: new Date('2026-11-12T12:00:00Z'), config: async () => cfg,
    starter: { isRunning: async () => false, start: async () => {} },
    net: { fetchJd: async () => null, checkOpen: checkFn },
    log: () => {}, env: { ...ENV, GEMINI_API_KEY: 'gem-0000', LLM_RPM: '0' },
    call: { ...llm.call, retries: 0 }, signal: new AbortController().signal,
    comments: [], researchCap: async () => null,
  } as unknown as CommandCtx;

  const result = await HANDLERS.check_posting!(ctx, {});
  assert.ok(result.text.includes('Looks closed'), `unexpected: ${result.text}`);
  assert.ok(!result.text.includes('moved'), `should not say moved: ${result.text}`);
  assert.equal(fake.commentsOn(card.id).length, 0, 'no comment posted');
  assert.equal(llm.calls.length, 0);
});

test('check: closed posting, card archived during the check → no bot move, no comment', async () => {
  const checkFn = async () => ({ verdict: 'closed' as const, reason: 'gone' });
  const { raw, fake, llm, makeCtx } = setup(checkFn);
  const card = await makeJobCard(raw);
  // Archive the card before the handler gets to the re-read.
  const scopedApi = scopeUserBoards(raw, BOARDS);
  await scopedApi.archiveCard(card.id);
  const ctx = makeCtx(card.id);
  const result = await HANDLERS.check_posting!(ctx, {});
  assert.ok(result.text.includes('Looks closed'), `unexpected: ${result.text}`);
  assert.ok(!result.text.includes('moved'), `should not say moved: ${result.text}`);
  assert.equal(fake.commentsOn(card.id).length, 0, 'no comment posted');
  assert.equal(llm.calls.length, 0);
});

test('check: closed posting in Applied → "Looks closed: reason.", no move, no model call', async () => {
  const { raw, fake, llm, makeCtx } = setup(async () => ({ verdict: 'closed' as const, reason: 'posting removed' }));
  const applied = await raw.createList(JOBS_BOARD, 'Applied', 'bottom');
  const card = await raw.createCard({
    idList: applied.id,
    name: '5 · Acme — Editor',
    desc: jobCardDesc({
      key: 'sample:acme:editor', company: 'Acme', title: 'Editor',
      url: 'https://acme.example/apply', location: 'Berlin', posted: '2026-11-02',
      deadline: '', jd: 'Join our editing team.', source: 'sample',
    }).desc,
    pos: 'bottom',
  });
  const ctx = makeCtx(card.id);
  const handler = HANDLERS.check_posting!;
  const result = await handler(ctx, {});
  assert.equal(result.text, 'Looks closed: posting removed.', `unexpected text: ${result.text}`);
  assert.equal(result.uncounted, true);
  assert.equal(llm.calls.length, 0);

  // No comment posted on the card
  const comments = fake.commentsOn(card.id);
  assert.equal(comments.length, 0, `no comment expected, got: ${JSON.stringify(comments)}`);

  // Card stays in Applied
  const boardCards = await raw.cards(JOBS_BOARD, { filter: 'open' });
  const updatedCard = boardCards.find((c) => c.id === card.id);
  assert.equal(updatedCard?.idList, applied.id, 'card stays in Applied');
});

test('check: open posting → liveness line + legit analysis (model called)', async () => {
  const { raw, llm, makeCtx } = setup(async () => ({ verdict: 'open' as const, reason: 'apply button found' }));
  const card = await makeJobCard(raw);
  const ctx = makeCtx(card.id);
  const handler = HANDLERS.check_posting!;
  const result = await handler(ctx, {});
  assert.equal(result.text.split('\n')[0], 'Still open: apply button found.', `unexpected first line: ${result.text}`);
  assert.ok(result.text.includes('high_confidence') || result.text.includes('Looks real') || result.text.includes('Posting looks real'), `unexpected legit: ${result.text}`);
  assert.equal(result.uncounted, undefined);
  assert.ok(llm.calls.length >= 1, 'expected a model call');
});

test('check: unknown liveness → "Couldn\'t verify" prefix + self-check link + legit analysis', async () => {
  const { raw, makeCtx } = setup(async () => ({ verdict: 'unknown' as const, reason: "page didn't answer" }));
  const card = await makeJobCard(raw);
  const ctx = makeCtx(card.id);
  const handler = HANDLERS.check_posting!;
  const result = await handler(ctx, {});
  assert.equal(result.text.split('\n')[0], "Couldn't verify if still open: page didn't answer. Check it yourself: https://acme.example/apply", `unexpected first line: ${result.text}`);
  assert.ok(result.links?.includes('https://acme.example/apply'), `posting link not in links: ${JSON.stringify(result.links)}`);
});

// --- matchStatic ---

const T = { botUsername: 'bot', keyword: '/bot' };

test('matchStatic: "/bot check" → check_posting action', () => {
  const m = matchStatic('/bot check', T);
  assert.equal(m.kind, 'action', JSON.stringify(m));
  if (m.kind !== 'action') return;
  assert.equal(m.spec.id, 'check_posting');
  assert.deepEqual(m.args, {});
});

// --- help ---

test('helpText opens with example questions and no removed verbs', () => {
  const text = helpText('/bot');
  assert.ok(text.includes('Ask me anything about this job in plain words'), `missing opener: ${text}`);
  assert.ok(text.includes('"why does this job match me?"'), `missing example: ${text}`);
  assert.ok(text.includes('"what should I change in my CV for this?"'), `missing example: ${text}`);
  assert.ok(text.includes('"is this posting still open?"'), `missing example: ${text}`);
  assert.ok(text.includes('"what does the company do?"'), `missing example: ${text}`);
  assert.ok(text.includes('Shortcuts:'), `missing shortcuts header: ${text}`);
  // Removed verbs must not appear as shortcut commands; check Shortcuts: section lines only.
  const shortcutsSection = text.slice(text.indexOf('Shortcuts:\n') + 'Shortcuts:\n'.length);
  for (const v of ['open', 'legit', 'deep', 'prüfen', 'offen', 'echt', 'lebenslauf', 'firma', 'warum', 'hilfe']) {
    const lines = shortcutsSection.split('\n');
    const hasVerb = lines.some((l) => l.startsWith('/bot ') && (l === `/bot ${v}` || l.startsWith(`/bot ${v} `)));
    assert.ok(!hasVerb, `removed verb '${v}' in shortcuts: ${text}`);
  }
  // 'check' (the new merged command) must appear.
  assert.ok(text.includes('/bot check'), `'check' missing from help: ${text}`);
});

// --- refresh_board handler ---

test('/bot refresh: replies with counts and up to 10 card links for moved cards', async () => {
  const closedUrls = new Set<string>();
  const checkFn = async (url: string) =>
    closedUrls.has(url) ? { verdict: 'closed' as const, reason: 'removed' } : { verdict: 'open' as const, reason: 'live' };
  const { raw, makeCtx } = setup(checkFn);
  const col1 = await raw.createList(JOBS_BOARD, 'Nov 10 · 01:00', 'bottom');
  const col2 = await raw.createList(JOBS_BOARD, 'Nov 11 · 02:00', 'bottom');

  for (let i = 0; i < 12; i++) {
    const url = `https://acme.example/job-${i}`;
    await raw.createCard({
      idList: i < 6 ? col1.id : col2.id,
      name: `${7 + i % 3} · Co — Job ${i}`,
      desc: jobCardDesc({
        key: `test:co:job-${i}`, company: 'Co', title: `Job ${i}`,
        url, location: 'Berlin', posted: '', deadline: '', jd: 'Job.', source: 'test',
      }).desc,
      pos: 'bottom',
    });
    if (i < 11) closedUrls.add(url); // 11 closed, but reply caps at 10 links
  }

  const anyCardId = (await raw.cards(JOBS_BOARD, { filter: 'open' }))[0]!.id;
  const ctx = makeCtx(anyCardId);
  const handler = HANDLERS.refresh_board!;
  const result = await handler(ctx, {});

  assert.ok(result.text.includes('11 moved'), `expected 11 moved, got: ${result.text}`);
  assert.equal(result.uncounted, undefined, 'refresh_board counts against the static cap');

  // Links only in result.links (not duplicated in text)
  const linkCount = result.links?.length ?? 0;
  assert.ok(linkCount <= 10, `expected at most 10 links, got ${linkCount}`);
  assert.equal(linkCount, 10, 'exactly 10 links for 11 moved cards');
  // URLs not embedded in the counts text (they are in result.links for the reply system)
  assert.ok(!result.text.includes('https://'), `links should not be in text, got: ${result.text}`);
});

test('refresh_board in catalogue: verb refresh, stage code, router auto', () => {
  const spec = CATALOGUE.find((s) => s.id === 'refresh_board');
  assert.ok(spec, 'refresh_board not in CATALOGUE');
  assert.deepEqual(spec!.verbs, ['refresh']);
  assert.equal(spec!.stage, 'code');
  assert.equal(spec!.router, 'auto');
  assert.ok(spec!.about.includes('Closed'), `expected mention of Closed: ${spec!.about}`);
});

test('matchStatic: "/bot refresh" → refresh_board action', () => {
  const m = matchStatic('/bot refresh', T);
  assert.equal(m.kind, 'action', JSON.stringify(m));
  if (m.kind !== 'action') return;
  assert.equal(m.spec.id, 'refresh_board');
});

// --- caps ---

test('check_posting is stage reader (counted as model cap)', () => {
  const spec = CATALOGUE.find((s) => s.id === 'check_posting');
  assert.ok(spec, 'check_posting not in CATALOGUE');
  assert.equal(capClassOf(spec), 'model');
});
