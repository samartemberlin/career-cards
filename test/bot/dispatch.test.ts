import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTrelloClient } from '../../src/trello/client.ts';
import { scopeUserBoards } from '../../src/trello/scoped.ts';
import type { UserBoards } from '../../src/trello/scoped.ts';
import type { TMember } from '../../src/trello/api.ts';
import { createRecentIds, parseWebhook } from '../../src/serve/gate.ts';
import type { CommentAction } from '../../src/serve/gate.ts';
import { handleComment } from '../../src/bot/dispatch.ts';
import type { DispatchDeps } from '../../src/bot/dispatch.ts';
import { HANDLERS } from '../../src/bot/handlers.ts';
import { serialStarter, startRun } from '../../src/serve/runs.ts';
import type { CommandCtx, Handler } from '../../src/bot/handlers.ts';
import { formatMarker, parseMarker } from '../../src/bot/marker.ts';
import type { ReplyMarker } from '../../src/bot/marker.ts';
import { proposal } from '../../src/bot/confirm.ts';
import { loadUsage } from '../../src/bot/caps.ts';
import type { RunTrigger } from '../../src/run/stats.ts';
import { FakeTrello } from '../support/fake-trello.ts';
import { commentWebhook } from '../support/webhook.ts';
import { fakeModel } from '../support/fake-model.ts';
import type { Recording } from '../../tools/sample/scrub.ts';
import { useSampleConfig } from '../support/seed-layout.ts';

const DIR = join(import.meta.dirname, '..', 'fixtures', 'trello');
const load = (name: string): Recording =>
  JSON.parse(readFileSync(join(DIR, `${name}.recording.json`), 'utf8')) as Recording;

const BOARDS: UserBoards = { jobs: 'fa4e00000000000000000005', profiles: 'fa4e0000000000000000000c', system: 'fa4e0000000000000000000d' };
const JOB_CARD = 'fa4e00000000000000000012';
const SETTINGS_CARD = 'fa4e00000000000000000476';
const RUNS_LIST = 'fa4e0000000000000000047f';
const USER_A: TMember = { id: 'fa4e0000000000000000a001', username: 'usera' };
const NOW = new Date('2026-11-12T12:00:00.000Z');
const SECRET = 'tok-sample-secret-0123456789';

let nextId = 0xb000;
const newId = () => `fa4e${(nextId++).toString(16).padStart(20, '0')}`;

function setup() {
  const fake = FakeTrello.fromRecordings(load('jobs'), load('profiles'), load('system'));
  useSampleConfig(fake, BOARDS);
  fake.setNow(NOW);
  fake.setCardDesc(SETTINGS_CARD, '```yaml\nproviders: [claude]\nallowed_members: [usera]\n```');
  const raw = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  const api = scopeUserBoards(raw, BOARDS);
  const logs: string[] = [];
  const starts: RunTrigger[] = [];
  const starter = { running: false, isRunning: async () => starter.running, start: async (t: RunTrigger) => { starts.push(t); } };
  const deps: DispatchDeps = {
    api, boards: BOARDS, me: { id: '', username: '' }, seen: createRecentIds(), now: () => NOW, log: (s) => logs.push(s),
    starter,
    net: { fetchJd: async () => null, checkOpen: async () => ({ verdict: 'unknown', reason: 'test' }) },
    env: { TRELLO_TOKEN: SECRET },
  };
  const detailsCard = fake.openCardId(BOARDS.profiles, 'Personal details', 'About me');
  const feedbackCard = fake.openCardId(BOARDS.profiles, 'Feedback', 'Content editor');
  return { fake, raw, api, deps, logs, starts, starter, detailsCard, feedbackCard };
}

type S = ReturnType<typeof setup>;

async function ready(s: S): Promise<S> {
  s.deps.me = await s.api.me();
  return s;
}

function action(text: string, o: { id?: string; cardId?: string } = {}): CommentAction {
  const a = parseWebhook(commentWebhook({
    cardId: o.cardId ?? JOB_CARD, boardId: BOARDS.jobs, listName: 'Nov 9 · 01:00', author: USER_A, text,
    date: new Date(NOW.getTime() - 60_000).toISOString(), id: o.id ?? newId(),
  }));
  assert.ok(a);
  return a;
}

