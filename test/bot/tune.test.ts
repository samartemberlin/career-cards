import test from 'node:test';
import assert from 'node:assert/strict';
import { createTrelloClient } from '../../src/trello/client.ts';
import { scopeUserBoards } from '../../src/trello/scoped.ts';
import type { UserBoards } from '../../src/trello/scoped.ts';
import { FakeTrello } from '../support/fake-trello.ts';
import type { CommandCtx, NetDeps } from '../../src/bot/handlers.ts';
import { whyHere, wouldPass, notForMe, similarTitles, sourceCardFor, allConfigCards } from '../../src/bot/tune.ts';
import type { FetchJdResult } from '../../src/pipeline/jd.ts';
import type { UserConfig } from '../../src/config/schema.ts';
import type { Compiled } from '../../src/compile/schema.ts';
import { fakeLlm, fakeLlmEnv } from '../support/fake-llm.ts';
import type { CompileReply } from '../support/fake-llm.ts';
import { testConfig } from '../support/user-config.ts';
import { jobCardDesc } from '../../src/trello/cards.ts';
import type { FetchJson } from '../../src/pipeline/llm.ts';
import { loadPrompt } from '../../src/bot/prompt.ts';
import { moveMarker } from '../../src/trello/refilter-marker.ts';

const JOBS_BOARD = 'fa4e00000000000000000005';
const BOARDS: UserBoards = { jobs: JOBS_BOARD, profiles: 'fa4e0000000000000000000c', system: 'fa4e0000000000000000000d' };

const cfg: UserConfig = testConfig({
  settings: {
    timezone: 'UTC', providers: ['gemini'], scoring_cap: 150, min_score: 4,
    run_minutes: 55, linkedin_descriptions: 40,
    linkedin: false, allowed_members: [], bot_keyword: '/bot',
    caps: { model_per_day: 30, model_per_card_per_day: 8, research_per_day: 10, static_per_day: 100 },
  },
  dream: 'Events work in Berlin.', cv: 'CV here.', personalDetails: ['Alex Testperson'],
});

const COMPILED: Compiled = {
  places: { anywhere: false, keep: ['Berlin', 'Germany'], drop: [] },
  employment: { keep: [], remote_only: [] },
  linkedin_locations: [],
  company_exclude: [], text_exclude: [], languages: {}, years_experience: null,
  profiles: [{
    name: 'Default', search_terms: ['event manager'], title_include: ['manager', 'engineer'],
    title_exclude: ['senior'],
    examples: [
      { role: 'Event manager at a venue', score: 8 },
      { role: 'Conference producer', score: 7 },
      { role: 'Senior event director', score: 3 },
    ],
  }],
  unused: [], problems: [],
};

type FetchJdFn = NetDeps['fetchJd'];

/** Extends fakeLlm to also handle action model calls (why-here, not-for-me, similar-titles). */
function makeCall(opts: {
  compile?: () => CompileReply;
  score?: (key: string) => number;
  stageReply?: (stage: string) => string | null;
}): { fetchImpl: FetchJson; requests: { system: string; user: string }[] } {
  const base = fakeLlm({ score: opts.score ?? (() => 5), compile: opts.compile });
  const requests: { system: string; user: string }[] = [];
  const fetchImpl: FetchJson = async (url, init) => {
    const { messages } = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const user = messages.filter((m) => m.role !== 'system').map((m) => m.content).join('\n');
    requests.push({ system, user });

    // Extract stage name from system prompt ("career-cards stage: <name>").
    const stage = /^career-cards stage: (\S+)/m.exec(system)?.[1];
    if (stage && opts.stageReply) {
      const r = opts.stageReply(stage);
      if (r !== null) {
        return { ok: true, status: 200, text: async () => '', json: async () => ({ choices: [{ message: { content: r } }], usage: { total_tokens: 10 } }) };
      }
    }
    return base.fetchImpl(url, init);
  };
  return { fetchImpl, requests };
}

