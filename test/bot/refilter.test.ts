import test from 'node:test';
import assert from 'node:assert/strict';
import { createTrelloClient } from '../../src/trello/client.ts';
import { scopeUserBoards } from '../../src/trello/scoped.ts';
import type { UserBoards } from '../../src/trello/scoped.ts';
import type { TMember } from '../../src/trello/api.ts';
import type { CommandCtx } from '../../src/bot/handlers.ts';
import { APPLY_BUDGET_MS, HANDLER_BUDGET_MS, PLAN_BUDGET_MS, refilterColumn } from '../../src/bot/refilter.ts';
import {
  MOVE_TO_IRRELEVANT_MARKER, MOVE_BACK_MARKER, moveMarker, parseMoveMarkerOrigin,
  isMoveToIrrelevantMarker, movedToIrrelevantByBot, newestMoveMarker, createdInIrrelevantByBot,
} from '../../src/trello/refilter-marker.ts';
import { jobCardDesc } from '../../src/trello/cards.ts';
import type { UserConfig } from '../../src/config/schema.ts';
import type { Compiled } from '../../src/compile/schema.ts';
import type { RunStarter } from '../../src/serve/runs.ts';
import { FakeTrello } from '../support/fake-trello.ts';
import { fakeLlm, fakeLlmEnv } from '../support/fake-llm.ts';
import type { CompileReply } from '../support/fake-llm.ts';
import { testConfig } from '../support/user-config.ts';
import { QUOTA_REPLY } from '../../src/bot/stages/call.ts';

const BOARDS: UserBoards = { jobs: 'fa4e00000000000000000005', profiles: 'fa4e0000000000000000000c', system: 'fa4e0000000000000000000d' };
const USER: TMember = { id: 'fa4e0000000000000000a001', username: 'usera' };
const START = '2026-11-17T01:00:00.000Z';
const COLUMN = 'Nov 17 · 01:00';
// FakeTrello IDs encode far-future timestamps (~2103); a config change must be AFTER that
// for configChangedSince(cardCreatedAt(id)) to return true. Marker comments use fake._now = 2026-01-01.
const FAR_FUTURE = '2200-01-01T00:00:00.000Z';

const cfg: UserConfig = testConfig({
  settings: {
    timezone: 'UTC', providers: ['gemini'], scoring_cap: 150, min_score: 4,
    linkedin: false, allowed_members: [], bot_keyword: '/bot',
    caps: { model_per_day: 30, model_per_card_per_day: 8, research_per_day: 10, static_per_day: 100 },
  },
  dream: 'Looking for editor work.', cv: 'CV of Test Person', personalDetails: ['Test Person'],
});

const BERLIN_ONLY: Compiled = {
  places: { anywhere: false, keep: ['Berlin'], drop: [] },
  employment: { keep: ['full_time'], remote_only: [] },
  linkedin_locations: [],
  company_exclude: [], text_exclude: [], languages: {}, years_experience: null,
  profiles: [{ name: 'Default', search_terms: ['editor'], title_include: ['editor'], title_exclude: [],
    examples: [{ role: 'Content editor', score: 8 }, { role: 'Copywriter', score: 5 }, { role: 'Sales clerk', score: 1 }] }],
  unused: [], problems: [],
};
const ANYWHERE: Compiled = { ...BERLIN_ONLY, places: { anywhere: true, keep: [], drop: [] } };

const desc = (key: string, location: string, title = 'Editor') =>
  jobCardDesc({ key, url: `https://jobs.example.com/${key}`, company: 'Acme', title, location, jd: 'Write and edit.' }).desc;

// desc with a score trace line, as written by the run process
const descWithScore = (key: string, location: string, score: number, min = 4) =>
  jobCardDesc({ key, url: `https://jobs.example.com/${key}`, company: 'Acme', title: 'Editor', location, jd: 'Write and edit.', trace: { profile: 'Default', foundBy: 'title', passed: ['location'], score, min } }).desc;

async function setup(o: {
  compile?: () => CompileReply;
  starter?: RunStarter;
  score?: (key: string) => number | 'quota' | 'bad';
} = {}) {
  const fake = new FakeTrello();
  let compiled: CompileReply = BERLIN_ONLY;
  const llm = fakeLlm({
    score: o.score ?? (() => 7),
    compile: o.compile ?? (() => compiled),
  });
  const raw = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  const api = scopeUserBoards(raw, BOARDS);
  const me = await api.me();

  const runs = await raw.createList(BOARDS.system, 'Runs', 'bottom');
  const status = await raw.createCard({ idList: runs.id, name: `✅ ${COLUMN} · scheduled · +3 cards`, desc: `Scanned 9\n\ncareer-cards-run: ${START} ok`, pos: 'top' });
  const column = await raw.createList(BOARDS.jobs, COLUMN, 'bottom');
  const toApply = await raw.createList(BOARDS.jobs, 'To apply', 'bottom');
  const irrelevant = await raw.createList(BOARDS.jobs, 'Irrelevant', 'bottom');
  const summary = await raw.createCard({ idList: column.id, name: 'ℹ️ Run · 3 new · 0 filtered · 0 deferred', desc: '**Scanned:** 9', pos: 'bottom' });
  const card = (name: string, d: string, idList = column.id) => raw.createCard({ idList, name, desc: d, pos: 'bottom' });
  const berlin = await card('7 · Acme — Editor', desc('k:berlin', 'Berlin'));
  const munich = await card('6 · Acme — Editor', desc('k:munich', 'Munich'));

  const ctx = (o2: { cardId?: string } = {}): CommandCtx => ({
    api, boards: BOARDS, me, settings: cfg.settings,
    action: { id: 'fa4e00000000000000000a11', authorId: USER.id, text: '/bot refilter', cardId: o2.cardId ?? status.id, boardId: BOARDS.system, date: new Date(), author: USER.username },
    now: new Date('2026-11-17T12:00:00Z'),
    config: async () => cfg,
    starter: o.starter ?? { isRunning: async () => false, start: async () => {} },
    net: { fetchJd: async () => null, checkOpen: async () => ({ verdict: 'open' as const, reason: 'live' }) },
    log: () => {}, env: fakeLlmEnv, call: { fetchImpl: llm.fetchImpl, retries: 0 },
    signal: new AbortController().signal, comments: [],
  });
  const run = (o2: Parameters<typeof ctx>[0] = {}) => refilterColumn(ctx(o2), {});
  const inList = async (c: { id: string }) => (await raw.card(c.id)).idList;
  return {
    fake, raw, api, me, llm, ctx, run, status, column, toApply, irrelevant, summary, berlin, munich, card,
    inList, loosen: () => { compiled = ANYWHERE; },
  };
}

