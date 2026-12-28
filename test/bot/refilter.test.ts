import test from 'node:test';
import assert from 'node:assert/strict';
import { createTrelloClient } from '../../src/trello/client.ts';
import { scopeUserBoards } from '../../src/trello/scoped.ts';
import type { UserBoards } from '../../src/trello/scoped.ts';
import type { TMember } from '../../src/trello/api.ts';
import type { CommandCtx, HandlerResult } from '../../src/bot/handlers.ts';
import { formatMarker } from '../../src/bot/marker.ts';
import { CHUNK, FIRST_CARD_MIN_MS, HANDLER_BUDGET_MS, MOVE_RESERVE_MS, refilterColumn } from '../../src/bot/refilter.ts';

/** Past this, planning and scoring stop; moves may still run. */
const WORK_MS = HANDLER_BUDGET_MS - MOVE_RESERVE_MS;
import {
  MOVE_TO_IRRELEVANT_MARKER, MOVE_BACK_MARKER, moveMarker, parseMoveMarkerOrigin,
  isMoveToIrrelevantMarker, movedToIrrelevantByBot, newestMoveMarker, createdInIrrelevantByBot, markerScore,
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
// Reply comments must fall inside refilter's 7-day look-back and sort after each other.
const REPLY_CLOCK = new Date(Date.now()).toISOString();

const cfg: UserConfig = testConfig({
  settings: {
    timezone: 'UTC', providers: ['gemini'], scoring_cap: 150, min_score: 4,
    run_minutes: 55, linkedin_descriptions: 40,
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
  let current = cfg;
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
    api, boards: BOARDS, me, settings: current.settings,
    action: { id: 'fa4e00000000000000000a11', authorId: USER.id, text: '/bot refilter', cardId: o2.cardId ?? status.id, boardId: BOARDS.system, date: new Date(), author: USER.username },
    now: new Date('2026-11-17T12:00:00Z'),
    config: async () => current,
    starter: o.starter ?? { isRunning: async () => false, start: async () => {} },
    net: { fetchJd: async () => null, checkOpen: async () => ({ verdict: 'open' as const, reason: 'live' }) },
    log: () => {}, env: fakeLlmEnv, call: { fetchImpl: llm.fetchImpl, retries: 0 },
    signal: new AbortController().signal, comments: [],
  });
  const run = (o2: Parameters<typeof ctx>[0] = {}) => refilterColumn(ctx(o2), {});
  const inList = async (c: { id: string }) => (await raw.card(c.id)).idList;
  // What dispatch does with the result: post it on the trigger card with the bot's marker last.
  let replies = 0;
  const reply = async (r: HandlerResult, cardId = status.id) => {
    fake.setNow(new Date(Date.parse(REPLY_CLOCK) + ++replies * 60_000));
    const marker = formatMarker({ actionId: 'fa4e00000000000000000a11', cls: 'model', ...(r.refilter ? { refilter: r.refilter } : {}) });
    await raw.comment(cardId, `${r.text}\n${marker}`);
  };
  const scoring = () => llm.requests.filter((q) => q.system.includes('You score job postings')).length;
  return {
    fake, raw, api, me, llm, ctx, run, status, column, toApply, irrelevant, summary, berlin, munich, card,
    inList, reply, scoring, loosen: () => { compiled = ANYWHERE; },
    setMin: (n: number) => { current = { ...cfg, settings: { ...cfg.settings, min_score: n } }; },
    clearDefaults: async () => { await raw.setCardClosed(berlin.id, true); await raw.setCardClosed(munich.id, true); },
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
  assert.ok(MOVE_RESERVE_MS > 0 && MOVE_RESERVE_MS < HANDLER_BUDGET_MS);
  assert.ok(CHUNK > 0);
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
  Date.now = () => firstListDone ? baseNow + WORK_MS + 1 : baseNow;

  try {
    const r = await s.run();
    assert.match(r.text, /not checked yet.*ask again/si);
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
  assert.ok(comments.some((t) => t.startsWith(MOVE_BACK_MARKER)), 'move-back marker comment found on card');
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
    assert.match(r.text, /2 cards not checked yet.*ask again/si);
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
      s.fake.commentsOn(s.munich.id).filter((t) => t.startsWith(MOVE_BACK_MARKER)), [],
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
  assert.ok(comments.some((t) => t.startsWith(MOVE_BACK_MARKER)), 'move-back marker posted');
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

// --- effective score: newest of the refilter marker's score and the trace score ---

const traced = (s: Awaited<ReturnType<typeof setup>>, key: string, score: number, idList: string) =>
  s.card(`${score} · Acme — Editor`, descWithScore(key, 'Berlin', score), idList);

/** A card the run created straight in Irrelevant for its score, as run-once does it. */
async function belowMin(s: Awaited<ReturnType<typeof setup>>, key: string, score: number, marker = `SCORE_BELOW_MIN: "${score}/10"`) {
  const c = await traced(s, key, score, s.irrelevant.id);
  await s.raw.comment(c.id, moveMarker(marker, s.column.id));
  return c;
}

test('min_score raise: traced card moves out with no model call', async () => {
  const s = await setup({ score: () => 9 });
  s.loosen();
  await s.clearDefaults();
  const c = await traced(s, 'k:raise', 5, s.column.id);
  assert.equal((await s.run()).text, 'Nothing to change.');
  assert.equal(await s.inList(c), s.column.id, 'score 5 stays at min 4');
  s.setMin(6);
  const r = await s.run();
  assert.equal(await s.inList(c), s.irrelevant.id, 'score 5 moves out at min 6');
  assert.match(r.text, /score below your minimum/);
  assert.ok(s.fake.commentsOn(c.id)[0]!.includes('SCORE_BELOW_MIN: "5/10"'));
  assert.equal(s.scoring(), 0, 'no scoring call');
});

test('min_score lower: bot-placed Irrelevant card comes back with no model call', async () => {
  const s = await setup({ score: () => 9 });
  s.loosen();
  await s.clearDefaults();
  const c = await belowMin(s, 'k:lower', 3);
  await s.run();
  assert.equal(await s.inList(c), s.irrelevant.id, 'score 3 stays below min 4');
  s.setMin(3);
  const r = await s.run();
  assert.equal(await s.inList(c), s.column.id, 'score 3 comes back at min 3');
  assert.match(r.text, new RegExp(`${COLUMN}: back 1`));
  assert.ok(s.fake.commentsOn(c.id).some((t) => t === `${MOVE_BACK_MARKER} · score 3/10`), 'move-back keeps the score');
  assert.equal(s.scoring(), 0, 'no scoring call');
});

test('no flip-flop: a card rescored after a Profiles edit keeps its new score on later refilters', async () => {
  let score = 2;
  const s = await setup({ score: () => score });
  s.loosen();
  await s.clearDefaults();
  const c = await traced(s, 'k:flip', 6, s.column.id); // created ~2103 (fake ids), trace 6
  s.fake.addDescChange(BOARDS.profiles, 'My dream job', '2140-01-01T00:00:00.000Z');
  s.fake.setNow(new Date('2150-01-01T00:00:00.000Z'));
  await s.run();
  assert.equal(await s.inList(c), s.irrelevant.id, 'rescored 2: out');
  assert.equal(s.scoring(), 1);
  for (let i = 0; i < 2; i++) {
    const r = await s.run();
    assert.equal(await s.inList(c), s.irrelevant.id, `refilter ${i + 2}: not restored by the old trace score 6`);
    assert.ok(!/back/.test(r.text));
  }
  assert.equal(s.scoring(), 1, 'no rescoring without a new edit');

  // The other direction: a newer edit rescored it high, it comes back and stays.
  score = 8;
  s.fake.addDescChange(BOARDS.profiles, 'My dream job', '2160-01-01T00:00:00.000Z');
  s.fake.setNow(new Date('2170-01-01T00:00:00.000Z'));
  await s.run();
  assert.equal(await s.inList(c), s.column.id, 'rescored 8: back');
  score = 1;
  await s.run();
  assert.equal(await s.inList(c), s.column.id, 'stays: the move-back score 8 stands');
  assert.equal(s.scoring(), 2);
});

test('Profiles history unreadable: every card is rescored and the error is logged', async () => {
  const s = await setup({ score: () => 1 });
  s.loosen();
  await s.clearDefaults();
  const c = await traced(s, 'k:nohist', 7, s.column.id);
  const logs: string[] = [];
  s.fake.failNext('GET', new RegExp(`/boards/${BOARDS.profiles}/actions`), 500, 20);
  await refilterColumn({ ...s.ctx(), log: (l) => logs.push(l) }, {});
  assert.equal(await s.inList(c), s.irrelevant.id, 'rescored 1: out');
  assert.ok(logs.some((l) => /Profiles history unreadable/.test(l)));
});

// --- one resume cursor over run columns, then Irrelevant ---

/** Freeze the clock, and push it past the plan budget after `n` cards' comments have been read. */
function stopPlanAfter(s: Awaited<ReturnType<typeof setup>>, n: number) {
  const realNow = Date.now;
  const base = realNow();
  Date.now = () => base;
  const realComments = s.api.cardComments;
  const read: string[] = [];
  (s.api as unknown as Record<string, unknown>).cardComments = async (id: string, o: unknown) => {
    read.push(id);
    if (read.length === n) Date.now = () => base + WORK_MS + 1;
    return (realComments as (id: string, o: unknown) => Promise<unknown>)(id, o);
  };
  return { read, restore: () => { Date.now = realNow; (s.api as unknown as Record<string, unknown>).cardComments = realComments; } };
}

/** Three traced cards in the run column and two bot-moved cards in Irrelevant that pass again. */
async function cursorBoard(s: Awaited<ReturnType<typeof setup>>) {
  s.loosen();
  await s.clearDefaults();
  const cols = [];
  for (const k of ['k:c1', 'k:c2', 'k:c3']) cols.push(await traced(s, k, 7, s.column.id));
  const irr = [];
  for (const k of ['k:i1', 'k:i2']) irr.push(await belowMin(s, k, 7, 'PLACE_NOT_KEPT: "Munich"'));
  return { cols, irr };
}

test('cursor: second refilter continues exactly after the first one, across the column → Irrelevant boundary', async () => {
  const s = await setup({ score: () => 1 });
  const { cols, irr } = await cursorBoard(s);
  const stop = stopPlanAfter(s, 3); // c3, c2, c1 planned; Irrelevant not reached
  let r1;
  try { r1 = await s.run(); } finally { stop.restore(); }
  assert.equal(r1.refilter, `${s.column.id}.${cols[0]!.id}`, 'cursor = the last column card');
  assert.match(r1.text, /2 cards not checked yet; ask again to continue/);
  assert.equal(await s.inList(irr[0]!), s.irrelevant.id);
  await s.reply(r1);

  const watch = stopPlanAfter(s, Infinity);
  let r2;
  try { r2 = await s.run(); } finally { watch.restore(); }
  assert.ok(cols.every((c) => !watch.read.includes(c.id)), 'run-column cards are not read again');
  assert.equal(await s.inList(irr[0]!), s.column.id, 'i1 restored');
  assert.equal(await s.inList(irr[1]!), s.column.id, 'i2 restored');
  assert.equal(r2.refilter, 'done');
  assert.ok(!/not checked yet/.test(r2.text));
  assert.equal(s.scoring(), 0);
});

test('cursor: after a full pass the next refilter starts fresh and checks new Irrelevant cards', async () => {
  const s = await setup({ score: () => 1 });
  const { irr } = await cursorBoard(s);
  const stop = stopPlanAfter(s, 4); // c3, c2, c1, i2
  let r1;
  try { r1 = await s.run(); } finally { stop.restore(); }
  assert.equal(r1.refilter, `${s.irrelevant.id}.${irr[1]!.id}`);
  assert.equal(await s.inList(irr[1]!), s.column.id, 'i2 restored');
  assert.equal(await s.inList(irr[0]!), s.irrelevant.id, 'i1 not reached');
  await s.reply(r1);

  const r2 = await s.run();
  assert.equal(await s.inList(irr[0]!), s.column.id, 'i1 restored by the continuation');
  assert.equal(r2.refilter, 'done');
  await s.reply(r2);

  // A newer card than the old cursor: skipped forever if that cursor were still read.
  const i3 = await belowMin(s, 'k:i3', 7, 'PLACE_NOT_KEPT: "Munich"');
  const r3 = await s.run();
  assert.equal(await s.inList(i3), s.column.id, 'fresh pass reaches the new Irrelevant card');
  assert.equal(r3.refilter, 'done');
});

test('cursor: a marker planted by another member is ignored', async () => {
  const s = await setup();
  const planted = formatMarker({ actionId: 'fa4e00000000000000000a11', cls: 'model', refilter: `${s.irrelevant.id}.${'0'.repeat(24)}` });
  s.fake.setNow(new Date(Date.parse(REPLY_CLOCK) + 3_600_000));
  s.fake.addComment(s.status.id, USER, `continue please\n${planted}`);
  s.fake.addComment(s.berlin.id, USER, planted);
  await s.run();
  assert.equal(await s.inList(s.munich), s.irrelevant.id, 'munich was checked: the planted cursor did not skip it');
});

test('cursor: a bot reply without a refilter marker does not reset or set it', async () => {
  const s = await setup({ score: () => 1 });
  const { cols, irr } = await cursorBoard(s);
  const stop = stopPlanAfter(s, 3);
  let r1;
  try { r1 = await s.run(); } finally { stop.restore(); }
  await s.reply(r1);
  await s.reply({ text: 'Some other answer.' }); // e.g. a `why` reply, newer
  const watch = stopPlanAfter(s, Infinity);
  try { await s.run(); } finally { watch.restore(); }
  assert.ok(cols.every((c) => !watch.read.includes(c.id)), 'still resumed after the column');
  assert.equal(await s.inList(irr[1]!), s.column.id);
});

// --- rescued cards ---

test('rescued card in a run column is never moved again, for filter or score', async () => {
  const s = await setup({ score: () => 1 });
  await s.run();
  assert.equal(await s.inList(s.munich), s.irrelevant.id);
  const later = new Date('2027-01-01T00:00:00.000Z');
  s.fake.setCardMovedBy(s.munich.id, s.column.id, USER, later); // user drags it back
  const low = await belowMin(s, 'k:rescued-low', 2);
  s.fake.setCardMovedBy(low.id, s.column.id, USER, later);
  const before = { munich: s.fake.commentsOn(s.munich.id).length, low: s.fake.commentsOn(low.id).length };
  s.fake.addDescChange(BOARDS.profiles, 'My dream job', FAR_FUTURE);
  await s.run();
  assert.equal(await s.inList(s.munich), s.column.id, 'filter-failing rescued card stays');
  assert.equal(await s.inList(low), s.column.id, 'below-min rescued card stays');
  assert.equal(s.fake.commentsOn(s.munich.id).length, before.munich);
  assert.equal(s.fake.commentsOn(low.id).length, before.low);
  assert.equal(await s.inList(s.berlin), s.irrelevant.id, 'an unrescued card still moves for score');
});

test('rescued card in To apply is untouched', async () => {
  const s = await setup({ score: () => 1 });
  await s.run();
  s.fake.setCardMovedBy(s.munich.id, s.toApply.id, USER, new Date('2027-01-01T00:00:00.000Z'));
  const n = s.fake.commentsOn(s.munich.id).length;
  s.fake.addDescChange(BOARDS.profiles, 'My dream job', FAR_FUTURE);
  await s.run();
  assert.equal(await s.inList(s.munich), s.toApply.id);
  assert.equal(s.fake.commentsOn(s.munich.id).length, n);
});

// --- N2: every unchecked card reported ---

test('scoring window cut: unscored cards are reported, never "Nothing to change."', async () => {
  const realNow = Date.now;
  const base = realNow();
  const s = await setup({ score: () => { Date.now = () => base + WORK_MS + 1; return 7; } });
  s.loosen();
  await s.clearDefaults();
  const cards = [];
  for (let i = 0; i < 5; i++) cards.push(await s.card('Acme — Editor', desc(`k:untraced${i}`, 'Berlin')));
  Date.now = () => base;
  let r;
  try { r = await s.run(); } finally { Date.now = realNow; }
  assert.equal(s.scoring(), 3, 'three workers started before the window closed');
  assert.match(r.text, /2 cards not checked yet; ask again to continue/);
  assert.notEqual(r.text, 'Nothing to change.');
  assert.equal(r.refilter, `${s.column.id}.${cards[2]!.id}`, 'resumes after the last scored card');
});

test('scoring quota cut: the rest is reported and resumed', async () => {
  const s = await setup({ score: () => 'quota' });
  s.loosen();
  await s.clearDefaults();
  for (let i = 0; i < 2; i++) await s.card('Acme — Editor', desc(`k:q${i}`, 'Berlin'));
  const r = await s.run();
  assert.match(r.text, /2 cards not checked yet/);
  assert.equal(r.refilter, 'done', 'nothing finished: the next refilter starts from the beginning');
});

test('markerScore reads only code-written scores, never evidence quoted from a job', () => {
  assert.equal(markerScore(moveMarker('SCORE_BELOW_MIN: "3/10"', LIST_ID)), 3);
  assert.equal(markerScore(`${MOVE_BACK_MARKER} · score 8/10`), 8);
  assert.equal(markerScore(MOVE_BACK_MARKER), null, 'old move-back carries no score');
  assert.equal(markerScore(moveMarker('TITLE_EXCLUDE: "SCORE_BELOW_MIN: "9/10""', LIST_ID)), null);
  assert.equal(markerScore(`user text\n${MOVE_BACK_MARKER} · score 8/10`), null);
});

// --- NI3: one overall deadline; every refilter finishes at least one card ---

/** Consecutive refilters on a virtual clock until one says `done`; returns each run's cursor and moves. */
async function untilDone(s: Awaited<ReturnType<typeof setup>>, clock: { t: number }, maxRuns: number) {
  const realNow = Date.now;
  Date.now = () => clock.t;
  const runs: { refilter: string; out: number }[] = [];
  try {
    for (let i = 0; i < maxRuns; i++) {
      const r = await s.run();
      runs.push({ refilter: r.refilter!, out: Number(/out (\d+)/.exec(r.text)?.[1] ?? 0) });
      await s.reply(r);
      clock.t += 60_000;
      if (r.refilter === 'done') break;
    }
  } finally { Date.now = realNow; }
  return runs;
}

/** Cursors strictly advance in refilter's order: run column first, then Irrelevant; newest card first. */
function assertForward(runs: { refilter: string }[], order: string[]) {
  assert.equal(runs.at(-1)!.refilter, 'done', `finished: ${JSON.stringify(runs)}`);
  let last: [number, string] = [-1, ''];
  for (const r of runs.slice(0, -1)) {
    const [list, card] = r.refilter.split('.') as [string, string];
    const at = order.indexOf(list);
    assert.ok(at >= 0, r.refilter);
    assert.ok(at > last[0] || (at === last[0] && card < last[1]), `cursor moves strictly forward: ${JSON.stringify(runs)}`);
    last = [at, card];
  }
}

test('large board after a Profiles edit, slow model: each refilter moves the cursor forward until done', async () => {
  const clock = { t: Date.now() };
  const s = await setup({
    compile: () => { clock.t += 30_000; return ANYWHERE; },
    score: () => { clock.t += 20_000; return 1; },
  });
  await s.clearDefaults();
  for (let i = 0; i < 2 * CHUNK + 5; i++) await s.card('Acme — Editor', desc(`k:big${i}`, 'Berlin'));
  s.fake.addDescChange(BOARDS.profiles, 'My dream job', FAR_FUTURE);
  const runs = await untilDone(s, clock, 30);
  assert.ok(runs.length > 2, 'the board takes several refilters');
  assertForward(runs, [s.column.id, s.irrelevant.id]);
  assert.equal(runs.reduce((n, r) => n + r.out, 0), 2 * CHUNK + 5, 'every card moved once');
});

/** Date.now runs in real time, shifted by `offset` (a slow step adds to it). */
function shiftedClock() {
  const realNow = Date.now;
  const c = { offset: 0, restore: () => { Date.now = realNow; } };
  Date.now = () => realNow() + c.offset;
  return c;
}

test('compile overruns the work window a little: the first card is still scored and the cursor advances', async () => {
  const clock = shiftedClock();
  try {
    const s = await setup({
      compile: () => { clock.offset += HANDLER_BUDGET_MS - FIRST_CARD_MIN_MS - 15_000; return ANYWHERE; },
      score: () => 1,
    });
    await s.clearDefaults();
    const old = await s.card('Acme — Editor', desc('k:late-old', 'Berlin'));
    const newer = await s.card('Acme — Editor', desc('k:late-new', 'Berlin'));
    const r = await s.run();
    assert.equal(s.scoring(), 1, 'only the first card is scored');
    assert.equal(await s.inList(newer), s.irrelevant.id, 'first card finished');
    assert.equal(await s.inList(old), s.column.id);
    assert.equal(r.refilter, `${s.column.id}.${newer.id}`);
    assert.match(r.text, /1 card not checked yet/);
  } finally { clock.restore(); }
});

test('compile leaves under a minute: no scoring, an honest reply, the cursor unchanged', async () => {
  const clock = shiftedClock();
  try {
    const s = await setup({
      compile: () => { clock.offset += HANDLER_BUDGET_MS - FIRST_CARD_MIN_MS + 10_000; return ANYWHERE; },
      score: () => 1,
    });
    await s.clearDefaults();
    const c = await s.card('Acme — Editor', desc('k:toolate', 'Berlin'));
    const r = await s.run();
    assert.equal(r.text, 'Ran out of time before checking any card; ask again.');
    assert.equal(r.refilter, undefined, 'no refilter param: the previous cursor stands');
    assert.equal(s.scoring(), 0);
    assert.equal(await s.inList(c), s.column.id);
  } finally { clock.restore(); }
});

test('an aborted request stops a hanging score call', { timeout: 10_000 }, async () => {
  const s = await setup();
  s.loosen();
  await s.clearDefaults();
  const c = await s.card('Acme — Editor', desc('k:hang', 'Berlin'));
  const controller = new AbortController();
  const base = s.ctx();
  const fetchImpl: typeof s.llm.fetchImpl = async (url, init) => {
    const { messages } = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
    if (!messages.some((m) => m.content.includes('You score job postings'))) return s.llm.fetchImpl(url, init);
    setTimeout(() => controller.abort(new Error('comment timeout')), 20);
    // The provider never answers; like fetch, only the request's signal ends the wait.
    return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true }));
  };
  const started = Date.now();
  const r = await refilterColumn({ ...base, signal: controller.signal, call: { fetchImpl, retries: 0 } }, {});
  assert.ok(Date.now() - started < 5_000, 'returned promptly');
  assert.equal(await s.inList(c), s.column.id);
  assert.notEqual(r.refilter, `${s.column.id}.${c.id}`, 'the unscored card is not counted as finished');
});