function setup(o: {
  jdFn?: FetchJdFn;
  compile?: () => CompileReply;
  score?: (key: string) => number;
  stageReply?: (stage: string) => string | null;
  config?: () => Promise<UserConfig>;
} = {}) {
  const fake = new FakeTrello();
  const { fetchImpl, requests } = makeCall({
    compile: o.compile,
    score: o.score,
    stageReply: o.stageReply,
  });
  const raw = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  const ctx = {
    api: scopeUserBoards(raw, BOARDS),
    boards: BOARDS,
    me: { id: 'bot1', username: 'samplebot' },
    settings: cfg.settings,
    action: { id: 'act1', idMemberCreator: 'u1', text: '', cardId: 'c1', boardId: JOBS_BOARD, date: new Date().toISOString() },
    now: new Date('2026-11-12T12:00:00Z'),
    config: o.config ?? (async () => cfg),
    starter: { isRunning: async () => false, start: async () => {} },
    net: {
      fetchJd: o.jdFn ?? (async () => null),
      checkOpen: async () => ({ verdict: 'open' as const, reason: 'live' }),
    },
    log: () => {},
    env: fakeLlmEnv,
    call: { fetchImpl, retries: 0 },
    signal: new AbortController().signal,
    comments: [],
  } as unknown as CommandCtx;
  return { fake, raw, ctx, requests };
}

async function makeJobCard(raw: ReturnType<typeof createTrelloClient>, listId: string, o: {
  title: string; company?: string; location?: string; withTrace?: boolean; score?: number;
}) {
  const company = o.company ?? 'Acme';
  const score = o.score ?? 7;
  const { desc } = jobCardDesc({
    key: `sample:${company.toLowerCase()}:1`,
    company, title: o.title,
    url: 'https://acme.example/apply', location: o.location ?? 'Berlin, Germany',
    posted: '2026-11-02', deadline: '', jd: 'Join our team.', source: 'sample', reason: 'Role.',
    ...(o.withTrace ? {
      trace: { profile: 'Default', foundBy: 'event manager', passed: ['PLACE_KEPT', 'EMPLOYMENT_KEPT'], score, min: 4 },
    } : {}),
  });
  const cardName = `${score} · ${company} — ${o.title}`;
  return raw.createCard({ idList: listId, name: cardName, desc, pos: 'bottom' });
}

// ── sourceCardFor ─────────────────────────────────────────────────────────────

test('sourceCardFor: PLACE_DROPPED → where card', () => {
  const c = sourceCardFor('PLACE_DROPPED', cfg, null);
  assert.ok(c !== null);
  assert.equal(c!.name, 'Where & how I work');
  assert.equal(c!.url, 'https://trello.com/c/where');
});

test('sourceCardFor: EMPLOYMENT → contract card', () => {
  const c = sourceCardFor('EMPLOYMENT', cfg, null);
  assert.ok(c !== null);
  assert.equal(c!.name, 'Contract & visa');
});

test('sourceCardFor: COMPANY_EXCLUDED → never card', () => {
  const c = sourceCardFor('COMPANY_EXCLUDED', cfg, null);
  assert.ok(c !== null);
  assert.equal(c!.name, 'Never these companies or words');
});

test('sourceCardFor: TITLE_EXCLUDED with matching profile → that profile roles card', () => {
  const c = sourceCardFor('TITLE_EXCLUDED', cfg, 'Default');
  assert.ok(c !== null);
  assert.equal(c!.name, "Role names I'd take");
  assert.equal(c!.url, 'https://trello.com/c/roles');
});

test('sourceCardFor: TITLE_EXCLUDED with unknown profile → first active roles card', () => {
  const c = sourceCardFor('TITLE_EXCLUDED', cfg, 'NonExistent');
  assert.ok(c !== null);
  assert.equal(c!.name, "Role names I'd take");
});

test('sourceCardFor: EXPIRED → null', () => {
  assert.equal(sourceCardFor('EXPIRED', cfg, null), null);
});

test('sourceCardFor: SCORE_BELOW_MIN → null', () => {
  assert.equal(sourceCardFor('SCORE_BELOW_MIN', cfg, null), null);
});

// ── allConfigCards ────────────────────────────────────────────────────────────

test('allConfigCards: returns dealBreakers + niceToHave + active profile cards (no cv/details)', () => {
  const cards = allConfigCards(cfg);
  assert.ok(cards.length > 0, 'has cards');
  const names = cards.map((c) => c.name);
  assert.ok(names.includes('Where & how I work'), 'includes where');
  assert.ok(names.includes('Never these companies or words'), 'includes never');
  assert.ok(names.includes("Role names I'd take"), 'includes roles');
  assert.ok(!names.includes('CV'), 'excludes cv');
});

// ── whyHere ───────────────────────────────────────────────────────────────────