// --- refilter-marker unit tests ---

const LIST_ID = 'a'.repeat(24);
const LIST_ID2 = 'b'.repeat(24);

test('moveMarker builds comment with invisible machine link last', () => {
  const text = moveMarker('PLACE_NOT_KEPT: "Munich"', LIST_ID);
  assert.ok(text.startsWith(`${MOVE_TO_IRRELEVANT_MARKER} · PLACE_NOT_KEPT: "Munich"`));
  assert.ok(text.endsWith(`\n[‌](https://career-cards.invalid/refilter/${LIST_ID})`));
});

test('parseMoveMarkerOrigin extracts origin list id; returns null for unrelated text', () => {
  const marker = moveMarker('X: "y"', LIST_ID2);
  assert.equal(parseMoveMarkerOrigin(marker), LIST_ID2);
  assert.equal(parseMoveMarkerOrigin('no machine line here'), null);
  assert.equal(parseMoveMarkerOrigin('career-cards: hidden by re-filter · X: "y"'), null);
  // Backward compat: old form still parses.
  assert.equal(parseMoveMarkerOrigin('career-cards: moved to Irrelevant by refilter · X: "y"\ncareer-cards-refilter: from=list-old'), 'list-old');
});

test('isMoveToIrrelevantMarker checks prefix', () => {
  assert.ok(isMoveToIrrelevantMarker(moveMarker('X: "y"', 'l1')));
  assert.equal(isMoveToIrrelevantMarker('career-cards: hidden by re-filter · X: "y"'), false);
  assert.equal(isMoveToIrrelevantMarker(''), false);
});

test('newestMoveMarker returns null when newest bot refilter comment is not a move marker', () => {
  const bot = 'bot1';
  const other = 'other';
  const comment = (text: string, id: string, idMemberCreator = bot) =>
    ({ id, idMemberCreator, username: '', date: `2026-11-17T0${id}:00.000Z`, text, cardId: 'c1', boardId: 'b1' });
  const marker = comment(moveMarker('X: "y"', 'L1'), '1');
  // No refilter comments: null
  assert.equal(newestMoveMarker([], bot), null);
  // Only a move marker: found
  assert.ok(newestMoveMarker([marker], bot) !== null);
  // Newer non-refilter comment by bot: null (it's not a career-cards: comment, so the marker is still newest)
  const nonMarker = comment('some user text', '2');
  assert.ok(newestMoveMarker([marker, nonMarker], bot) !== null, 'non career-cards comment does not hide marker');
  // Newest bot career-cards comment is not a move marker: null
  const otherCcComment = comment('career-cards: some other action', '3');
  assert.equal(newestMoveMarker([marker, otherCcComment], bot), null);
  // Marker by another member: null
  assert.equal(newestMoveMarker([comment(moveMarker('X: "y"', 'L1'), '1', other)], bot), null);
});

test('movedToIrrelevantByBot: true only when marker + bot list change into irrelevant after marker', () => {
  const bot = 'bot1';
  const other = 'other';
  const markerDate = '2026-11-17T02:00:00.000Z';
  const afterDate = '2026-11-17T02:00:01.000Z';
  const beforeDate = '2026-11-17T01:59:00.000Z';
  const markerComment = { id: 'c1', idMemberCreator: bot, username: '', date: markerDate, text: moveMarker('X: "y"', 'L-src'), cardId: 'c', boardId: 'b' };
  const botMove = { id: 'a1', idMemberCreator: bot, date: afterDate, listAfterId: 'L-irr', listAfterName: 'Irrelevant' };
  // Happy path
  assert.ok(movedToIrrelevantByBot([markerComment], [botMove], bot, 'L-irr'));
  // No move action: false
  assert.equal(movedToIrrelevantByBot([markerComment], [], bot, 'L-irr'), false);
  // Move by other member: false
  assert.equal(movedToIrrelevantByBot([markerComment], [{ ...botMove, idMemberCreator: other }], bot, 'L-irr'), false);
  // Move before marker: false
  assert.equal(movedToIrrelevantByBot([markerComment], [{ ...botMove, date: beforeDate }], bot, 'L-irr'), false);
  // Move into different list: false
  assert.equal(movedToIrrelevantByBot([markerComment], [{ ...botMove, listAfterId: 'L-other' }], bot, 'L-irr'), false);
  // No marker: false
  assert.equal(movedToIrrelevantByBot([], [botMove], bot, 'L-irr'), false);
});

