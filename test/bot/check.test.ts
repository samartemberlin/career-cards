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
    action: { id: 'act1', idMemberCreator: 'u1', text: '', cardId, boardId: JOBS_BOARD, date: new Date().toISOString() },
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

test('check: closed posting → "Looks closed: reason.", uncounted, no model call', async () => {
  const { raw, llm, makeCtx } = setup(async () => ({ verdict: 'closed' as const, reason: 'posting removed' }));
  const card = await makeJobCard(raw);
  const ctx = makeCtx(card.id);
  const handler = HANDLERS.check_posting!;
  const result = await handler(ctx, {});
  assert.equal(result.text, 'Looks closed: posting removed.');
  assert.equal(result.uncounted, true);
  assert.equal(llm.calls.length, 0);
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

// --- caps ---

test('check_posting is stage reader (counted as model cap)', () => {
  const spec = CATALOGUE.find((s) => s.id === 'check_posting');
  assert.ok(spec, 'check_posting not in CATALOGUE');
  assert.equal(capClassOf(spec), 'model');
});