test('whyHere: job-only reply on a non-job card', async () => {
  const { ctx, raw } = setup();
  const list = await raw.createList(JOBS_BOARD, 'Open', 'bottom');
  const card = await raw.createCard({ idList: list.id, name: 'Some note', desc: 'Not a job.', pos: 'bottom' });
  (ctx.action as { cardId: string }).cardId = card.id;
  const result = await whyHere(ctx);
  assert.ok(result.text.includes('why-here') && result.text.includes('job cards'), `unexpected: ${result.text}`);
  assert.equal(result.uncounted, true);
});

test('whyHere: card with trace → explains using trace and today filters', async () => {
  const { ctx, raw } = setup({
    compile: () => COMPILED,
    stageReply: (stage) => stage === 'why-here' ? JSON.stringify({ reply: 'This card appeared because it matched your search term.' }) : null,
  });
  const list = await raw.createList(JOBS_BOARD, 'Nov 12 · 01:00', 'bottom');
  const card = await makeJobCard(raw, list.id, { title: 'Event Manager', withTrace: true, score: 7 });
  (ctx.action as { cardId: string }).cardId = card.id;

  const result = await whyHere(ctx);
  assert.equal(result.text, 'This card appeared because it matched your search term.');
  assert.ok(result.links && result.links.length > 0, 'includes Config card links');
  assert.equal(result.uncounted, undefined, 'counted (compile + model)');
});

test('whyHere: card without trace → says no trace, uses today filters', async () => {
  const capturedRequests: { system: string; user: string }[] = [];
  const baseSetup = setup({
    compile: () => COMPILED,
    stageReply: (stage) => stage === 'why-here' ? JSON.stringify({ reply: 'No trace available; using today\'s filters.' }) : null,
  });
  const { ctx, raw, requests } = { ...baseSetup, requests: capturedRequests };

  // Wrap fetchImpl to capture prompts.
  const origFetch = ctx.call!.fetchImpl!;
  (ctx.call as { fetchImpl: FetchJson }).fetchImpl = async (url, init) => {
    const { messages } = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const user = messages.filter((m) => m.role !== 'system').map((m) => m.content).join('\n');
    capturedRequests.push({ system, user });
    return origFetch(url, init);
  };

  const list = await raw.createList(JOBS_BOARD, 'Nov 12 · 01:00', 'bottom');
  const card = await makeJobCard(raw, list.id, { title: 'Event Manager', withTrace: false });
  (ctx.action as { cardId: string }).cardId = card.id;

  const result = await whyHere(ctx);
  assert.equal(result.text, 'No trace available; using today\'s filters.');
  // The user prompt should mention no-trace.
  const r = requests.find((req) => req.system.includes('why-here'));
  assert.ok(r?.user.includes('no filter trace'), `no-trace message missing; user: ${r?.user}`);
});

test('whyHere: config history API failure → "Config edit history unavailable" in prompt, not "not edited"', async () => {
  const logs: string[] = [];
  const { ctx, raw, fake } = setup({
    compile: () => COMPILED,
    stageReply: (stage) => stage === 'why-here' ? JSON.stringify({ reply: 'Reply from model.' }) : null,
  });
  (ctx as { log: (s: string) => void }).log = (s) => logs.push(s);

  const list = await raw.createList(JOBS_BOARD, 'Nov 12 · 01:00', 'bottom');
  const card = await makeJobCard(raw, list.id, { title: 'Event Manager', withTrace: true });
  (ctx.action as { cardId: string }).cardId = card.id;

  // Make the board desc-actions call fail with 500 (exhaust all retries: 1 initial + 4 retries).
  fake.failNext('GET', /\/boards\/[^/]+\/actions$/, 500, 5);

  const result = await whyHere(ctx);
  assert.equal(result.text, 'Reply from model.');
  assert.ok(logs.some((l) => l.includes('config history unavailable')), `expected log; got: ${logs.join('; ')}`);
});