test('createdInIrrelevantByBot: true when bot createCard into irrelevant + marker + no later move', () => {
  const bot = 'bot1';
  const other = 'other';
  const createDate = '2026-11-17T02:00:00.000Z';
  const afterDate = '2026-11-17T02:00:01.000Z';
  const markerComment = { id: 'c1', idMemberCreator: bot, username: '', date: createDate, text: moveMarker('SCORE_BELOW_MIN: "2/10"', 'L-src'), cardId: 'c', boardId: 'b' };
  const botCreate = { id: 'a1', idMemberCreator: bot, date: createDate, listAfterId: 'L-irr', listAfterName: 'Irrelevant', actionType: 'createCard' as const };
  const userMove = { id: 'a2', idMemberCreator: other, date: afterDate, listAfterId: 'L-irr', listAfterName: 'Irrelevant', actionType: 'updateCard:idList' as const };
  // Happy path: bot createCard + marker, no later move
  assert.ok(createdInIrrelevantByBot([markerComment], [botCreate], bot, 'L-irr'));
  // No createCard action: false
  assert.equal(createdInIrrelevantByBot([markerComment], [], bot, 'L-irr'), false);
  // createCard by other member: false
  assert.equal(createdInIrrelevantByBot([markerComment], [{ ...botCreate, idMemberCreator: other }], bot, 'L-irr'), false);
  // createCard into different list: false
  assert.equal(createdInIrrelevantByBot([markerComment], [{ ...botCreate, listAfterId: 'L-other' }], bot, 'L-irr'), false);
  // No marker: false
  assert.equal(createdInIrrelevantByBot([], [botCreate], bot, 'L-irr'), false);
  // User moved card after creation: false
  assert.equal(createdInIrrelevantByBot([markerComment], [botCreate, userMove], bot, 'L-irr'), false);
});

// --- refilterColumn integration tests ---

test('budget constants are exported', () => {
  assert.equal(typeof HANDLER_BUDGET_MS, 'number');
  assert.equal(typeof APPLY_BUDGET_MS, 'number');
  assert.equal(typeof PLAN_BUDGET_MS, 'number');
});

test('filter-failing card is moved to Irrelevant with comment, comment posted before move', async () => {
  const s = await setup();
  const r = await s.run();
  // munich fails BERLIN_ONLY filter; berlin passes
  assert.equal(await s.inList(s.munich), s.irrelevant.id, 'munich in Irrelevant');
  assert.equal(await s.inList(s.berlin), s.column.id, 'berlin stays in run column');
  assert.equal(await s.inList(s.summary), s.column.id, 'summary stays');
  const comments = s.fake.commentsOn(s.munich.id);
  assert.equal(comments.length, 1);
  assert.ok(comments[0]!.startsWith(MOVE_TO_IRRELEVANT_MARKER), 'comment starts with marker prefix');
  assert.ok(comments[0]!.includes('PLACE_NOT_KEPT'), 'comment includes rule id');
  assert.ok(comments[0]!.includes('\n[‌](https://career-cards.invalid/refilter/'), 'comment has invisible machine link with origin list');
  assert.ok(comments[0]!.endsWith(`)`) && comments[0]!.includes(s.column.id), 'machine link records origin list id');
  // Comment posted before move: POST then PUT
  const writes = s.fake.requests.filter((q) => q.method !== 'GET' && q.path.includes(s.munich.id));
  assert.deepEqual(writes.map((q) => q.method), ['POST', 'PUT'], 'comment (POST) before move (PUT)');
});

test('reply shows per-list counts and rule', async () => {
  const s = await setup();
  const r = await s.run();
  assert.match(r.text, new RegExp(`${COLUMN}: out 1`));
  assert.match(r.text, /location not in your places/);
  assert.match(r.text, /Munich/);
});

test('summary card is never moved', async () => {
  const s = await setup();
  await s.run();
  assert.equal(await s.inList(s.summary), s.column.id);
  assert.deepEqual(s.fake.commentsOn(s.summary.id), []);
});

test('no change: returns nothing-to-change', async () => {
  const s = await setup();
  s.loosen();
  const r = await s.run();
  assert.equal(r.text, 'Nothing to change.');
});

test('To apply card is never touched (not in refilter scope)', async () => {
  const s = await setup();
  // A Munich card in To apply (would fail BERLIN_ONLY filter) must stay — To apply is not in scope.
  const toApplyCard = await s.card('6 · Acme — Editor', desc('k:munich-ta', 'Munich'), s.toApply.id);
  const r = await s.run();
  assert.equal(await s.inList(toApplyCard), s.toApply.id, 'To apply card stays (not in scope)');
  assert.ok(!r.text.includes('To apply'), 'reply does not mention To apply');
  assert.deepEqual(s.fake.commentsOn(toApplyCard.id), [], 'no comment on To apply card');
});

test('card moved to Irrelevant by bot moves back when it passes again', async () => {
  const s = await setup();
  // First run: move munich to Irrelevant.
  await s.run();
  assert.equal(await s.inList(s.munich), s.irrelevant.id);
  // Loosen filter; add config change so restore candidate is rescored.
  s.loosen();
  s.fake.addDescChange(BOARDS.profiles, 'My dream job', FAR_FUTURE);
  const r = await s.run();
  assert.equal(await s.inList(s.munich), s.column.id, 'munich restored to origin list');
  assert.match(r.text, new RegExp(`${COLUMN}: back 1`));
});