const unescape = (s: string) => s.replace(/\\(.)/g, '$1');
const body = (c: string) => unescape(c.split('\n').filter((l) => !l.startsWith('career-cards-reply:')).join('\n').trim());
const markerOf = (c: string): ReplyMarker => parseMarker(c)!;

async function say(s: S, text: string, o: { id?: string } = {}) {
  const before = s.fake.commentsOn(JOB_CARD).length;
  const a = action(text, o);
  await handleComment(s.deps, a);
  return { a, posted: s.fake.commentsOn(JOB_CARD).slice(before) };
}

function propose(s: S, askId: string) {
  const p = proposal({ id: 'start_run', args: {} }, new Date(NOW.getTime() - 10 * 60_000));
  s.fake.addComment(JOB_CARD, s.deps.me, `Start a run?\n\n${formatMarker({ actionId: askId, cls: 'static', proposal: p })}`,
    new Date(NOW.getTime() - 10 * 60_000));
}

function withHandler(id: string, h: Handler) {
  const old = HANDLERS[id];
  HANDLERS[id] = h;
  return () => { HANDLERS[id] = old; };
}

test('@samplebot help → one comment listing last and run with the keyword, marker class static', async () => {
  const s = await ready(setup());
  const { a, posted } = await say(s, '@samplebot help');
  assert.equal(posted.length, 1);
  const text = body(posted[0]!);
  assert.match(text, /\/bot last — /);
  assert.match(text, /\/bot run — /);
  assert.match(text, /\/bot yes \/ \/bot no — /);
  assert.deepEqual(markerOf(posted[0]!), { actionId: a.id, cls: 'static' });
});