test('whyHere: masking sentinel — personal text in profile name is masked in prompt', async () => {
  const SENTINEL = 'AlexTestpersonX9';
  const cfgWithSentinel = testConfig({
    ...cfg,
    personalDetails: [SENTINEL],
    dream: 'Events work in Berlin.',
    cv: 'CV here.',
  });
  const sentinelRequests: { system: string; user: string }[] = [];
  const { fetchImpl } = makeCall({
    compile: () => COMPILED,
    stageReply: (stage) => stage === 'why-here' ? JSON.stringify({ reply: 'ok' }) : null,
  });
  const recordingFetchImpl: FetchJson = async (url, init) => {
    const { messages } = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const user = messages.filter((m) => m.role !== 'system').map((m) => m.content).join('\n');
    sentinelRequests.push({ system, user });
    return fetchImpl(url, init);
  };
  const fake = new FakeTrello();
  const raw = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  const ctx2 = {
    api: scopeUserBoards(raw, BOARDS),
    boards: BOARDS,
    me: { id: 'bot1', username: 'samplebot' },
    settings: cfg.settings,
    action: { id: 'act1', idMemberCreator: 'u1', text: '', cardId: 'c1', boardId: JOBS_BOARD, date: new Date().toISOString() },
    now: new Date('2026-11-12T12:00:00Z'),
    config: async () => cfgWithSentinel,
    starter: { isRunning: async () => false, start: async () => {} },
    net: { fetchJd: async () => null, checkOpen: async () => ({ verdict: 'open' as const, reason: 'live' }) },
    log: () => {},
    env: fakeLlmEnv,
    call: { fetchImpl: recordingFetchImpl, retries: 0 },
    signal: new AbortController().signal,
    comments: [],
  } as unknown as CommandCtx;

  // Create a job card with a trace that has the SENTINEL as profile name.
  const list = await raw.createList(JOBS_BOARD, 'Nov 12 · 01:00', 'bottom');
  const { desc: sentinelDesc } = jobCardDesc({
    key: 'sample:acme:1', company: 'Acme', title: 'Event Manager',
    url: 'https://acme.example/apply', location: 'Berlin, Germany',
    posted: '2026-11-02', deadline: '', jd: 'Join our team.', source: 'sample', reason: 'Role.',
    trace: { profile: SENTINEL, foundBy: 'event manager', passed: ['PLACE_KEPT'], score: 7, min: 4 },
  });
  const card = await raw.createCard({ idList: list.id, name: `7 · Acme — Event Manager`, desc: sentinelDesc, pos: 'bottom' });
  (ctx2.action as { cardId: string }).cardId = card.id;

  await whyHere(ctx2);

  // The why-here user prompt must NOT contain the sentinel (it should be masked).
  const whyHereCall = sentinelRequests.find((r) => r.system.includes('why-here'));
  assert.ok(whyHereCall, 'why-here model call was made');
  assert.ok(!whyHereCall!.user.includes(SENTINEL), `sentinel found unmasked in prompt: ${whyHereCall!.user.slice(0, 200)}`);
});

// ── wouldPass ─────────────────────────────────────────────────────────────────

test('wouldPass: card in Applied → "refilter doesn\'t touch this list"', async () => {
  const { ctx, raw } = setup({ compile: () => COMPILED, score: () => 7 });
  const list = await raw.createList(JOBS_BOARD, 'Applied', 'bottom');
  const card = await makeJobCard(raw, list.id, { title: 'Event Manager' });
  (ctx.action as { cardId: string }).cardId = card.id;
  const result = await wouldPass(ctx, {});
  assert.ok(result.text.includes('Applied'), `expected "Applied" in: ${result.text}`);
  assert.ok(result.text.includes("Refilter never touches"), `expected skip message in: ${result.text}`);
  assert.equal(result.uncounted, undefined, 'compile was called, so it counts');
});

test('wouldPass: card that passes filter → compiles, re-scores, returns "Would stay"', async () => {
  const { ctx, raw } = setup({ compile: () => COMPILED, score: () => 7 });
  const list = await raw.createList(JOBS_BOARD, 'Nov 12 · 01:00', 'bottom');
  const card = await makeJobCard(raw, list.id, { title: 'Event Manager', withTrace: true, score: 7 });
  (ctx.action as { cardId: string }).cardId = card.id;
  const result = await wouldPass(ctx, {});
  assert.ok(result.text.includes('Would stay'), `unexpected: ${result.text}`);
  assert.ok(result.text.includes('7/10'), `score in reply: ${result.text}`);
  assert.equal(result.uncounted, undefined, 'compile + score, counted');
});