test('card in Irrelevant not moved by bot stays there', async () => {
  const s = await setup();
  s.loosen();
  // Manually put a card in Irrelevant without a bot comment.
  const foreign = await s.card('5 · Acme — Editor', desc('k:foreign', 'Berlin'), s.irrelevant.id);
  const r = await s.run();
  assert.equal(await s.inList(foreign), s.irrelevant.id, 'user-moved card stays in Irrelevant');
  assert.deepEqual(s.fake.commentsOn(foreign.id), []);
});

test('score-based rejection: card passing filter but score < min_score moved to Irrelevant', async () => {
  // LLM returns score 2 (below min_score 4) for berlin.
  const s = await setup({ score: (key) => key.includes('berlin') ? 2 : 7 });
  s.loosen(); // No filter rejects, only score
  s.fake.addDescChange(BOARDS.profiles, 'My dream job', FAR_FUTURE); // triggers scoring for pass items
  const r = await s.run();
  assert.equal(await s.inList(s.berlin), s.irrelevant.id, 'berlin moved out due to score');
  assert.match(r.text, /score below your minimum/);
  const comments = s.fake.commentsOn(s.berlin.id);
  assert.ok(comments[0]!.includes('SCORE_BELOW_MIN'), 'score-based reason in comment');
});

test('score-based no-restore: card passing filter but score < min_score stays in Irrelevant', async () => {
  // Use a mutable closure so we can change munich's score between runs.
  let scoreForMunich = 7;
  const s = await setup({ score: (key) => key.includes('munich') ? scoreForMunich : 7 });
  // First run: move munich to Irrelevant (filter fails it, score doesn't matter yet).
  await s.run();
  assert.equal(await s.inList(s.munich), s.irrelevant.id);
  // Loosen filter so munich passes; give it a low score.
  s.loosen();
  scoreForMunich = 2; // below min_score 4
  const r = await s.run();
  // Filter passes but score 2 < 4 → still in Irrelevant.
  assert.equal(await s.inList(s.munich), s.irrelevant.id);
});

test('trigger from non-Jobs non-Runs-status card returns WHERE reply', async () => {
  const s = await setup();
  const settingsList = await s.raw.createList(BOARDS.system, 'Config', 'bottom');
  const systemCard = await s.raw.createCard({ idList: settingsList.id, name: 'Settings', desc: '', pos: 'bottom' });
  const r = await s.run({ cardId: systemCard.id });
  assert.match(r.text, /works on any card on the Jobs board/);
  assert.equal(r.uncounted, true);
  assert.equal(s.llm.requests.length, 0, 'no model call for WHERE reply');
});

test('run is active: refuses without changing anything', async () => {
  const starter: RunStarter = {
    isRunning: async () => true,
    start: async () => { throw new Error('no start'); },
  };
  const s = await setup({ starter });
  const r = await s.run();
  assert.match(r.text, /A run is in progress/);
  assert.equal(await s.inList(s.munich), s.column.id);
  assert.equal(s.llm.requests.length, 0);
});

test('all run columns closed: still scans To apply and Irrelevant, returns nothing-to-change when empty', async () => {
  const s = await setup();
  await s.raw.setListClosed(s.column.id, true);
  const r = await s.run();
  // No open run columns and nothing in Irrelevant to restore → nothing to change.
  assert.equal(r.text, 'Nothing to change.');
});

test('compile unavailable: returns quota reply', async () => {
  const s = await setup({ compile: () => 'quota' });
  const r = await s.run();
  assert.equal(r.text, QUOTA_REPLY);
  assert.equal(await s.inList(s.munich), s.column.id);
});

test('two run columns: both scanned, reply shows each', async () => {
  const s = await setup();
  const col2 = await s.raw.createList(BOARDS.jobs, 'Nov 18 · 09:00', 'bottom');
  const munich2 = await s.card('5 · Acme — Marketer', desc('k:munich2', 'Munich'), col2.id);
  await s.raw.createCard({ idList: col2.id, name: 'ℹ️ Run · 1 new', desc: '**Scanned:** 1', pos: 'bottom' });
  const r = await s.run();
  assert.equal(await s.inList(s.munich), s.irrelevant.id);
  assert.equal(await s.inList(munich2), s.irrelevant.id);
  assert.match(r.text, new RegExp(`${COLUMN}`));
  assert.match(r.text, /Nov 18/);
});

test('newest run column (by list id creation time) is processed first', async () => {
  const s = await setup();
  // col2 is created after column, so its Trello id encodes a later timestamp → sorted first.
  const col2 = await s.raw.createList(BOARDS.jobs, 'Dec 2 · 01:00', 'bottom');
  await s.card('5 · Acme — Editor', desc('k:dec2', 'Munich'), col2.id);
  const r = await s.run();
  // Both columns have failing cards. Reply lists are in processing order (Map insertion order).
  // Dec 2 · 01:00 must appear before Nov 17 · 01:00 in the reply.
  const dec2Pos = r.text.indexOf('Dec 2');
  const nov17Pos = r.text.indexOf('Nov 17');
  assert.ok(dec2Pos !== -1, 'Dec 2 column appears in reply');
  assert.ok(nov17Pos !== -1, 'Nov 17 column appears in reply');
  assert.ok(dec2Pos < nov17Pos, 'Dec 2 (newer id) listed before Nov 17 (older id)');
});

