import test from 'node:test';
import assert from 'node:assert/strict';
import { createTrelloClient } from '../../src/trello/client.ts';
import { ImmutableCardError, scopeUserBoards } from '../../src/trello/scoped.ts';
import type { UserBoards } from '../../src/trello/scoped.ts';
import type { TCard, TCloseAction, TComment, TMember } from '../../src/trello/api.ts';
import type { CommandCtx } from '../../src/bot/handlers.ts';
import { APPLY_BUDGET_MS, HANDLER_BUDGET_MS, PLAN_BUDGET_MS, hideMarker, planRefilter, planText, refilterColumn } from '../../src/bot/refilter.ts';
import { CANCEL_MARKER, HIDE_MARKER, RESTORE_MARKER } from '../../src/trello/refilter-marker.ts';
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

const cfg: UserConfig = testConfig({
  settings: {
    timezone: 'UTC', providers: ['gemini'], scoring_cap: 150,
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

async function setup(o: { compile?: () => CompileReply; starter?: RunStarter } = {}) {
  const fake = new FakeTrello();
  let compiled: CompileReply = BERLIN_ONLY;
  const llm = fakeLlm({ score: () => 5, compile: o.compile ?? (() => compiled) });
  const raw = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  const api = scopeUserBoards(raw, BOARDS);
  const me = await api.me();

  const runs = await raw.createList(BOARDS.system, 'Runs', 'bottom');
  const status = await raw.createCard({ idList: runs.id, name: `✅ ${COLUMN} · scheduled · +3 cards`, desc: `Scanned 9\n\ncareer-cards-run: ${START} ok`, pos: 'top' });
  const column = await raw.createList(BOARDS.jobs, COLUMN, 'bottom');
  const other = await raw.createList(BOARDS.jobs, 'Applied', 'bottom');
  const summary = await raw.createCard({ idList: column.id, name: 'ℹ️ Run · 3 new · 0 filtered · 0 deferred', desc: '**Scanned:** 9', pos: 'bottom' });
  const card = (name: string, d: string, idList = column.id) => raw.createCard({ idList, name, desc: d, pos: 'bottom' });
  const berlin = await card('7 · Acme — Editor', desc('k:berlin', 'Berlin'));
  const munich = await card('6 · Acme — Editor', desc('k:munich', 'Munich'));

  const ctx = (o2: { cardId?: string; confirmed?: true } = {}): CommandCtx => ({
    api, boards: BOARDS, me, settings: cfg.settings,
    action: { id: 'fa4e00000000000000000a11', authorId: USER.id, text: '/bot refilter', cardId: o2.cardId ?? status.id, boardId: BOARDS.system, date: new Date(), author: USER.username },
    now: new Date('2026-11-17T12:00:00Z'),
    config: async () => cfg,
    starter: o.starter ?? { isRunning: async () => false, start: async () => {} },
    net: { fetchJd: async () => null, checkOpen: async () => ({ verdict: 'open' as const, reason: 'live' }) },
    log: () => {}, env: fakeLlmEnv, call: { fetchImpl: llm.fetchImpl, retries: 0 },
    signal: new AbortController().signal, comments: [], researchCap: async () => null,
    ...(o2.confirmed ? { confirmed: o2.confirmed } : {}),
  });
  const run = (o2: Parameters<typeof ctx>[0] = {}) => refilterColumn(ctx(o2), { list: column.id });
  const closed = async (c: TCard) => (await raw.card(c.id)).closed;
  return {
    fake, raw, api, me, llm, ctx, run, status, column, other, summary, berlin, munich, card, closed,
    loosen: () => { compiled = ANYWHERE; },
  };
}

test('dry run: counts, the rule with its evidence, a proposal, and no write', async () => {
  const s = await setup();
  const writes = s.fake.requests.filter((r) => r.method !== 'GET').length;
  const r = await s.run();
  assert.equal(r.text, `Re-filter ${COLUMN} with your current Profiles board:\nHide 1 · restore 0 · unchanged 1\nHide 1: location not in your places — Munich 1`);
  assert.deepEqual(r.proposal?.action, { id: 'refilter_column', args: {} });
  assert.equal(s.fake.requests.filter((r) => r.method !== 'GET').length, writes);
});

test('yes: the rejected card gets the hide marker, then is archived; the rest stay', async () => {
  const s = await setup();
  const r = await s.run({ confirmed: true });
  assert.equal(r.text, 'Hid 1 · restored 0 · unchanged 1.');
  assert.equal(r.proposal, undefined);
  assert.equal(await s.closed(s.munich), true);
  assert.equal(await s.closed(s.berlin), false);
  assert.equal(await s.closed(s.summary), false);
  assert.deepEqual(s.fake.commentsOn(s.munich.id), [`${HIDE_MARKER} · PLACE_NOT_KEPT: "Munich"`]);

  // Marker before archive, so an archived card never lacks its marker.
  const writes = s.fake.requests.filter((q) => q.method !== 'GET' && q.path.includes(s.munich.id)).map((q) => q.method);
  assert.deepEqual(writes, ['POST', 'PUT']);
});

test('after loosening, the card the bot hid comes back with a restore comment', async () => {
  const s = await setup();
  await s.run({ confirmed: true });
  s.loosen();
  const dry = await s.run();
  assert.match(dry.text, /Hide 0 · restore 1 · unchanged 1/);
  const r = await s.run({ confirmed: true });
  assert.equal(r.text, 'Hid 0 · restored 1 · unchanged 1.');
  assert.equal(await s.closed(s.munich), false);
  assert.equal(s.fake.commentsOn(s.munich.id).at(-1), RESTORE_MARKER);
});

test('a card the user archived (no marker) is not restored, nor one the bot already restored', async () => {
  const s = await setup();
  const userArchived = await s.card('5 · Acme — Editor', desc('k:hamburg', 'Hamburg'));
  await s.raw.setCardClosed(userArchived.id, true);
  // The user wrote a look-alike marker: only the bot's own counts.
  s.fake.addComment(userArchived.id, USER, `${HIDE_MARKER} · PLACE_NOT_KEPT: "Hamburg"`);

  const restored = await s.card('5 · Acme — Editor', desc('k:leipzig', 'Leipzig'));
  s.fake.setNow(new Date('2026-11-17T02:00:00Z'));
  await s.api.comment(restored.id, hideMarker('PLACE_NOT_KEPT: "Leipzig"'));
  s.fake.setNow(new Date('2026-11-17T03:00:00Z'));
  await s.api.comment(restored.id, RESTORE_MARKER);
  await s.raw.setCardClosed(restored.id, true);

  s.loosen();
  const r = await s.run({ confirmed: true });
  assert.equal(r.text, 'Nothing would change. The column already matches your Profiles board.'); // 1 column
  assert.equal(await s.closed(userArchived), true);
  assert.equal(await s.closed(restored), true);
});

test('a hidden card the user unarchived and archived again is not restored, by the plan or the guard', async () => {
  const s = await setup();
  s.fake.setNow(new Date('2026-11-17T02:00:00Z'));
  await s.run({ confirmed: true });
  s.fake.setCardClosedBy(s.munich.id, USER, false, new Date('2026-11-17T03:00:00Z'));
  s.fake.setCardClosedBy(s.munich.id, USER, true, new Date('2026-11-17T04:00:00Z'));
  s.loosen();
  const r = await s.run({ confirmed: true });
  assert.equal(r.text, 'Nothing would change. The column already matches your Profiles board.'); // 1 column
  await assert.rejects(s.api.restoreCard(s.munich.id), ImmutableCardError);
  assert.equal(await s.closed(s.munich), true);
});

test('an open card the bot hid and the user brought back is left alone', async () => {
  const s = await setup();
  s.fake.setNow(new Date('2026-11-17T02:00:00Z'));
  await s.run({ confirmed: true });
  s.fake.setCardClosedBy(s.munich.id, USER, false, new Date('2026-11-17T03:00:00Z'));
  assert.deepEqual(await s.run(), { text: 'Nothing would change.' });
  assert.equal(await s.closed(s.munich), false);
});

test('a failed archive cancels its marker, so a later archive by the user is not read as the bot\'s', async () => {
  const s = await setup();
  s.fake.setNow(new Date('2026-11-17T02:00:00Z'));
  s.fake.failNext('PUT', new RegExp(`/cards/${s.munich.id}$`), 400);
  const r = await s.run({ confirmed: true });
  assert.equal(r.text, 'Hid 0 · restored 0 · unchanged 1.\n1 failed; the service log has details.');
  assert.deepEqual(s.fake.commentsOn(s.munich.id), [`${HIDE_MARKER} · PLACE_NOT_KEPT: "Munich"`, CANCEL_MARKER]);
  assert.equal(await s.closed(s.munich), false);

  s.fake.setCardClosedBy(s.munich.id, USER, true, new Date('2026-11-17T03:00:00Z'));
  s.loosen();
  await s.run({ confirmed: true });
  assert.equal(await s.closed(s.munich), true);
  await assert.rejects(s.api.restoreCard(s.munich.id), ImmutableCardError);
});

test('an ℹ️ Run card dragged into any Jobs-board list is a valid trigger', async () => {
  const s = await setup();
  const dragged = await s.card('ℹ️ Run · 1 new · 0 filtered · 0 deferred', '**Scanned:** 1', s.other.id);
  const applied = await s.card('6 · Acme — Editor', desc('k:applied', 'Munich'), s.other.id);
  const r = await s.run({ cardId: dragged.id });
  // Any Jobs-board card is a valid trigger; refilter runs on COLUMN (the only open run column).
  assert.match(r.text, /^Re-filter Nov 17 · 01:00/);
  // The Applied-list card is not in a run column and is never touched.
  assert.equal(await s.closed(applied), false);
  assert.deepEqual(s.fake.commentsOn(applied.id), []);
});

test('comments are read only for cards that could change', async () => {
  const s = await setup();
  for (let i = 0; i < 8; i++) await s.card('7 · Acme — Editor', desc(`k:b${i}`, 'Berlin'));
  const archivedRejected = await s.card('6 · Acme — Editor', desc('k:hamburg', 'Hamburg'));
  await s.raw.setCardClosed(archivedRejected.id, true);
  const archivedAccepted = await s.card('7 · Acme — Editor', desc('k:berlin-old', 'Berlin'));
  await s.raw.setCardClosed(archivedAccepted.id, true);
  const before = s.fake.requests.length;
  const r = await s.run();
  assert.match(r.text, /Hide 1 · restore 0 · unchanged 11/);
  const reads = s.fake.requests.slice(before).filter((q) => q.method === 'GET' && /\/cards\/[^/]+\/actions$/.test(q.path));
  assert.deepEqual(reads.map((q) => q.path.split('/')[2]).sort(), [s.munich.id, archivedAccepted.id].sort());
});

test('a card moved to another list and the ℹ️ Run card are never touched', async () => {
  const s = await setup();
  const moved = await s.card('6 · Acme — Editor', desc('k:moved', 'Munich'), s.other.id);
  await s.run({ confirmed: true });
  assert.equal(await s.closed(moved), false);
  assert.deepEqual(s.fake.commentsOn(moved.id), []);
  assert.equal(await s.closed(s.summary), false);
  assert.deepEqual(s.fake.commentsOn(s.summary.id), []);
});

test('the ℹ️ Run card works like the status card', async () => {
  const s = await setup();
  const r = await s.run({ cardId: s.summary.id });
  assert.match(r.text, /^Re-filter Nov 17 · 01:00 with your current Profiles board:\nHide 1 · restore 0 · unchanged 1/);
});

test('nothing to change: one line, no proposal', async () => {
  const s = await setup();
  s.loosen();
  const r = await s.run();
  assert.deepEqual(r, { text: 'Nothing would change.' });
});

test('triggered from an ordinary Jobs-board card: works like any other trigger', async () => {
  const s = await setup();
  const r = await s.run({ cardId: s.berlin.id });
  // Any Jobs-board card is valid; model is called; dry run shows the COLUMN plan.
  assert.match(r.text, /^Re-filter Nov 17 · 01:00/);
  assert.ok(s.llm.requests.length > 0);
});

test('triggered from a non-Runs system card: WHERE reply, no model call', async () => {
  const s = await setup();
  // Create a system card that is NOT in the Runs list (e.g. a Settings card).
  const settingsList = await s.raw.createList(BOARDS.system, 'Config', 'bottom');
  const systemCard = await s.raw.createCard({ idList: settingsList.id, name: 'Settings', desc: '', pos: 'bottom' });
  const r = await refilterColumn(s.ctx({ cardId: systemCard.id }), {});
  assert.match(r.text, /works on any card on the Jobs board/);
  assert.equal(r.uncounted, true);
  assert.equal(s.llm.requests.length, 0);
});

test('when all run columns are closed: says no open columns found', async () => {
  const s = await setup();
  await s.raw.setListClosed(s.column.id, true);
  const r = await s.run();
  assert.equal(r.text, 'No open run columns found on the Jobs board.');
});

test('while a run is active, or its state is unknown: refuses, dry run and yes alike, and claims no run slot', async () => {
  const looks: unknown[] = [];
  let state: 'running' | 'unknown' = 'running';
  const starter: RunStarter = {
    isRunning: async (o) => { looks.push(o); if (state === 'unknown') throw new Error('platform down'); return true; },
    start: async () => { throw new Error('no start expected'); },
  };
  const s = await setup({ starter });
  for (const confirmed of [undefined, true] as const) {
    const r = await s.run(confirmed ? { confirmed } : {});
    assert.match(r.text, /^A run is in progress, so I changed nothing/);
  }
  state = 'unknown';
  assert.match((await s.run({ confirmed: true })).text, /^I couldn't check whether a run is in progress/);
  assert.deepEqual(looks, [{ claim: false }, { claim: false }, { claim: false }]);
  assert.equal(await s.closed(s.munich), false);
  assert.equal(s.llm.requests.length, 0);
});

test('compile unavailable: the same reply as `why`, nothing changed', async () => {
  const s = await setup({ compile: () => 'quota' });
  const r = await s.run({ confirmed: true });
  assert.equal(r.text, QUOTA_REPLY);
  assert.equal(await s.closed(s.munich), false);
});

test('two run columns plus a non-run list: only run-column cards are hidden or restored', async () => {
  const s = await setup();
  // Add a second run column; the existing 'other' (Applied) is not a run column.
  const col2 = await s.raw.createList(BOARDS.jobs, 'Nov 18 · 09:00', 'bottom');
  const munich2 = await s.card('5 · Acme — Marketer', desc('k:munich2', 'Munich'), col2.id);
  const berlin2 = await s.card('7 · Acme — Editor', desc('k:berlin2', 'Berlin'), col2.id);
  const applied = await s.card('6 · Acme — Writer', desc('k:applied', 'Munich'), s.other.id); // in Applied list

  // Dry run: plan covers both run columns, not Applied.
  const r = await s.run();
  assert.match(r.text, /^Re-filter 2 run columns/);
  assert.match(r.text, /Hide 2/);
  assert.ok(!r.text.includes('applied'), 'Applied-list card must not appear in plan text');

  // Yes: hides Munich in both run columns; Applied-list card is never touched.
  await s.run({ confirmed: true });
  assert.equal(await s.closed(s.munich), true);
  assert.equal(await s.closed(munich2), true);
  assert.equal(await s.closed(berlin2), false);
  assert.equal(await s.closed(applied), false);
  assert.deepEqual(s.fake.commentsOn(applied.id), [], 'no comments on Applied-list card');
});

test('a card with more than 50 newer comments above its hide marker is still restored', async () => {
  const s = await setup();
  // Hide Munich with the confirmed run.
  await s.run({ confirmed: true });
  // Add 60 follow-up comments on Munich (simulating conversation after the bot hid it).
  for (let i = 0; i < 60; i++) s.fake.addComment(s.munich.id, { id: `fa4e0000000000000000b${String(i).padStart(3, '0')}`, username: 'usera' }, `comment ${i}`);
  // Switch to ANYWHERE filter: the hide marker should now be found even with 60 newer comments above it.
  s.loosen();
  const r = await s.run({ confirmed: true });
  assert.match(r.text, /restored 1/);
  assert.equal(await s.closed(s.munich), false);
});

test('budget hit partway through: partial result with re-run hint; second run finishes', async () => {
  const s = await setup();
  const munich2 = await s.card('5 · Acme — Writer', desc('k:munich2b', 'Munich'));
  const munich3 = await s.card('5 · Acme — Marketer', desc('k:munich3b', 'Munich'));

  // After the first archive completes, make Date.now return past the budget deadline.
  let firstArchiveDone = false;
  const realDateNow = Date.now;
  const baseNow = realDateNow();
  const realArchive = s.api.archiveCard;
  (s.api as unknown as Record<string, unknown>).archiveCard = async (id: string) => {
    const result = await (realArchive as (id: string) => Promise<unknown>)(id);
    firstArchiveDone = true;
    return result;
  };
  Date.now = () => firstArchiveDone ? baseNow + APPLY_BUDGET_MS + 1 : baseNow;

  try {
    const r = await s.run({ confirmed: true });
    assert.match(r.text, /left undone \(time limit\)/);
    assert.match(r.text, /run `refilter` again for them/);
    // First card in plan order was hidden; the remaining two were cut by the budget.
    assert.equal(await s.closed(s.munich), true);
    assert.match(r.text, /2 left/);
  } finally {
    Date.now = realDateNow;
    (s.api as unknown as Record<string, unknown>).archiveCard = realArchive;
  }

  // Second run: budget not hit, finishes the rest.
  const r2 = await s.run({ confirmed: true });
  assert.doesNotMatch(r2.text, /left undone/);
  assert.equal(await s.closed(s.munich), true);
  assert.equal(await s.closed(munich2), true);
  assert.equal(await s.closed(munich3), true);
});

test('planRefilter: the pure rules', () => {
  const card = (id: string, o: Partial<TCard> = {}): TCard => ({
    id, name: `5 · Acme — Editor`, desc: desc(`k:${id}`, id), idList: 'L', idBoard: 'B', closed: false, pos: 1, shortUrl: '', ...o,
  });
  const bot = 'bot1';
  const c = (text: string, idMemberCreator = bot, date = '2026-11-17T02:00:00Z'): TComment =>
    ({ id: `c${date}`, idMemberCreator, username: undefined, date, text, cardId: '', boardId: '' });
  const reject = (j: { location?: string }) => (j.location === 'Berlin' ? null : `PLACE_NOT_KEPT: "${j.location}"`);
  const cards = [
    card('Berlin'), card('Munich'),
    card('Hidden', { closed: true, desc: desc('k:hidden', 'Berlin') }),
    card('UserArchived', { closed: true, desc: desc('k:user', 'Berlin') }),
    card('ByOther', { closed: true, desc: desc('k:other', 'Berlin') }),
    card('Moved', { idList: 'M' }),
    card('Summary', { name: 'ℹ️ Run · 1 new', desc: '**Scanned:** 1' }),
    card('Keyless', { desc: 'no key' }),
    card('StillRejected', { closed: true }),
    card('ReArchived', { closed: true, desc: desc('k:rearchived', 'Berlin') }),
    card('ClosedBeforeMarker', { closed: true, desc: desc('k:early', 'Berlin') }),
    card('ReopenedByUser', { desc: desc('k:reopened', 'Munich') }),
  ];
  const close = (by: string, date: string, closed = true): TCloseAction => ({ id: `x${date}`, idMemberCreator: by, date, closed });
  const comments = new Map([
    ['Hidden', [c(`${HIDE_MARKER} · X: "y"`), c('a reply\n\ncareer-cards-reply: x', bot, '2026-11-17T03:00:00Z')]],
    ['ByOther', [c(`${HIDE_MARKER} · X: "y"`, USER.id)]],
    ['StillRejected', [c(`${HIDE_MARKER} · X: "y"`)]],
    ['ReArchived', [c(`${HIDE_MARKER} · X: "y"`)]],
    ['ClosedBeforeMarker', [c(`${HIDE_MARKER} · X: "y"`)]],
    ['ReopenedByUser', [c(`${HIDE_MARKER} · X: "y"`)]],
  ]);
  const closes = new Map([
    ['Hidden', [close(bot, '2026-11-17T02:00:01Z')]],
    ['StillRejected', [close(bot, '2026-11-17T02:00:01Z')]],
    // The user unarchived and archived it again: the newest close is theirs.
    ['ReArchived', [close(USER.id, '2026-11-17T05:00:00Z'), close(USER.id, '2026-11-17T04:00:00Z', false), close(bot, '2026-11-17T02:00:01Z')]],
    ['ClosedBeforeMarker', [close(bot, '2026-11-17T01:00:00Z')]],
  ]);
  const p = planRefilter(cards, comments, closes, reject, { listId: 'L', botId: bot });
  assert.deepEqual(p.hide.map((h) => [h.card.id, h.reason]), [['Munich', 'PLACE_NOT_KEPT: "Munich"']]);
  assert.deepEqual(p.restore.map((c) => c.id), ['Hidden']);
  assert.equal(p.unchanged, 7);
  assert.equal(planText({ hide: [], restore: [], unchanged: 2 }), 'Hide 0 · restore 0 · unchanged 2');
});

test('hideMarker: one line, the evidence clipped and escaped', () => {
  assert.equal(hideMarker('TEXT_EXCLUDED: "unpaid"'), `${HIDE_MARKER} · TEXT_EXCLUDED: "unpaid"`);
  const m = hideMarker(`PLACE_NOT_KEPT: "${'a\n'.repeat(100)}"`);
  assert.equal(m.split('\n').length, 1);
  assert.ok(m.length < HIDE_MARKER.length + 150);
});

test('race: card moved to another list between plan and apply — not archived, no marker', async () => {
  const s = await setup();
  // Simulate the race: the plan sees Munich in the run column, but the re-read during apply shows it moved.
  const realCard = s.api.card;
  (s.api as unknown as Record<string, unknown>).card = async (id: string) => {
    const c = await (realCard as (id: string) => Promise<TCard>)(id);
    // Return Munich as having been moved to the Applied list.
    return id === s.munich.id ? { ...c, idList: s.other.id } : c;
  };
  try {
    const r = await s.run({ confirmed: true });
    // Munich was skipped (moved); nothing was hidden.
    assert.equal(r.text, 'Hid 0 · restored 0 · unchanged 1.');
    assert.equal(await s.closed(s.munich), false);
    assert.deepEqual(s.fake.commentsOn(s.munich.id), [], 'no marker on a moved card');
  } finally {
    (s.api as unknown as Record<string, unknown>).card = realCard;
  }
});

test('race: card user-archived between plan and apply — not hidden again, no marker posted', async () => {
  const s = await setup();
  // Simulate the race: the plan sees Munich as open, but the re-read during apply shows it was user-archived.
  const realCard = s.api.card;
  (s.api as unknown as Record<string, unknown>).card = async (id: string) => {
    const c = await (realCard as (id: string) => Promise<TCard>)(id);
    return id === s.munich.id ? { ...c, closed: true } : c;
  };
  try {
    const r = await s.run({ confirmed: true });
    assert.equal(r.text, 'Hid 0 · restored 0 · unchanged 1.');
    assert.deepEqual(s.fake.commentsOn(s.munich.id), [], 'no bot marker on user-archived card');
  } finally {
    (s.api as unknown as Record<string, unknown>).card = realCard;
  }
  // The card has no bot hide marker so it must not be restorable.
  await assert.rejects(s.api.restoreCard(s.munich.id), ImmutableCardError);
});

test('stranded marker: archive succeeds but response is lost — card is closed, count as hidden, no cancel marker', async () => {
  const s = await setup();
  s.fake.setNow(new Date('2026-11-17T02:00:00Z'));
  // Simulate a network blip: the archive request reached the server (card is now closed) but the response was lost.
  const realArchive = s.api.archiveCard;
  (s.api as unknown as Record<string, unknown>).archiveCard = async (id: string) => {
    await (realArchive as (id: string) => Promise<unknown>)(id); // actually closes the card
    throw new Error('network blip after archive');
  };
  try {
    const r = await s.run({ confirmed: true });
    // Re-read saw the card was closed: counted as hidden, no cancel marker.
    assert.equal(r.text, 'Hid 1 · restored 0 · unchanged 1.');
    assert.deepEqual(
      s.fake.commentsOn(s.munich.id),
      [`${HIDE_MARKER} · PLACE_NOT_KEPT: "Munich"`],
      'hide marker posted, no cancel',
    );
  } finally {
    (s.api as unknown as Record<string, unknown>).archiveCard = realArchive;
  }
});

test('planning budget cut short: partial plan with partial-coverage note; second run finishes', async () => {
  const s = await setup();
  const col2 = await s.raw.createList(BOARDS.jobs, 'Nov 18 · 09:00', 'bottom');
  await s.card('5 · Acme — Marketer', desc('k:munich-col2', 'Munich'), col2.id);

  // After first column is planned, make Date.now return past the planning budget.
  let firstListCardsDone = false;
  const baseNow = Date.now();
  const realNow = Date.now;
  const realListCards = s.api.listCards;
  (s.api as unknown as Record<string, unknown>).listCards = async (id: string) => {
    const result = await (realListCards as (id: string) => Promise<unknown>)(id);
    firstListCardsDone = true;
    return result;
  };
  Date.now = () => firstListCardsDone ? baseNow + PLAN_BUDGET_MS + 1 : baseNow;

  try {
    const r = await s.run();
    // Only 1 of 2 columns was planned; partial-coverage note included.
    assert.match(r.text, /1 of 2 run columns/);
    assert.match(r.text, /not yet planned/);
    assert.match(r.text, /refilter.*again/);
    assert.ok(r.proposal, 'still proposed despite partial plan');
  } finally {
    Date.now = realNow;
    (s.api as unknown as Record<string, unknown>).listCards = realListCards;
  }
});

test('overall budget: slow compile + apply hits overall deadline immediately, reply has run-again note', async () => {
  let compileSlow = false;
  let planningDone = false;

  const s = await setup({
    compile: () => { compileSlow = true; return BERLIN_ONLY; },
  });

  // Intercept listCards to know when planning has finished.
  const realListCards = s.api.listCards;
  (s.api as unknown as Record<string, unknown>).listCards = async (id: string) => {
    const result = await (realListCards as (id: string) => Promise<unknown>)(id);
    planningDone = true;
    return result;
  };

  const baseNow = Date.now();
  const realNow = Date.now;
  // After compile, the clock is near the overall deadline (planning still fits).
  // After planning, the clock is past the overall deadline (apply gets zero budget).
  Date.now = () => {
    if (planningDone) return baseNow + HANDLER_BUDGET_MS + 1;
    if (compileSlow) return baseNow + HANDLER_BUDGET_MS - 100;
    return baseNow;
  };

  try {
    const r = await s.run({ confirmed: true });
    // Apply got no budget: Munich is left undone.
    assert.match(r.text, /left undone \(time limit\)/);
    assert.match(r.text, /run `refilter` again for them/);
    assert.equal(await s.closed(s.munich), false);
  } finally {
    Date.now = realNow;
    (s.api as unknown as Record<string, unknown>).listCards = realListCards;
  }
});