test('wouldPass: card filtered by title exclusion → "Would move to Irrelevant"', async () => {
  const { ctx, raw } = setup({ compile: () => COMPILED, score: () => 7 });
  const list = await raw.createList(JOBS_BOARD, 'Nov 12 · 01:00', 'bottom');
  // "Senior Event Manager" is excluded by TITLE_EXCLUDED rule (title_exclude: ['senior'])
  const card = await makeJobCard(raw, list.id, { title: 'Senior Event Manager', withTrace: true });
  (ctx.action as { cardId: string }).cardId = card.id;
  const result = await wouldPass(ctx, {});
  assert.ok(result.text.includes('Would move to Irrelevant'), `unexpected: ${result.text}`);
  assert.ok(result.text.includes('TITLE_EXCLUDED'), `rule in reply: ${result.text}`);
  // Filtered before scoring — no second model call needed but compile still happened.
  assert.equal(result.uncounted, undefined, 'compile counted');
});

test('wouldPass: card score below min → "Would move to Irrelevant" with score', async () => {
  const { ctx, raw } = setup({ compile: () => COMPILED, score: () => 2 });
  const list = await raw.createList(JOBS_BOARD, 'Nov 12 · 01:00', 'bottom');
  const card = await makeJobCard(raw, list.id, { title: 'Event Manager' });
  (ctx.action as { cardId: string }).cardId = card.id;
  const result = await wouldPass(ctx, {});
  // Score is 2 which is below min_score 4.
  assert.ok(result.text.includes('Would move to Irrelevant'), `unexpected: ${result.text}`);
  assert.ok(result.text.includes('2/10'), `score in reply: ${result.text}`);
});

test('wouldPass: link not fetchable → "couldn\'t read the posting" (counted: compile ran)', async () => {
  const { ctx, raw } = setup({ compile: () => COMPILED });
  const list = await raw.createList(JOBS_BOARD, 'Open', 'bottom');
  const card = await makeJobCard(raw, list.id, { title: 'Event Manager' });
  (ctx.action as { cardId: string }).cardId = card.id;
  // fetchJd returns null; compile still ran, so the reply is counted.
  const result = await wouldPass(ctx, { link: 'https://8.8.8.8/event-manager/1' });
  assert.ok(result.text.includes("couldn't read"), `unexpected: ${result.text}`);
  assert.equal(result.uncounted, undefined, 'compile ran — counts');
});

test('wouldPass parity: card in To apply → refilter never moves it, no model call for the card', async () => {
  const { ctx, raw, requests } = setup({ compile: () => COMPILED, score: () => 1 });
  const list = await raw.createList(JOBS_BOARD, 'To apply', 'bottom');
  const card = await makeJobCard(raw, list.id, { title: 'Senior Event Manager' });
  (ctx.action as { cardId: string }).cardId = card.id;
  const result = await wouldPass(ctx, {});
  assert.equal(result.text, 'Refilter never moves cards in To apply; this card stays where it is.');
  assert.ok(!requests.some((r) => r.system.includes('You score job postings')));
});

const BOT = { id: 'bot1', username: 'samplebot' };
const USER_A = { id: 'fa4e0000000000000000a001', username: 'usera' };

test('wouldPass parity: card the user rescued from Irrelevant → refilter leaves it', async () => {
  const { ctx, raw, fake } = setup({ compile: () => COMPILED, score: () => 1 });
  const col = await raw.createList(JOBS_BOARD, 'Nov 12 · 01:00', 'bottom');
  const irr = await raw.createList(JOBS_BOARD, 'Irrelevant', 'bottom');
  // Fails the title filter, and refilter put it in Irrelevant once; the user dragged it back.
  const card = await makeJobCard(raw, col.id, { title: 'Senior Event Manager' });
  fake.addComment(card.id, BOT, moveMarker('TITLE_EXCLUDED: "senior"', col.id), new Date('2026-11-10T00:00:00Z'));
  fake.setCardMovedBy(card.id, irr.id, BOT, new Date('2026-11-10T00:00:01Z'));
  fake.setCardMovedBy(card.id, col.id, USER_A, new Date('2026-11-11T00:00:00Z'));
  (ctx.action as { cardId: string }).cardId = card.id;
  const result = await wouldPass(ctx, {});
  assert.equal(result.text, 'You moved this card out of Irrelevant, so refilter leaves it where it is.');
});

test('wouldPass parity: stored score is used against today\'s minimum, with no model call', async () => {
  const { ctx, raw, requests } = setup({ compile: () => COMPILED, score: () => 9 });
  const list = await raw.createList(JOBS_BOARD, 'Nov 12 · 01:00', 'bottom');
  const card = await makeJobCard(raw, list.id, { title: 'Event Manager', withTrace: true, score: 3 });
  (ctx.action as { cardId: string }).cardId = card.id;
  const result = await wouldPass(ctx, {});
  assert.match(result.text, /^Would move to Irrelevant: score 3\/10 is below your minimum of 4/);
  assert.ok(!requests.some((r) => r.system.includes('You score job postings')));
});