test('race: card moved to another list between plan and apply — not moved to Irrelevant', async () => {
  const s = await setup();
  const realCard = s.api.card;
  (s.api as unknown as Record<string, unknown>).card = async (id: string) => {
    const c = await (realCard as (id: string) => Promise<{ closed: boolean; idList: string; idBoard: string; name: string; id: string; desc: string; pos: number; shortUrl: string }>)(id);
    return id === s.munich.id ? { ...c, idList: s.toApply.id } : c;
  };
  try {
    const r = await s.run();
    assert.equal(await s.inList(s.munich), s.column.id, 'not moved: idList mismatch on re-read');
    assert.deepEqual(s.fake.commentsOn(s.munich.id), []);
  } finally {
    (s.api as unknown as Record<string, unknown>).card = realCard;
  }
});

test('trigger from a Jobs board card is valid', async () => {
  const s = await setup();
  const r = await s.run({ cardId: s.berlin.id });
  // Should run normally, berlin passes, munich fails.
  assert.equal(await s.inList(s.munich), s.irrelevant.id);
});

test('trigger from the ℹ️ Run status card is valid', async () => {
  const s = await setup();
  const r = await s.run({ cardId: s.summary.id });
  assert.equal(await s.inList(s.munich), s.irrelevant.id);
});

test('card in Irrelevant moved back only to its recorded origin list', async () => {
  const s = await setup();
  // Move munich to Irrelevant.
  await s.run();
  const marker = s.fake.commentsOn(s.munich.id)[0]!;
  const originListId = parseMoveMarkerOrigin(marker);
  assert.equal(originListId, s.column.id, 'origin list recorded in marker');
  // After loosening + config change, run again: munich goes back to column.
  s.loosen();
  s.fake.addDescChange(BOARDS.profiles, 'My dream job', FAR_FUTURE);
  await s.run();
  assert.equal(await s.inList(s.munich), s.column.id);
});

test('planning budget partial: reply mentions partial scan', async () => {
  const s = await setup();
  const col2 = await s.raw.createList(BOARDS.jobs, 'Nov 18 · 09:00', 'bottom');
  await s.card('5 · Acme — Marketer', desc('k:munich-col2', 'Munich'), col2.id);

  let firstListDone = false;
  const baseNow = Date.now();
  const realNow = Date.now;
  const realListCards = s.api.listCards;
  (s.api as unknown as Record<string, unknown>).listCards = async (id: string) => {
    const result = await (realListCards as (id: string) => Promise<unknown>)(id);
    firstListDone = true;
    return result;
  };
  Date.now = () => firstListDone ? baseNow + PLAN_BUDGET_MS + 1 : baseNow;

  try {
    const r = await s.run();
    assert.match(r.text, /not fully scanned.*ask again/si);
  } finally {
    Date.now = realNow;
    (s.api as unknown as Record<string, unknown>).listCards = realListCards;
  }
});

test('archived origin list: card in Irrelevant whose origin list is archived is skipped, reply mentions it', async () => {
  const s = await setup();
  // First run: move munich to Irrelevant, recording column as origin.
  await s.run();
  assert.equal(await s.inList(s.munich), s.irrelevant.id);
  // Archive the origin column so it no longer appears in the open-lists response.
  await s.raw.setListClosed(s.column.id, true);
  s.loosen();
  const r = await s.run();
  // munich still in Irrelevant: origin list is archived.
  assert.equal(await s.inList(s.munich), s.irrelevant.id, 'stays in Irrelevant');
  assert.match(r.text, /origin list is archived/);
});

test('archived card in Irrelevant is not moved back', async () => {
  const s = await setup();
  // First run: move munich to Irrelevant.
  await s.run();
  // Archive munich while it is in Irrelevant.
  await s.raw.setCardClosed(s.munich.id, true);
  s.loosen();
  const r = await s.run();
  // munich is archived: re-read shows closed=true, skip it.
  assert.ok((await s.raw.card(s.munich.id)).closed, 'still archived');
  assert.equal(await s.inList(s.munich), s.irrelevant.id, 'not moved back');
});

test('move-back: moveCard (PUT) before comment (POST) so a comment failure cannot leave the card stuck', async () => {
  const s = await setup();
  await s.run();
  s.loosen();
  s.fake.addDescChange(BOARDS.profiles, 'My dream job', FAR_FUTURE);
  await s.run();
  assert.equal(await s.inList(s.munich), s.column.id, 'restored');
  // Writes on munich across both runs: [POST, PUT, PUT, POST]
  //   Run 1 move-out: POST (marker comment), PUT (move to Irrelevant)
  //   Run 2 move-back: PUT (move back first), POST (marker comment after)
  const writes = s.fake.requests.filter((q) => q.method !== 'GET' && q.path.includes(s.munich.id));
  const methods = writes.map((q) => q.method);
  const putIdx = methods.lastIndexOf('PUT');
  const postIdx = methods.lastIndexOf('POST');
  assert.ok(putIdx < postIdx, 'moveCard (PUT) before move-back comment (POST)');
  // The card carries the move-back comment.
  const comments = s.fake.commentsOn(s.munich.id);
  assert.ok(comments.some((t) => t === MOVE_BACK_MARKER), 'move-back marker comment found on card');
});