test('@samplebot last → the newest status card\'s title and link', async () => {
  const s = await ready(setup());
  for (const [name, iso] of [['✅ Nov 10 · 01:00 · scheduled · +3 cards', '2026-11-10T00:00:00.000Z'], ['✅ Nov 11 · 01:00 · scheduled · +4 cards', '2026-11-11T00:00:00.000Z']]) {
    await s.raw.createCard({ idList: RUNS_LIST, name: name!, desc: `Scanned 9\n\ncareer-cards-run: ${iso} ok`, pos: 'top' });
  }
  const top = await s.raw.createCard({ idList: RUNS_LIST, name: 'not a status card', desc: 'notes', pos: 'top' });
  assert.ok(top);
  const { posted } = await say(s, '@samplebot last');
  assert.equal(posted.length, 1);
  const text = body(posted[0]!);
  assert.match(text, /Last run: ✅ Nov 11 · 01:00 · scheduled · \+4 cards/);
  assert.match(text, /link 1: <https:\/\/trello\.com\/c\//);
  assert.doesNotMatch(text, /link removed/);
});

test('@samplebot last with no Runs list → No runs yet.', async () => {
  const s = await ready(setup());
  s.fake.renameList(RUNS_LIST, 'Old runs');
  const { posted } = await say(s, '@samplebot last');
  assert.equal(body(posted[0]!), 'No runs yet.');
});

test('@samplebot refilter → its own dry run as a proposal; yes runs it confirmed', async () => {
  const s = await ready(setup());
  const seen: (true | undefined)[] = [];
  const restore = withHandler('refilter_column', async (ctx) => {
    seen.push(ctx.confirmed);
    return ctx.confirmed ? { text: 'Hid 1.' } : { text: 'Hide 1 · restore 0 · unchanged 2', proposal: proposal({ id: 'refilter_column', args: {} }, ctx.now) };
  });
  try {
    const first = await say(s, '@samplebot refilter');
    assert.equal(first.posted.length, 1);
    assert.match(body(first.posted[0]!), /^Hide 1 · restore 0 · unchanged 2\n\nReply `\/bot yes` within 24 h/);
    assert.equal(markerOf(first.posted[0]!).proposal?.action.id, 'refilter_column');
    const yes = await say(s, '@samplebot yes');
    assert.deepEqual(yes.posted.map(body), ['Confirmed: refilter.', 'Hid 1.']);
    assert.deepEqual(seen, [undefined, true]);
  } finally {
    restore();
  }
});

test('@samplebot run → started, starter.start(manual) called once', async () => {
  const s = await ready(setup());
  const { posted } = await say(s, '@samplebot run');
  assert.deepEqual(s.starts, ['manual']);
  assert.equal(body(posted[0]!), 'Run started. Its status card will appear on top of System › Runs.');
});

test('@samplebot run while a run is in progress → busy, no start', async () => {
  const s = await ready(setup());
  s.starter.running = true;
  const { posted } = await say(s, '@samplebot run');
  assert.deepEqual(s.starts, []);
  assert.equal(body(posted[0]!), 'A run is already in progress. Its status card will appear when it ends.');
});

test('a catalogued verb with no handler → `<verb>` isn\'t available yet.', async () => {
  const s = await ready(setup());
  const saved = HANDLERS.company_research;
  delete HANDLERS.company_research;
  try {
    const { posted } = await say(s, '@samplebot company');
    assert.equal(body(posted[0]!), "`company` isn't available yet.");
    assert.equal(markerOf(posted[0]!).cls, 'research');
  } finally {
    HANDLERS.company_research = saved;
  }
});

test('free text goes to the router: one model call, its reply posted with class model', async () => {
  const s = await ready(setup());
  const m = fakeModel(() => JSON.stringify({ reply: 'It looks like a good match.', action: null }));
  s.deps.env = { ...s.deps.env, PATH: '/usr/bin', HOME: '/home/app', CLAUDE_CODE_OAUTH_TOKEN: 'tok-claude-0000', LLM_RPM: '0' };
  s.deps.call = m.call;
  let called = 0;
  const restore = withHandler('show_last_run', async () => { called++; return { text: 'x' }; });
  try {
    const { a, posted } = await say(s, '@samplebot what about this?');
    assert.deepEqual(m.calls.map((c) => c.stage), ['router']);
    assert.equal(body(posted[0]!), 'It looks like a good match.');
    assert.deepEqual(markerOf(posted[0]!), { actionId: a.id, cls: 'model' });
  } finally {
    restore();
  }
  assert.equal(called, 0);
});

const NOT_PRIVATE = "I can't work while the boards aren't private. The next run's status card names the problem.";

test('a public board → privacy refusal naming no board, no handler called', async () => {
  const s = await ready(setup());
  s.fake.setBoardPermissionLevel(BOARDS.jobs, 'public');
  const { posted } = await say(s, '@samplebot run');
  assert.deepEqual(s.starts, []);
  assert.equal(posted.length, 1);
  assert.equal(body(posted[0]!), NOT_PRIVATE);
  assert.equal(markerOf(posted[0]!).cls, 'refusal');
});

test('a public board and a broken config → the privacy refusal, not the config one', async () => {
  const s = await ready(setup());
  s.fake.setBoardPermissionLevel(BOARDS.jobs, 'public');
  await s.raw.setCardClosed(s.detailsCard, true);
  const { posted } = await say(s, '@samplebot run');
  assert.equal(posted.length, 1);
  assert.equal(body(posted[0]!), NOT_PRIVATE);
});

test('2,001 characters → length refusal', async () => {
  const s = await ready(setup());
  const text = `@samplebot run ${'x'.repeat(2001 - '@samplebot run '.length)}`;
  assert.equal(text.length, 2001);
  const { posted } = await say(s, text);
  assert.equal(body(posted[0]!), 'That comment is over 2,000 characters. Please shorten it.');
  assert.equal(markerOf(posted[0]!).cls, 'refusal');
});

test('101st static command in 24 h → cap refusal; the refusal does not count', async () => {
  const s = await ready(setup());
  for (let i = 0; i < 100; i++) {
    s.fake.addComment(JOB_CARD, s.deps.me, `ok\n\n${formatMarker({ actionId: newId(), cls: 'static' })}`, new Date(NOW.getTime() - 3_600_000));
  }
  for (const n of [101, 102]) {
    const { posted } = await say(s, '@samplebot help');
    assert.equal(posted.length, 1, `command ${n}`);
    assert.match(body(posted[0]!), /^Daily limit reached: 100 commands a day/);
    assert.equal(markerOf(posted[0]!).cls, 'refusal');
  }
  assert.equal((await loadUsage(s.api, BOARDS, { botId: s.deps.me.id, now: NOW })).static, 100);
});

test('a yes over the cap says the proposal is closed and runs nothing', async () => {
  const s = await ready(setup());
  for (let i = 0; i < 100; i++) {
    s.fake.addComment(JOB_CARD, s.deps.me, `ok\n\n${formatMarker({ actionId: newId(), cls: 'static' })}`, new Date(NOW.getTime() - 3_600_000));
  }
  propose(s, newId());
  const { posted } = await say(s, '@samplebot yes');
  assert.deepEqual(s.starts, []);
  assert.deepEqual(posted.map(body), [
    'Daily limit reached: 100 commands a day (raise `static_per_day` under caps on the Settings card). That proposal is closed now; ask for it again tomorrow.',
  ]);
  assert.equal(markerOf(posted[0]!).cls, 'refusal');
});

test('a Personal details card missing → the fix list, uncounted, nothing else', async () => {
  const s = await ready(setup());
  await s.raw.setCardClosed(s.detailsCard, true);
  const { posted } = await say(s, '@samplebot run');
  assert.deepEqual(s.starts, []);
  assert.equal(posted.length, 1);
  assert.equal(body(posted[0]!), 'These cards need a fix before a run can start:\n- Profiles › About me: missing the "Personal details" card in column "About me"');
  assert.equal(markerOf(posted[0]!).cls, 'refusal');
});

test('an incomplete board: every verb gets the fix list, with no card links', async () => {
  const s = await ready(setup());
  const about = (await s.raw.card(s.detailsCard)).idList;
  await s.raw.createCard({ idList: about, name: 'Personal details', desc: 'x', pos: 'bottom' });
  for (const verb of ['help', 'check', 'what is this?']) {
    const { posted } = await say(s, `@samplebot ${verb}`);
    assert.equal(posted.length, 1, verb);
    const text = body(posted[0]!);
    assert.match(text, /^These cards need a fix before a run can start:\n- Profiles › About me › Personal details: 2 cards titled "Personal details" in column "About me", keep one$/, verb);
    assert.ok(!/https?:|link/.test(text), text);
    assert.equal(markerOf(posted[0]!).cls, 'refusal');
  }
});

test('yes with a pending start_run proposal starts one run and marks it resolved', async () => {
  const s = await ready(setup());
  const ask = newId();
  propose(s, ask);
  const { a, posted } = await say(s, '@samplebot yes');
  assert.deepEqual(s.starts, ['manual']);
  assert.equal(posted.length, 2);
  assert.deepEqual(markerOf(posted[0]!), { actionId: a.id, cls: 'static', resolves: ask });
  assert.equal(body(posted[0]!), 'Confirmed: run.');
  assert.deepEqual(markerOf(posted[1]!), { actionId: a.id, cls: 'refusal' });
  assert.equal(body(posted[1]!), 'Run started. Its status card will appear on top of System › Runs.');
});

test('/bot yes confirms like @samplebot yes; a custom keyword from Settings replaces /bot', async () => {
  const s = await ready(setup());
  const ask = newId();
  propose(s, ask);
  const { posted } = await say(s, '/bot yes');
  assert.deepEqual(s.starts, ['manual']);
  assert.equal(body(posted[0]!), 'Confirmed: run.');

  const c = await ready(setup());
  c.fake.setCardDesc(SETTINGS_CARD, '```yaml\nproviders: [claude]\nallowed_members: [usera]\nbot_keyword: /jobs\n```');
  propose(c, newId());
  assert.deepEqual((await say(c, '/bot no')).posted, [], '/bot is not the keyword any more');
  assert.equal(c.logs.filter((l) => l.endsWith(': no mention')).length, 1);
  await say(c, '/JOBS yes');
  assert.deepEqual(c.starts, ['manual']);
  const help = await say(c, '/jobs help');
  assert.match(body(help.posted[0]!), /\/jobs yes \/ \/jobs no — /);
});

test('feedback static verb: direct @samplebot feedback posts at once with class static', async () => {
  const s = await ready(setup());
  const { a, posted } = await say(s, '@samplebot feedback great team');
  assert.equal(posted.length, 1);
  assert.equal(markerOf(posted[0]!).cls, 'static');
  assert.match(body(posted[0]!), /Recorded on/);
  assert.equal(s.fake.commentsOn(s.feedbackCard).length, 1);
});

test('yes on a record_feedback proposal posts it once', async () => {
  const s = await ready(setup());
  const ask = newId();
  const feedbackText = 'great culture, fast replies';
  const p = proposal({ id: 'record_feedback', args: { text: feedbackText } }, new Date(NOW.getTime() - 10 * 60_000));
  s.fake.addComment(JOB_CARD, s.deps.me, `Leave feedback?\n\n${formatMarker({ actionId: ask, cls: 'static', proposal: p })}`,
    new Date(NOW.getTime() - 10 * 60_000));
  const { a, posted } = await say(s, '@samplebot yes');
  assert.equal(posted.length, 2);
  assert.deepEqual(markerOf(posted[0]!), { actionId: a.id, cls: 'static', resolves: ask });
  assert.equal(body(posted[0]!), 'Confirmed: feedback.');
  assert.deepEqual(markerOf(posted[1]!), { actionId: a.id, cls: 'refusal' });
  assert.match(body(posted[1]!), /Recorded on/);
  assert.equal(s.fake.commentsOn(s.feedbackCard).length, 1);
});

test('two yes comments queued back to back start one run', async () => {
  const s = await ready(setup());
  propose(s, newId());
  await say(s, '@samplebot yes');
  const { posted } = await say(s, '@samplebot yes');
  assert.deepEqual(s.starts, ['manual']);
  assert.equal(body(posted[0]!), 'Nothing to confirm on this card.');
});

test('two concurrent yes comments start one run', async () => {
  const s = await ready(setup());
  propose(s, newId());
  await Promise.all([handleComment(s.deps, action('@samplebot yes')), handleComment(s.deps, action('@samplebot yes'))]);
  assert.deepEqual(s.starts, ['manual']);
  assert.equal(s.fake.commentsOn(JOB_CARD).filter((c) => body(c) === 'Nothing to confirm on this card.').length, 1);
});

test('when the resolution reply cannot be posted, the run does not start', async () => {
  const s = await ready(setup());
  propose(s, newId());
  s.fake.failNext('POST', /\/actions\/comments$/, 400);
  await say(s, '@samplebot yes');
  assert.deepEqual(s.starts, []);
  assert.match(s.logs.at(-1)!, /^comment fa4e[0-9a-f]{20} failed: /);
});

test('no → Cancelled., then yes → nothing to confirm', async () => {
  const s = await ready(setup());
  const ask = newId();
  propose(s, ask);
  const no = await say(s, '@samplebot no');
  assert.equal(body(no.posted[0]!), 'Cancelled.');
  assert.equal(markerOf(no.posted[0]!).resolves, ask);
  const yes = await say(s, '@samplebot yes');
  assert.equal(body(yes.posted[0]!), 'Nothing to confirm on this card.');
  assert.deepEqual(s.starts, []);
});

test('an expired proposal → asks again', async () => {
  const s = await ready(setup());
  const p = proposal({ id: 'start_run', args: {} }, new Date(NOW.getTime() - 25 * 3_600_000));
  s.fake.addComment(JOB_CARD, s.deps.me, `Start?\n\n${formatMarker({ actionId: newId(), cls: 'static', proposal: p })}`,
    new Date(NOW.getTime() - 25 * 3_600_000));
  const { posted } = await say(s, '@samplebot yes');
  assert.equal(body(posted[0]!), 'That proposal expired (24 h). Ask again.');
});

test('a handler that throws with a secret in its message → the constant failure reply; the log has *** not the secret', async () => {
  const s = await ready(setup());
  const restore = withHandler('show_last_run', async () => { throw new Error(`token ${SECRET} rejected`); });
  try {
    const { posted } = await say(s, '@samplebot last');
    assert.equal(body(posted[0]!), 'Sorry, last failed. The service log has details.');
  } finally {
    restore();
  }
  assert.ok(s.logs.some((l) => l.includes('handler show_last_run failed') && l.includes('***')));
  assert.ok(!s.logs.some((l) => l.includes(SECRET)));
});

test('a reply that echoes a link not on the card has it removed', async () => {
  const s = await ready(setup());
  const restore = withHandler('show_last_run', async () =>
    ({ text: 'See https://evil.example/steal and https://trello.com/c/sampleok', links: ['https://trello.com/c/sampleok'] }));
  try {
    const { posted } = await say(s, '@samplebot last');
    const text = body(posted[0]!);
    assert.doesNotMatch(text, /evil\.example/);
    assert.match(text, /link removed/);
    assert.match(text, /<https:\/\/trello\.com\/c\/sampleok>/);
  } finally {
    restore();
  }
});

test('a Trello failure inside the gate is logged, not thrown', async () => {
  const s = await ready(setup());
  s.fake.failNext('GET', /\/cards\/[^/]+\/actions$/, 500, 10);
  await assert.doesNotReject(handleComment(s.deps, action('@samplebot help')));
  assert.match(s.logs.at(-1)!, /^comment fa4e[0-9a-f]{20} failed: /);
  assert.deepEqual(s.fake.commentsOn(JOB_CARD), []);
});

test('the gate drops silently: a comment without a mention gets no reply', async () => {
  const s = await ready(setup());
  const { posted } = await say(s, 'just a note');
  assert.deepEqual(posted, []);
});

const FAST = { commentTimeoutMs: 50, commentGraceMs: 50 };
const TOO_LONG = 'Sorry, that took too long.';
const aborted = (signal: AbortSignal) => new Promise<void>((r) => signal.addEventListener('abort', () => r(), { once: true }));

function gate<T = void>() {
  let open!: (v: T) => void;
  const p = new Promise<T>((r) => { open = r; });
  return { p, open };
}

async function until(cond: () => boolean, what: string) {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(cond(), what);
}

test('a hung handler times out, is logged, and the next comment on the card runs after timeout + grace', async () => {
  const s = await ready(setup());
  Object.assign(s.deps, FAST);
  const restore = withHandler('show_last_run', () => new Promise(() => {}));
  try {
    const hung = action('@samplebot last');
    const next = action('@samplebot help');
    const t0 = Date.now();
    const first = handleComment(s.deps, hung);
    await handleComment(s.deps, next);
    assert.ok(Date.now() - t0 >= 95, 'the next comment waited for the grace');
    await first;
    assert.ok(s.logs.includes(`comment ${hung.id} timed out`));
    assert.ok(s.logs.includes(`comment ${hung.id} still running after the grace; its writes are refused`));
    const posted = s.fake.commentsOn(JOB_CARD);
    assert.equal(posted.length, 1);
    assert.equal(markerOf(posted[0]!).actionId, next.id);
  } finally {
    restore();
  }
});

test('ctx.signal is aborted at the timeout, with the plain AbortError reason', async () => {
  const s = await ready(setup());
  Object.assign(s.deps, FAST);
  let reason: unknown;
  const restore = withHandler('show_last_run', async (ctx) => {
    assert.equal(ctx.signal.aborted, false);
    await aborted(ctx.signal);
    reason = ctx.signal.reason;
    throw reason;
  });
  try {
    const { posted } = await say(s, '@samplebot last');
    assert.equal((reason as Error).name, 'AbortError');
    assert.deepEqual(posted.map(body), [TOO_LONG]);
  } finally {
    restore();
  }
});

test('a handler gets env, call and the gate\'s comments unchanged', async () => {
  const s = await ready(setup());
  const call = { retries: 0 };
  s.deps.call = call;
  s.fake.addComment(JOB_CARD, USER_A, 'older', new Date(NOW.getTime() - 180_000));
  s.fake.addComment(JOB_CARD, USER_A, 'newer', new Date(NOW.getTime() - 120_000));
  let seen: Pick<CommandCtx, 'env' | 'call' | 'comments'> | undefined;
  const restore = withHandler('show_last_run', async (ctx) => { seen = ctx; return { text: 'ok' }; });
  try {
    await say(s, '@samplebot last');
  } finally {
    restore();
  }
  assert.equal(seen!.env, s.deps.env);
  assert.equal(seen!.call, call);
  // Newest first, as the gate read them: everything on the card now except the reply.
  assert.deepEqual(seen!.comments, (await s.api.cardComments(JOB_CARD, { limit: 50 })).slice(1));
  assert.deepEqual(seen!.comments.map((c) => c.text), ['newer', 'older']);
});

test('a timed-out handler cannot write after the timeout; its reply within the grace is posted', async () => {
  const s = await ready(setup());
  Object.assign(s.deps, FAST);
  const refused: string[] = [];
  const restore = withHandler('show_last_run', async (ctx) => {
    await aborted(ctx.signal);
    const tries: [string, () => Promise<unknown>][] = [
      ['comment', () => ctx.api.comment(JOB_CARD, 'late')],
      ['createList', () => ctx.api.createList(BOARDS.system, 'late', 'bottom')],
      ['restoreCard', () => ctx.api.restoreCard(JOB_CARD)],
      ['isRunning', () => ctx.starter.isRunning()],
    ];
    for (const [name, f] of tries) await f().catch((e: Error) => { if (e.name === 'AbortError') refused.push(name); });
    return { text: 'late answer' };
  });
  try {
    const { posted } = await say(s, '@samplebot last');
    assert.deepEqual(refused, ['comment', 'createList', 'restoreCard', 'isRunning']);
    assert.deepEqual(s.starts, []);
    assert.deepEqual(posted.map(body), ['late answer']);
  } finally {
    restore();
  }
});

test('a stale handler that overruns the grace cannot post, nor write', async () => {
  const s = await ready(setup());
  Object.assign(s.deps, FAST);
  const hold = gate();
  let late: string | undefined;
  const restore = withHandler('show_last_run', async (ctx) => {
    await hold.p;
    late = await ctx.api.comment(JOB_CARD, 'late').then(() => 'posted', (e: Error) => e.name);
    return { text: 'late answer' };
  });
  try {
    const a = action('@samplebot last');
    await handleComment(s.deps, a);
    hold.open();
    await until(() => s.logs.some((l) => l.startsWith(`comment ${a.id} failed: AbortError`)), 'the late reply was refused');
    assert.equal(late, 'AbortError');
    assert.deepEqual(s.fake.commentsOn(JOB_CARD), []);
  } finally {
    restore();
  }
});

test('the next comment on the card waits for the timed-out one until the grace ends', async () => {
  const s = await ready(setup());
  Object.assign(s.deps, { commentTimeoutMs: 50, commentGraceMs: 5_000 });
  const events: string[] = [];
  const r1 = withHandler('show_last_run', async (ctx) => {
    await aborted(ctx.signal);
    await new Promise((r) => setTimeout(r, 30));
    events.push('first settled');
    return { text: 'first' };
  });
  const r2 = withHandler('start_run', async () => { events.push('second started'); return { text: 'second' }; });
  try {
    const t0 = Date.now();
    const first = handleComment(s.deps, action('@samplebot last'));
    await handleComment(s.deps, action('@samplebot run'));
    await first;
    assert.deepEqual(events, ['first settled', 'second started']);
    assert.ok(Date.now() - t0 < 2_000, 'the chain moved on when the work settled, not at the end of the grace');
    assert.deepEqual(s.fake.commentsOn(JOB_CARD).map(body), ['first', 'second']);
  } finally {
    r2();
    r1();
  }
});

test('two queued yes comments around a timeout run the action once: hung in the action', async () => {
  const s = await ready(setup());
  Object.assign(s.deps, FAST);
  propose(s, newId());
  const hold = gate();
  s.starter.start = async (t) => { s.starts.push(t); await hold.p; };
  const first = action('@samplebot yes');
  const p1 = handleComment(s.deps, first);
  await handleComment(s.deps, action('@samplebot yes'));
  await p1;
  hold.open();
  await until(() => s.logs.some((l) => l.startsWith(`comment ${first.id} failed: AbortError`)), 'the late reply was refused');
  assert.deepEqual(s.starts, ['manual']);
  assert.deepEqual(s.fake.commentsOn(JOB_CARD).slice(1).map(body), ['Confirmed: run.', 'Nothing to confirm on this card.']);
});

test('two queued yes comments around a timeout run the action once: hung before the confirmation', async () => {
  const s = await ready(setup());
  Object.assign(s.deps, FAST);
  propose(s, newId());
  const hold = gate();
  let held = false;
  s.deps.api = {
    ...s.api,
    boardComments: async (...x) => {
      if (!held) { held = true; await hold.p; }
      return s.api.boardComments(...x);
    },
  };
  const first = action('@samplebot yes');
  const p1 = handleComment(s.deps, first);
  await handleComment(s.deps, action('@samplebot yes'));
  await p1;
  hold.open();
  await until(() => s.logs.some((l) => l.startsWith(`comment ${first.id} failed: AbortError`)), 'the stale yes was refused');
  assert.deepEqual(s.starts, ['manual']);
  assert.deepEqual(s.fake.commentsOn(JOB_CARD).slice(1).map(body),
    ['Confirmed: run.', 'Run started. Its status card will appear on top of System › Runs.']);
});

test('a run check refused at the timeout does not jam the serial starter', async () => {
  const s = await ready(setup());
  Object.assign(s.deps, FAST);
  s.deps.starter = serialStarter(s.starter);
  const hold = gate();
  const r = withHandler('start_run', async (ctx) => {
    await hold.p;
    return { text: await startRun(ctx.starter, 'manual', ctx.log) };
  });
  const stale = action('@samplebot run');
  try {
    await handleComment(s.deps, stale);
  } finally {
    r();
  }
  hold.open();
  await until(() => s.logs.some((l) => l.startsWith('run state unknown: ')), 'the stale check was refused');
  const { posted } = await say(s, '@samplebot run');
  assert.deepEqual(s.starts, ['manual']);
  assert.deepEqual(posted.map(body), ['Run started. Its status card will appear on top of System › Runs.']);
});

test('an uncounted result is posted as refusal and does not count', async () => {
  const s = await ready(setup());
  const restore = withHandler('explain_fit', async () => ({ text: '`fit` works on job cards only.', uncounted: true }));
  try {
    const { posted } = await say(s, '@samplebot fit');
    assert.equal(markerOf(posted[0]!).cls, 'refusal');
  } finally {
    restore();
  }
  assert.equal((await loadUsage(s.api, BOARDS, { botId: s.deps.me.id, now: NOW })).model, 0);
});

test('a reply that fails masking posts the constant line, counted', async () => {
  const s = await ready(setup());
  s.fake.setCardDesc(s.detailsCard, `${(await s.raw.card(s.detailsCard)).desc}\n[USER]`);
  const restore = withHandler('explain_fit', async () => ({ text: 'about [US\u200BER]' }));
  try {
    const { posted } = await say(s, '@samplebot fit');
    assert.deepEqual(posted.map(body), ["I couldn't post my answer: masking failed on it. Check the Personal details card."]);
    assert.equal(markerOf(posted[0]!).cls, 'model');
  } finally {
    restore();
  }
  assert.equal((await loadUsage(s.api, BOARDS, { botId: s.deps.me.id, now: NOW })).model, 1);
});

test('@samplebot check on a job card posts one model-class reply', async () => {
  const s = await ready(setup());
  const m = fakeModel(() => JSON.stringify({
    tier: 'proceed_with_caution',
    signals: [{ signal: 'freshness', finding: 'Posted ten days ago.', weight: 'positive' }],
    notes: 'A common role.',
  }));
  s.deps.env = { ...s.deps.env, PATH: '/usr/bin', HOME: '/home/app', CLAUDE_CODE_OAUTH_TOKEN: 'tok-claude-0000', LLM_RPM: '0' };
  s.deps.call = m.call;
  const { a, posted } = await say(s, '@samplebot check');
  assert.equal(m.calls.length, 1);
  assert.equal(m.calls[0]!.stage, 'reader/legit');
  assert.equal(posted.length, 1);
  const replyBody = body(posted[0]!);
  const lines = replyBody.split('\n');
  // check prepends the liveness line (checkOpen returns verdict:'unknown' in setup)
  assert.match(lines[0]!, /^Couldn't verify if still open:.*Check it yourself:/);
  assert.equal(lines[2], 'Mixed signals: proceed with caution');
  assert.equal(lines[3], '- ✅ Freshness: Posted ten days ago.');
  // 'A common role.' precedes the Links footer added for the self-check link.
  const mainText = replyBody.split('\n\nLinks:\n')[0]!;
  assert.equal(mainText.split('\n').at(-1), 'A common role.');
  assert.deepEqual(markerOf(posted[0]!), { actionId: a.id, cls: 'model' });
  assert.equal((await loadUsage(s.api, BOARDS, { botId: s.deps.me.id, now: NOW })).model, 1);
});

test('@samplebot fit on a job card posts one model-class reply with the card score', async () => {
  const s = await ready(setup());
  const m = fakeModel(() => JSON.stringify({ summary: 'A close match.', strengths: ['Editing.'], gaps: [], dealbreakers: [] }));
  s.deps.env = { ...s.deps.env, PATH: '/usr/bin', HOME: '/home/app', CLAUDE_CODE_OAUTH_TOKEN: 'tok-claude-0000', LLM_RPM: '0' };
  s.deps.call = m.call;
  const { a, posted } = await say(s, '@samplebot fit');
  assert.equal(m.calls.length, 1);
  assert.equal(m.calls[0]!.stage, 'advisor/fit');
  assert.equal(posted.length, 1);
  assert.deepEqual(body(posted[0]!).split('\n').slice(0, 4), ['Scored 9/10. A close match.', '', 'Strong points:', '- Editing.']);
  assert.deepEqual(markerOf(posted[0]!), { actionId: a.id, cls: 'model' });
  assert.equal((await loadUsage(s.api, BOARDS, { botId: s.deps.me.id, now: NOW })).model, 1);
});