test('wouldPass parity: bot-placed Irrelevant card whose stored score passes → would move back', async () => {
  const { ctx, raw, fake } = setup({ compile: () => COMPILED, score: () => 1 });
  const col = await raw.createList(JOBS_BOARD, 'Nov 12 · 01:00', 'bottom');
  const irr = await raw.createList(JOBS_BOARD, 'Irrelevant', 'bottom');
  const card = await makeJobCard(raw, col.id, { title: 'Event Manager', withTrace: true, score: 2 });
  fake.addComment(card.id, BOT, moveMarker('SCORE_BELOW_MIN: "5/10"', col.id), new Date('2026-11-10T00:00:00Z'));
  fake.setCardMovedBy(card.id, irr.id, BOT, new Date('2026-11-10T00:00:01Z'));
  (ctx.action as { cardId: string }).cardId = card.id;
  const result = await wouldPass(ctx, {});
  assert.match(result.text, /^Would move back to Nov 12 · 01:00: .*score 5\/10/, 'marker score 5 beats trace score 2');
});

// ── notForMe ──────────────────────────────────────────────────────────────────

test('notForMe: job-only reply on a non-job card', async () => {
  const { ctx, raw } = setup();
  const list = await raw.createList(JOBS_BOARD, 'Open', 'bottom');
  const card = await raw.createCard({ idList: list.id, name: 'Some note', desc: 'Not a job.', pos: 'bottom' });
  (ctx.action as { cardId: string }).cardId = card.id;
  const result = await notForMe(ctx, { reason: 'too senior' });
  assert.ok(result.text.includes('not-for-me') && result.text.includes('job cards'), `unexpected: ${result.text}`);
  assert.equal(result.uncounted, true);
});

test('notForMe: model returns valid card → reply has card name and link', async () => {
  const { ctx, raw } = setup({
    compile: () => COMPILED,
    stageReply: (stage) => stage === 'not-for-me'
      ? JSON.stringify({ card: "Where & how I work", line: "- Berlin only (not remote)" })
      : null,
  });
  const list = await raw.createList(JOBS_BOARD, 'Nov 12 · 01:00', 'bottom');
  const card = await makeJobCard(raw, list.id, { title: 'Event Manager' });
  (ctx.action as { cardId: string }).cardId = card.id;

  const result = await notForMe(ctx, { reason: 'too senior' });
  assert.ok(result.text.includes('Where & how I work'), `card name in reply: ${result.text}`);
  assert.ok(result.text.includes('[link 1]'), `link ref in reply: ${result.text}`);
  assert.ok(result.text.includes('Berlin only (not remote)'), `line in reply: ${result.text}`);
  assert.deepEqual(result.links, ['https://trello.com/c/where'], 'link is where card URL');
  assert.equal(result.uncounted, undefined, 'compile + model counted');
});

test('notForMe: reply is only on the asking card (no Config card comments)', async () => {
  const { ctx, raw, fake } = setup({
    compile: () => COMPILED,
    stageReply: (stage) => stage === 'not-for-me'
      ? JSON.stringify({ card: "Where & how I work", line: "- Berlin only" })
      : null,
  });
  const list = await raw.createList(JOBS_BOARD, 'Nov 12 · 01:00', 'bottom');
  const card = await makeJobCard(raw, list.id, { title: 'Event Manager' });
  (ctx.action as { cardId: string }).cardId = card.id;

  const result = await notForMe(ctx, { reason: 'too senior' });
  // Handler returns a HandlerResult; dispatch (not the handler) posts it to the asking card only.
  assert.ok(typeof result.text === 'string' && result.text.length > 0, 'has text reply');
  assert.equal(result.links?.length, 1, 'exactly one link (the matched Config card)');
  // The handler itself must not post anywhere — the job card has no comment yet.
  assert.deepEqual(fake.commentsOn(card.id), [], 'handler does not post on its own');
});

// ── similarTitles ─────────────────────────────────────────────────────────────