test('partial apply: reply mentions planned-but-not-done moves', async () => {
  const s = await setup();
  // Add a second failing card so there are 2 moves planned.
  await s.card('5 · Acme — Editor', desc('k:munich2', 'Munich'));
  const controller = new AbortController();
  let firstMoved = false;
  const realMoveCard = s.api.moveCard;
  // Abort the signal after the first moveCard so the second move is never started.
  (s.api as unknown as Record<string, unknown>).moveCard = async (cardId: string, listId: string) => {
    const result = await (realMoveCard as (cardId: string, listId: string) => Promise<unknown>)(cardId, listId);
    if (!firstMoved) { firstMoved = true; controller.abort(); }
    return result;
  };
  try {
    const r = await refilterColumn({ ...s.ctx(), signal: controller.signal }, {});
    assert.match(r.text, /planned move[s]? not done.*ask again/si);
  } finally {
    (s.api as unknown as Record<string, unknown>).moveCard = realMoveCard;
  }
});

test('user dragged card to Irrelevant with old bot marker but most recent list change by user: not restored', async () => {
  const s = await setup();
  // First run: bot moves munich to Irrelevant.
  await s.run();
  // User then moves munich out and back to Irrelevant manually (overrides bot's list action).
  s.fake.setCardMovedBy(s.munich.id, s.column.id, USER);
  s.fake.setCardMovedBy(s.munich.id, s.irrelevant.id, USER);
  s.loosen();
  await s.run();
  // movedToIrrelevantByBot returns false (most recent into Irrelevant was by USER), no restore.
  assert.equal(await s.inList(s.munich), s.irrelevant.id, 'stays in Irrelevant: most recent move was by user');
});

test('user moved card out of Irrelevant after refilter: not moved back again', async () => {
  const s = await setup();
  await s.run();
  // User moves munich from Irrelevant to To apply.
  s.fake.setCardMovedBy(s.munich.id, s.toApply.id, USER);
  s.loosen();
  await s.run();
  // fresh.idList !== irrelevantListId on re-read → skip.
  assert.equal(await s.inList(s.munich), s.toApply.id, 'stays in user-moved location');
});

test('Applied / Interview / Rejected / Closed cards are never touched', async () => {
  const s = await setup();
  const applied = await s.raw.createList(BOARDS.jobs, 'Applied', 'bottom');
  const interview = await s.raw.createList(BOARDS.jobs, 'Interview', 'bottom');
  const rejected = await s.raw.createList(BOARDS.jobs, 'Rejected', 'bottom');
  const closed = await s.raw.createList(BOARDS.jobs, 'Closed', 'bottom');
  const a1 = await s.card('3 · Acme — Editor', desc('k:app', 'Munich'), applied.id);
  const i1 = await s.card('3 · Acme — Editor', desc('k:int', 'Munich'), interview.id);
  const r1 = await s.card('3 · Acme — Editor', desc('k:rej', 'Munich'), rejected.id);
  const c1 = await s.card('3 · Acme — Editor', desc('k:clo', 'Munich'), closed.id);
  await s.run();
  assert.equal(await s.inList(a1), applied.id, 'Applied card untouched');
  assert.equal(await s.inList(i1), interview.id, 'Interview card untouched');
  assert.equal(await s.inList(r1), rejected.id, 'Rejected card untouched');
  assert.equal(await s.inList(c1), closed.id, 'Closed card untouched');
  assert.deepEqual(s.fake.commentsOn(a1.id), []);
  assert.deepEqual(s.fake.commentsOn(i1.id), []);
  assert.deepEqual(s.fake.commentsOn(r1.id), []);
  assert.deepEqual(s.fake.commentsOn(c1.id), []);
});

test('score boundary: exactly min_score stays; min_score-1 moves to Irrelevant', async () => {
  // min_score = 4; score 4 → keep, score 3 → move to Irrelevant.
  const s = await setup({
    score: (key) => key.includes('munich') ? 3 : key.includes('berlin') ? 4 : 7,
  });
  s.loosen(); // No filter rejects; only score decides.
  s.fake.addDescChange(BOARDS.profiles, 'My dream job', FAR_FUTURE); // triggers scoring for pass items
  await s.run();
  assert.equal(await s.inList(s.berlin), s.column.id, 'berlin (score 4 = min_score) stays');
  assert.equal(await s.inList(s.munich), s.irrelevant.id, 'munich (score 3 < min_score) moves out');
});

test('re-read race on move-back: card moved out of Irrelevant between plan and apply is skipped', async () => {
  const s = await setup();
  await s.run(); // move munich to Irrelevant
  s.loosen();
  // Intercept card() re-reads to simulate munich being moved out just before apply.
  const realCard = s.api.card;
  (s.api as unknown as Record<string, unknown>).card = async (id: string) => {
    const c = await (realCard as (id: string) => Promise<{ closed: boolean; idList: string; idBoard: string; name: string; id: string; desc: string; pos: number; shortUrl: string }>)(id);
    // Simulate: someone moved munich to To apply before the bot could act.
    return id === s.munich.id ? { ...c, idList: s.toApply.id } : c;
  };
  try {
    await s.run();
    assert.equal(await s.inList(s.munich), s.irrelevant.id, 'not moved: idList mismatch on re-read');
    assert.deepEqual(
      s.fake.commentsOn(s.munich.id).filter((t) => t === MOVE_BACK_MARKER), [],
      'no move-back comment posted',
    );
  } finally {
    (s.api as unknown as Record<string, unknown>).card = realCard;
  }
});

test('card created directly in Irrelevant by bot (below-min) moves back when min_score lowered and refilter run', async () => {
  const s = await setup();
  s.loosen(); // No filter rejects; Berlin passes everywhere
  // Simulate what run-once does for a below-min job: create card in Irrelevant directly (bot is creator),
  // then add the refilter marker comment.
  const belowMinCard = await s.raw.createCard({ idList: s.irrelevant.id, name: '2 · Acme — Editor', desc: desc('k:below', 'Berlin'), pos: 'bottom' });
  await s.raw.comment(belowMinCard.id, moveMarker(`SCORE_BELOW_MIN: "2/10"`, s.column.id));
  // Config change triggers rescoring of restore candidates (marker date is 2026, FAR_FUTURE is 2200).
  s.fake.addDescChange(BOARDS.profiles, 'My dream job', FAR_FUTURE);
  // Run refilter with score 7 (above min_score 4): below-min card now qualifies.
  const r = await s.run();
  assert.equal(await s.inList(belowMinCard), s.column.id, 'below-min card restored to origin list');
  assert.match(r.text, new RegExp(`${COLUMN}: back 1`), 'reply shows one card moved back');
  // The card now carries the move-back marker comment.
  const comments = s.fake.commentsOn(belowMinCard.id);
  assert.ok(comments.some((t) => t === MOVE_BACK_MARKER), 'move-back marker posted');
});

test('card created in Irrelevant by bot: user move after creation prevents restore', async () => {
  const s = await setup();
  s.loosen();
  const belowMinCard = await s.raw.createCard({ idList: s.irrelevant.id, name: '2 · Acme — Editor', desc: desc('k:below2', 'Berlin'), pos: 'bottom' });
  await s.raw.comment(belowMinCard.id, moveMarker(`SCORE_BELOW_MIN: "2/10"`, s.column.id));
  // User moves the card out and back to Irrelevant after bot created it.
  s.fake.setCardMovedBy(belowMinCard.id, s.toApply.id, USER);
  s.fake.setCardMovedBy(belowMinCard.id, s.irrelevant.id, USER);
  const r = await s.run();
  // createdInIrrelevantByBot returns false (user moved after creation), no restore.
  assert.equal(await s.inList(belowMinCard), s.irrelevant.id, 'stays in Irrelevant: user moved it after bot created');
});

// --- C1: config-change skip ---

test('no config change since card creation: stored score used directly, model not called for scored card', async () => {
  // Card with a stored score of 5/10 (above min 4) and no config change → no model call.
  const s = await setup({ score: () => 1 }); // LLM would return 1 (below min), but must NOT be called
  s.loosen();
  const scoredCard = await s.card('5 · Acme — Writer', descWithScore('k:scored-pass', 'Berlin', 5, 4), s.column.id);
  const beforeRequests = s.llm.requests.length;
  const r = await s.run();
  // scoredCard stays: stored score 5 >= min 4, no config change.
  assert.equal(await s.inList(scoredCard), s.column.id, 'stays (stored score 5 >= 4)');
  const afterRequests = s.llm.requests.length;
  // Any LLM calls after beforeRequests should NOT score 'k:scored-pass'.
  const scoring = s.llm.requests.slice(beforeRequests).filter((r) => r.system.startsWith('You score'));
  assert.ok(scoring.every((r) => !r.user.includes('k:scored-pass')), 'k:scored-pass not scored by model');
});

test('config change after card creation: scoring fires and low-score card moves', async () => {
  const s = await setup({ score: (key) => key.includes('berlin') ? 7 : 1 });
  s.loosen();
  // FAR_FUTURE is after the fake card IDs (2103), so configChangedSince(cardCreatedAt(id)) = true.
  s.fake.addDescChange(BOARDS.profiles, 'My dream job', FAR_FUTURE);
  const r = await s.run();
  assert.equal(await s.inList(s.munich), s.irrelevant.id, 'munich moved (score 1 < 4)');
  assert.equal(await s.inList(s.berlin), s.column.id, 'berlin stays (score 7 >= 4)');
});

test('restore candidate with stored score below min: no config change → stays in Irrelevant using stored score', async () => {
  // Card has stored score 2 (below min 4). No Profiles edit → stored score used directly.
  // Even though filter passes (loosen), stored score 2 < 4 → stays in Irrelevant.
  const s = await setup();
  s.loosen();
  const lowScoreCard = await s.raw.createCard({ idList: s.irrelevant.id, name: '2 · Acme — Editor', desc: descWithScore('k:low-restore', 'Berlin', 2, 4), pos: 'bottom' });
  await s.raw.comment(lowScoreCard.id, moveMarker('SCORE_BELOW_MIN: "2/10"', s.column.id));
  s.fake.setCardMovedBy(lowScoreCard.id, s.irrelevant.id, await s.raw.me());
  // No config change → stored score 2 < min 4 → stays in Irrelevant.
  const r = await s.run();
  assert.equal(await s.inList(lowScoreCard), s.irrelevant.id, 'stays: stored score 2 < min 4, no rescore');
  assert.ok(!r.text.includes('back'), 'not restored');
});

test('restore candidate: config change after marker → rescored and restored', async () => {
  const s = await setup();
  await s.run();
  assert.equal(await s.inList(s.munich), s.irrelevant.id);
  s.loosen();
  // FAR_FUTURE is after the marker date (2026) → rescoring fires.
  s.fake.addDescChange(BOARDS.profiles, 'My dream job', FAR_FUTURE);
  const r = await s.run();
  assert.equal(await s.inList(s.munich), s.column.id, 'restored after config change');
  assert.match(r.text, new RegExp(`${COLUMN}: back 1`));
});

// --- I2: To apply cards not moved out for score ---