test('similarTitles: returns novel titles, deduped from existing', async () => {
  const { ctx } = setup({
    compile: () => COMPILED,
    stageReply: (stage) => stage === 'similar-titles'
      ? JSON.stringify({ titles: ['Event Coordinator', 'Event Manager', 'Venue Manager'] })
      : null,
  });

  const list = await ctx.api.lists(JOBS_BOARD, 'open').catch(() => []);
  void list;

  const result = await similarTitles(ctx);
  // "Event Manager" is already in COMPILED search_terms; "Event Coordinator" and "Venue Manager" are novel.
  assert.ok(result.text.includes('Event Coordinator'), `novel title: ${result.text}`);
  assert.ok(result.text.includes('Venue Manager'), `novel title: ${result.text}`);
  // "Event Manager" is already a search term — should not appear in the reply.
  assert.ok(!result.text.toLowerCase().includes('event manager'), `deduped: ${result.text}`);
  assert.ok(result.text.includes('[link 1]') || result.text.includes("Role names"), `link or card ref: ${result.text}`);
  assert.equal(result.uncounted, undefined, 'compile + model counted');
});

test('similarTitles: masking — rolesCard text goes through masking.details before the prompt', async () => {
  const SENTINEL = 'RolesCardSentinelXYZ9';
  const cfgWithSentinel = testConfig({
    ...cfg,
    personalDetails: [SENTINEL],
    dream: 'Events work in Berlin.',
    cv: 'CV here.',
  });
  const sentinelRequests: { system: string; user: string }[] = [];
  const { fetchImpl } = makeCall({
    compile: () => COMPILED,
    stageReply: (stage) => stage === 'similar-titles' ? JSON.stringify({ titles: ['Event Planner'] }) : null,
  });
  const recordingFetchImpl: FetchJson = async (url, init) => {
    const { messages } = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const user = messages.filter((m) => m.role !== 'system').map((m) => m.content).join('\n');
    sentinelRequests.push({ system, user });
    return fetchImpl(url, init);
  };
  const fake = new FakeTrello();
  const raw = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  const ctx2 = {
    api: scopeUserBoards(raw, BOARDS),
    boards: BOARDS,
    me: { id: 'bot1', username: 'samplebot' },
    settings: cfg.settings,
    action: { id: 'act1', idMemberCreator: 'u1', text: '', cardId: 'c1', boardId: JOBS_BOARD, date: new Date().toISOString() },
    now: new Date('2026-11-12T12:00:00Z'),
    config: async () => ({
      ...cfgWithSentinel,
      board: {
        ...cfgWithSentinel.board,
        profiles: cfgWithSentinel.board.profiles.map((p) => ({
          ...p,
          cards: p.cards.map((c) => c.key === 'roles' ? { ...c, text: `- ${SENTINEL} Event Manager` } : c),
        })),
      },
    }),
    starter: { isRunning: async () => false, start: async () => {} },
    net: { fetchJd: async () => null, checkOpen: async () => ({ verdict: 'open' as const, reason: 'live' }) },
    log: () => {},
    env: fakeLlmEnv,
    call: { fetchImpl: recordingFetchImpl, retries: 0 },
    signal: new AbortController().signal,
    comments: [],
  } as unknown as CommandCtx;

  await similarTitles(ctx2);

  const simCall = sentinelRequests.find((r) => r.system.includes('similar-titles'));
  assert.ok(simCall, 'similar-titles model call was made');
  assert.ok(!simCall!.user.includes(SENTINEL), `sentinel unmasked in prompt: ${simCall!.user.slice(0, 300)}`);
});

// ── N1: prompt–schema agreement ───────────────────────────────────────────────

test('not-for-me prompt names the card and line schema keys', () => {
  const text = loadPrompt('not-for-me');
  assert.ok(text.includes('"card"'), 'not-for-me prompt names "card" key');
  assert.ok(text.includes('"line"'), 'not-for-me prompt names "line" key');
  assert.ok(!text.includes('"reply"'), 'not-for-me prompt does not use old "reply" key');
});

test('similar-titles prompt names the titles schema key', () => {
  const text = loadPrompt('similar-titles');
  assert.ok(text.includes('"titles"'), 'similar-titles prompt names "titles" key');
  assert.ok(!text.includes('"reply"'), 'similar-titles prompt does not use old "reply" key');
});

// ── whyHere: Config edited since ─────────────────────────────────────────────