test('I2: To apply card below min_score stays (score alone does not trigger move-out)', async () => {
  const s = await setup({ score: () => 1 }); // All cards score 1 (below min 4)
  s.loosen();
  const toApplyCard = await s.card('5 · Acme — Editor', desc('k:ta-low', 'Berlin'), s.toApply.id);
  // Config change so scoring fires for all pass items.
  s.fake.addDescChange(BOARDS.profiles, 'My dream job', FAR_FUTURE);
  const r = await s.run();
  assert.equal(await s.inList(toApplyCard), s.toApply.id, 'To apply card stays despite low score');
  // Run column berlin also scores 1 → moved to Irrelevant (not in To apply).
  assert.equal(await s.inList(s.berlin), s.irrelevant.id, 'run column card moved for score');
});

test('I2: To apply card failing a filter rule stays — To apply is never in scope', async () => {
  const s = await setup();
  const toApplyCard = await s.card('5 · Acme — Editor', desc('k:ta-munich', 'Munich'), s.toApply.id);
  const r = await s.run();
  assert.equal(await s.inList(toApplyCard), s.toApply.id, 'To apply card stays (not in scope)');
  assert.deepEqual(s.fake.commentsOn(toApplyCard.id), [], 'no comment on To apply card');
});

// --- createCard fail-loud ---

test('bot-placed Irrelevant card with unreadable marker: reply mentions it', async () => {
  const s = await setup();
  s.loosen();
  const badCard = await s.raw.createCard({ idList: s.irrelevant.id, name: '1 · Acme — Editor', desc: desc('k:bad', 'Berlin'), pos: 'bottom' });
  // Comment starts with MOVE_TO_IRRELEVANT_MARKER but has no parseable machine line.
  await s.raw.comment(badCard.id, `${MOVE_TO_IRRELEVANT_MARKER} · LOC: "Bad"\n(no machine line)`);
  s.fake.setCardMovedBy(badCard.id, s.irrelevant.id, await s.raw.me());
  const r = await s.run();
  assert.match(r.text, /marker unreadable/, 'reply mentions unreadable marker');
  assert.equal(await s.inList(badCard), s.irrelevant.id, 'card stays in Irrelevant');
});

// --- Irrelevant scanned newest-first + two-run progress ---

test('Irrelevant scanned newest-first: newer card processed before older when budget is tight', async () => {
  // OLD card is created first (smaller ID), NEW card is created second (larger ID).
  // With newest-first ordering, NEW is processed first.
  // If plan budget expires after one Irrelevant card, OLD is left for the next run.
  // After run 1 restores NEW, run 2 finds OLD at the top and restores it.
  const s = await setup();
  s.loosen();

  const oldCard = await s.raw.createCard({ idList: s.irrelevant.id, name: '1 · Acme — Old', desc: desc('k:old1', 'Berlin'), pos: 'bottom' });
  await s.raw.comment(oldCard.id, moveMarker('LOC: "old"', s.column.id));
  s.fake.setCardMovedBy(oldCard.id, s.irrelevant.id, await s.raw.me());

  const newCard = await s.raw.createCard({ idList: s.irrelevant.id, name: '1 · Acme — New', desc: desc('k:new1', 'Berlin'), pos: 'bottom' });
  await s.raw.comment(newCard.id, moveMarker('LOC: "new"', s.column.id));
  s.fake.setCardMovedBy(newCard.id, s.irrelevant.id, await s.raw.me());

  // Config change so restore candidates are rescored (marker dates are ~2026, FAR_FUTURE is 2200).
  s.fake.addDescChange(BOARDS.profiles, 'My dream job', FAR_FUTURE);

  // Expire the plan budget after the FIRST Irrelevant card's list actions are loaded.
  // With newest-first order, newCard (larger ID) is processed first.
  const baseNow = Date.now();
  const realNow = Date.now;
  let irrelevantActionsCalled = 0;
  const realCardListActions = s.api.cardListActions;
  (s.api as unknown as Record<string, unknown>).cardListActions = async (id: string) => {
    const result = await (realCardListActions as (id: string) => ReturnType<typeof realCardListActions>)(id);
    if (!irrelevantActionsCalled && (id === oldCard.id || id === newCard.id)) {
      irrelevantActionsCalled++;
      Date.now = () => baseNow + PLAN_BUDGET_MS + 1; // expire plan budget
    }
    return result;
  };

  try {
    // Freeze Date.now so planDeadline = baseNow + PLAN_BUDGET_MS exactly (not baseNow+elapsed+...).
    // The patch advances it to baseNow + PLAN_BUDGET_MS + 1 after the first Irrelevant card.
    Date.now = () => baseNow;
    const r1 = await s.run();
    Date.now = realNow; // restore for assertions and run 2
    assert.match(r1.text, /not yet checked.*ask again/si, 'run 1: partial scan');
    // With newest-first ordering, newCard (larger ID) is processed first.
    // Budget expires after it; oldCard is not reached.
    assert.equal(await s.inList(newCard), s.column.id, 'newer card restored in run 1');
    assert.equal(await s.inList(oldCard), s.irrelevant.id, 'older card not reached in run 1');

    // Second run: irrelevantActionsCalled=1 so the patch doesn't advance time; oldCard is reached.
    const r2 = await s.run();
    assert.equal(await s.inList(oldCard), s.column.id, 'older card restored in run 2');
  } finally {
    Date.now = realNow;
    (s.api as unknown as Record<string, unknown>).cardListActions = realCardListActions;
  }
});