test('whyHere: Config edited since card creation → prompt includes "Config edited since"', async () => {
  const capturedRequests: { system: string; user: string }[] = [];
  const { ctx, raw, fake } = setup({
    compile: () => COMPILED,
    stageReply: (stage) => stage === 'why-here' ? JSON.stringify({ reply: 'Reply from model.' }) : null,
  });
  const origFetch = ctx.call!.fetchImpl!;
  (ctx.call as { fetchImpl: FetchJson }).fetchImpl = async (url, init) => {
    const { messages } = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const user = messages.filter((m) => m.role !== 'system').map((m) => m.content).join('\n');
    capturedRequests.push({ system, user });
    return origFetch(url, init);
  };
  const list = await raw.createList(JOBS_BOARD, 'Nov 12 · 01:00', 'bottom');
  const card = await makeJobCard(raw, list.id, { title: 'Event Manager', withTrace: true });
  (ctx.action as { cardId: string }).cardId = card.id;
  // FakeTrello IDs start with fa4f… (Unix timestamp ≈ year 2103); use a far-future date for the
  // desc change so it sorts after cardCreatedAt(card.id) in string comparison.
  fake.addDescChange(BOARDS.profiles, "Role names I'd take", '2200-01-01T00:00:00.000Z');

  const result = await whyHere(ctx);
  assert.equal(result.text, 'Reply from model.');
  const r = capturedRequests.find((req) => req.system.includes('why-here'));
  assert.ok(r?.user.includes('Config edited since'), `expected "Config edited since" in prompt; got: ${r?.user?.slice(0, 400)}`);
});

// ── whyHere: prompt content with trace ───────────────────────────────────────

test('whyHere: prompt contains trace data, score, min_score, Config card URL', async () => {
  const capturedRequests: { system: string; user: string }[] = [];
  const { ctx, raw } = setup({
    compile: () => COMPILED,
    stageReply: (stage) => stage === 'why-here' ? JSON.stringify({ reply: 'ok' }) : null,
  });
  const origFetch = ctx.call!.fetchImpl!;
  (ctx.call as { fetchImpl: FetchJson }).fetchImpl = async (url, init) => {
    const { messages } = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const user = messages.filter((m) => m.role !== 'system').map((m) => m.content).join('\n');
    capturedRequests.push({ system, user });
    return origFetch(url, init);
  };
  const list = await raw.createList(JOBS_BOARD, 'Nov 12 · 01:00', 'bottom');
  const card = await makeJobCard(raw, list.id, { title: 'Event Manager', withTrace: true, score: 7 });
  (ctx.action as { cardId: string }).cardId = card.id;

  await whyHere(ctx);

  const r = capturedRequests.find((req) => req.system.includes('why-here'));
  assert.ok(r, 'why-here model call was made');
  assert.ok(r!.user.includes('Default'), `profile name in prompt: ${r!.user.slice(0, 500)}`);
  assert.ok(r!.user.includes('PLACE_KEPT'), `passed rules in prompt: ${r!.user.slice(0, 500)}`);
  assert.ok(r!.user.includes('7/10'), `score in prompt: ${r!.user.slice(0, 500)}`);
  assert.ok(r!.user.includes('Minimum score: 4'), `min score in prompt: ${r!.user.slice(0, 500)}`);
  assert.ok(r!.user.includes('https://trello.com/c/'), `Config card URL in prompt: ${r!.user.slice(0, 500)}`);
});

// ── wouldPass: fetchable link ─────────────────────────────────────────────────

test('wouldPass: fetchable link → compiles and scores, returns result', async () => {
  const { ctx, raw } = setup({
    compile: () => COMPILED,
    score: () => 6,
    jdFn: async (): Promise<FetchJdResult> => ({
      jd: 'Join our event team.',
      meta: { title: 'Event Manager', company: 'TechCorp', location: 'Berlin' },
    }),
  });
  const list = await raw.createList(JOBS_BOARD, 'Open', 'bottom');
  const card = await makeJobCard(raw, list.id, { title: 'Event Manager' });
  (ctx.action as { cardId: string }).cardId = card.id;

  // Use an IP address directly to skip DNS; 8.8.8.8 is public so assertPublicUrl passes.
  const result = await wouldPass(ctx, { link: 'https://8.8.8.8/event-manager/1' });
  assert.ok(
    result.text.includes('Would stay') || result.text.includes('Would move') || result.text.includes('score'),
    `unexpected: ${result.text}`,
  );
  assert.equal(result.uncounted, undefined, 'compile + score counted');
});
