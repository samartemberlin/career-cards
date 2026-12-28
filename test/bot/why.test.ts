import test from 'node:test';
import assert from 'node:assert/strict';
import { createTrelloClient } from '../../src/trello/client.ts';
import { scopeUserBoards } from '../../src/trello/scoped.ts';
import type { UserBoards } from '../../src/trello/scoped.ts';
import { FakeTrello } from '../support/fake-trello.ts';
import type { CommandCtx, NetDeps } from '../../src/bot/handlers.ts';
import { explainFilter } from '../../src/bot/why.ts';
import type { FetchJdResult } from '../../src/pipeline/jd.ts';
import type { UserConfig } from '../../src/config/schema.ts';
import type { Compiled } from '../../src/compile/schema.ts';
import { capClassOf } from '../../src/bot/caps.ts';
import { CATALOGUE } from '../../src/bot/catalogue.ts';
import { fakeLlm, fakeLlmEnv } from '../support/fake-llm.ts';
import type { CompileReply } from '../support/fake-llm.ts';
import { testConfig } from '../support/user-config.ts';

const JOBS_BOARD = 'fa4e00000000000000000005';
const BOARDS: UserBoards = { jobs: JOBS_BOARD, profiles: 'fa4e0000000000000000000c', system: 'fa4e0000000000000000000d' };

const cfg: UserConfig = testConfig({
  settings: {
    timezone: 'UTC', providers: ['gemini'], scoring_cap: 150, min_score: 4,
    run_minutes: 55, linkedin_descriptions: 40,
    linkedin: false, allowed_members: [], bot_keyword: '/bot',
    caps: { model_per_day: 30, model_per_card_per_day: 8, research_per_day: 10, static_per_day: 100 },
  },
  dream: 'Looking for event work.', cv: 'CV of Alex Testperson', personalDetails: ['Alex Testperson'],
});

// What the model reads from the cards: one active profile that drops "senior" in titles.
const COMPILED: Compiled = {
  places: { anywhere: false, keep: ['Berlin', 'Germany'], drop: [] },
  employment: { keep: [], remote_only: [] },
  linkedin_locations: [],
  company_exclude: [], text_exclude: [], languages: {}, years_experience: null,
  profiles: [{
    name: 'Default', search_terms: ['event manager'], title_include: ['manager', 'engineer'], title_exclude: ['senior'],
    examples: [{ role: 'Event manager', score: 8 }, { role: 'Venue engineer', score: 6 }, { role: 'Sales clerk', score: 1 }],
  }],
  unused: [], problems: [],
};

type FetchJdFn = NetDeps['fetchJd'];

function setup(jdFn: FetchJdFn = async () => null, compile: () => CompileReply = () => COMPILED) {
  const fake = new FakeTrello();
  const llm = fakeLlm({ score: () => 5, compile });
  const raw = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  const fetchJdCalls: { key: string; url: string }[] = [];
  const ctx = {
    api: scopeUserBoards(raw, BOARDS),
    boards: BOARDS,
    me: { id: 'bot1', username: 'samplebot' },
    settings: cfg.settings,
    action: { id: 'act1', idMemberCreator: 'u1', text: '', cardId: 'c1', boardId: JOBS_BOARD, date: new Date().toISOString() },
    now: new Date('2026-11-12T12:00:00Z'),
    config: async () => cfg,
    starter: { isRunning: async () => false, start: async () => {} },
    net: {
      fetchJd: async (job: { key: string; url: string }, opts?: { deadline?: number }) => {
        fetchJdCalls.push({ key: job.key, url: job.url });
        return jdFn(job, opts);
      },
      checkOpen: async () => ({ verdict: 'open' as const, reason: 'live' }),
    },
    log: () => {},
    env: fakeLlmEnv,
    call: { fetchImpl: llm.fetchImpl, retries: 0 },
    signal: new AbortController().signal,
  } as unknown as CommandCtx;
  return { fake, raw, ctx, fetchJdCalls, llm };
}

test('why: a job with a card → its link', async () => {
  const { ctx, raw } = setup();
  const list = await raw.createList(JOBS_BOARD, 'Nov 12 · 01:00', 'bottom');
  // A greenhouse URL whose key matches the card we seed
  const url = 'https://boards.greenhouse.io/acme/jobs/9001';
  const card = await raw.createCard({
    idList: list.id,
    name: '7 · Acme — Software Engineer',
    desc: 'Some text.\n\n---\ncareer-cards-key: greenhouse:acme:9001',
    pos: 'bottom',
  });
  const result = await explainFilter(ctx, { link: url });
  assert.ok(result.text.startsWith('This job already has a card:'), `unexpected text: ${result.text}`);
  assert.ok(result.text.includes(card.shortUrl), `expected shortUrl in text`);
  assert.deepEqual(result.links, [card.shortUrl]);
  assert.ok(!result.text.includes('(archived)'), 'open card should not say archived');
});

test('why: a job with an archived card → its link plus (archived)', async () => {
  const { ctx, raw } = setup();
  const list = await raw.createList(JOBS_BOARD, 'Nov 12 · 01:00', 'bottom');
  const url = 'https://boards.greenhouse.io/acme/jobs/9002';
  const card = await raw.createCard({
    idList: list.id,
    name: '5 · Acme — Old Role',
    desc: 'Old.\n\n---\ncareer-cards-key: greenhouse:acme:9002',
    pos: 'bottom',
  });
  await raw.setCardClosed(card.id, true);
  const result = await explainFilter(ctx, { link: url });
  assert.ok(result.text.includes('(archived)'), `expected (archived) in text: ${result.text}`);
  assert.deepEqual(result.links, [card.shortUrl]);
});

test('why: rejected by a compiled title rule → the rule in plain words, its id and the evidence', async () => {
  // 8.8.8.8 is a public IP so assertPublicUrl passes without DNS lookup
  const url = 'https://8.8.8.8/senior-engineer/42';
  const jd: FetchJdResult = { jd: 'Join our team.', meta: { title: 'Senior Software Engineer', company: 'Acme' } };
  const { ctx, llm } = setup(async () => jd);
  const result = await explainFilter(ctx, { link: url });
  assert.equal(result.text, 'Rejected: title contains excluded word (`TITLE_EXCLUDED`): "Senior" — edit "Role names I\'d take" [link 1] to change this.');
  assert.deepEqual(result.links, ['https://trello.com/c/roles']);
  assert.equal(result.uncounted, undefined, 'the compile call counts');
  assert.equal(llm.requests.length, 1);
});

test('why: a place the cards do not keep → PLACE_NOT_KEPT with the location', async () => {
  const jd: FetchJdResult = { jd: 'Run events.', meta: { title: 'Event Manager', location: 'Zürich, Switzerland' } };
  const { ctx } = setup(async () => jd);
  const result = await explainFilter(ctx, { link: 'https://8.8.8.8/event-manager/9' });
  assert.equal(result.text, 'Rejected: location not in your places (`PLACE_NOT_KEPT`): "Zürich, Switzerland" — edit "Where & how I work" [link 1] to change this.');
  assert.deepEqual(result.links, ['https://trello.com/c/where']);
});

test('why: a model problem in the reply is a warning, not a show-stopper', async () => {
  const jd: FetchJdResult = { jd: 'Run events.', meta: { title: 'Event Manager' } };
  const { ctx } = setup(async () => jd, () => ({ ...COMPILED, problems: [{ card: 'Default › My dream job', reason: 'says nothing usable' }] }));
  const result = await explainFilter(ctx, { link: 'https://8.8.8.8/event-manager/10' });
  // Model problems must not turn into a "can't read profiles" error; the filter runs regardless.
  assert.ok(!result.text.startsWith("I couldn't read your Profiles cards"), `should not stop on model problem: ${result.text}`);
  // Filter passes (Event Manager with no location is accepted); sources check may note 8.8.8.8 not in Sources.
  assert.ok(result.text.startsWith('No filter rejects it') || result.text.includes('not in your Sources'), `expected filter to run normally: ${result.text}`);
});

test('why: counted in the model cap class; a reply before the compile is uncounted', async () => {
  assert.equal(capClassOf(CATALOGUE.find((s) => s.id === 'explain_filter')!), 'model');
  const { ctx, llm } = setup(async () => null);
  const result = await explainFilter(ctx, { link: 'https://8.8.8.8/event-manager/11' });
  assert.equal(result.uncounted, true);
  assert.equal(llm.requests.length, 0);
});

test('why: passes all filters, site in sources → would be scored', async () => {
  // Add 8.8.8.8 (public IP, no DNS) to Sources so the full "No filter rejects it" path runs.
  const cfgWithSource = { ...cfg, sources: { add: [{ name: 'EventCo', careers_url: 'https://8.8.8.8/jobs', rss: null }], drop: [] } };
  const url = 'https://8.8.8.8/event-manager/1';
  const jd: FetchJdResult = { jd: 'Plan events across Europe.', meta: { title: 'Event Manager', company: 'EventCo', location: 'Berlin, Germany' } };
  const { ctx: baseCtx } = setup(async () => jd);
  const ctx = { ...baseCtx, config: async () => cfgWithSource };
  const result = await explainFilter(ctx as typeof baseCtx, { link: url });
  assert.ok(result.text.startsWith('No filter rejects it'), `unexpected text: ${result.text}`);
});

test('why: expired → EXPIRED', async () => {
  const url = 'https://8.8.8.8/event-manager/2';
  const jd: FetchJdResult = { jd: 'Plan events.', meta: { title: 'Event Manager', deadline: '2026-11-01' } };
  const { ctx } = setup(async () => jd);
  const result = await explainFilter(ctx, { link: url });
  assert.equal(result.text, 'Rejected: the application deadline has passed (`EXPIRED`): "deadline 2026-11-01"');
});

test('why with an internal link fetches nothing (private IPv4)', async () => {
  const url = 'http://10.0.0.5/jobs/1';
  const { ctx, fetchJdCalls } = setup();
  const result = await explainFilter(ctx, { link: url });
  assert.ok(result.text.includes("I can't check that link"), `unexpected text: ${result.text}`);
  assert.deepEqual(fetchJdCalls, [], 'fetchJd must not be called');
});

test('why with an internal link fetches nothing (loopback with greenhouse path)', async () => {
  const url = 'http://127.0.0.1/greenhouse.io/x/jobs/1';
  const { ctx, fetchJdCalls } = setup();
  const result = await explainFilter(ctx, { link: url });
  assert.ok(result.text.includes("I can't check that link"), `unexpected text: ${result.text}`);
  assert.deepEqual(fetchJdCalls, [], 'fetchJd must not be called');
});

test('why: no description → the can\'t-tell reply', async () => {
  const url = 'https://8.8.8.8/event-manager/3';
  const { ctx } = setup(async () => null);
  const result = await explainFilter(ctx, { link: url });
  assert.ok(result.text.includes("I couldn't read the posting"), `unexpected text: ${result.text}`);
});

test('why: no title in description → the can\'t-tell reply', async () => {
  const url = 'https://8.8.8.8/event-manager/4';
  const jd: FetchJdResult = { jd: 'Some page content.', meta: {} };
  const { ctx } = setup(async () => jd);
  const result = await explainFilter(ctx, { link: url });
  assert.ok(result.text.includes("I couldn't find the job title"), `unexpected text: ${result.text}`);
});

// When the real bot fetchJd (Task 13) provides a title for an ATS key, why reaches the filter.
// The host 8.8.8.8 is a public IP so assertPublicUrl passes without DNS. The path matches
// the greenhouse key pattern, so jobKey returns greenhouse:acme:9999 (an ATS key).
test('why: ATS-key URL whose fetchJd returns a title → passes the filter', async () => {
  // Use a known greenhouse host so the site is in Sources.
  const cfgWithSource = { ...cfg, sources: { add: [{ name: 'Acme', careers_url: 'https://boards.greenhouse.io/acme', rss: null }], drop: [] } };
  const url = 'https://boards.greenhouse.io/acme/jobs/9999';
  const jd: FetchJdResult = { jd: 'Join our event team.', meta: { title: 'Event Manager', company: 'Acme Events', location: 'Berlin, Germany' } };
  const { ctx: baseCtx } = setup(async () => jd);
  const ctx = { ...baseCtx, config: async () => cfgWithSource };
  const result = await explainFilter(ctx as typeof baseCtx, { link: url });
  assert.ok(result.text.startsWith('No filter rejects it'), `unexpected text: ${result.text}`);
});

test('why: compile unavailable (quota) → QUOTA_REPLY', async () => {
  const jd: FetchJdResult = { jd: 'Run events.', meta: { title: 'Event Manager' } };
  const { ctx } = setup(async () => jd, () => 'quota');
  const result = await explainFilter(ctx, { link: 'https://8.8.8.8/event-manager/20' });
  const { QUOTA_REPLY } = await import('../../src/bot/stages/call.ts');
  assert.equal(result.text, QUOTA_REPLY);
});

test('why: compile unavailable (invalid model answer) → invalid reply, counted', async () => {
  const jd: FetchJdResult = { jd: 'Run events.', meta: { title: 'Event Manager' } };
  const { ctx } = setup(async () => jd, () => 'bad');
  const result = await explainFilter(ctx, { link: 'https://8.8.8.8/event-manager/21' });
  assert.ok(result.text.startsWith("The model's reading of your cards didn't check out"), `unexpected text: ${result.text}`);
  assert.equal(result.uncounted, undefined, 'compile counts');
});

// --- Sources and search term checks (Task 7) ---

test('why: site not in sources AND filter passes → "not in Sources" message (counted: compile ran)', async () => {
  // 8.8.8.8 is not in sources.add; Event Manager passes Berlin filter.
  const jd: FetchJdResult = { jd: 'Plan events.', meta: { title: 'Event Manager', location: 'Berlin, Germany' } };
  const { ctx } = setup(async () => jd);
  const result = await explainFilter(ctx, { link: 'https://8.8.8.8/event-manager/30' });
  assert.ok(result.text.includes('not in your Sources'), `unexpected text: ${result.text}`);
  assert.equal(result.uncounted, undefined, 'compile ran — counts');
});

test('why: site in sources and title matches search term → "No filter rejects it"', async () => {
  // Add 8.8.8.8 to sources; "Event Manager" in Berlin passes everything.
  const cfgWithSource = { ...cfg, sources: { add: [{ name: 'Co', careers_url: 'https://8.8.8.8/jobs', rss: null }], drop: [] } };
  const jd: FetchJdResult = { jd: 'Plan events.', meta: { title: 'Event Manager', location: 'Berlin, Germany' } };
  const { ctx: baseCtx } = setup(async () => jd);
  const ctx = { ...baseCtx, config: async () => cfgWithSource };
  const result = await explainFilter(ctx as typeof baseCtx, { link: 'https://8.8.8.8/event-manager/5' });
  assert.ok(result.text.startsWith('No filter rejects it'), `unexpected text: ${result.text}`);
});

test('why: LinkedIn disabled (by host, not path) → LinkedIn disabled message', async () => {
  // The URL path contains "linkedin.com" but the host is different — must NOT trigger LinkedIn gate.
  const jd: FetchJdResult = { jd: 'Plan events.', meta: { title: 'Event Manager', location: 'Berlin, Germany' } };
  const { ctx } = setup(async () => jd);
  const result = await explainFilter(ctx, { link: 'https://8.8.8.8/linkedin.com/jobs/123' });
  // 8.8.8.8 is not a LinkedIn host; must not get the LinkedIn-disabled reply
  assert.ok(!result.text.includes('LinkedIn'), `should not gate on linkedin in path: ${result.text}`);
});

// --- I3: provider-host matching ---

test('why: site from a default job board (arbeitnow) recognised via provider host', async () => {
  // arbeitnow.com is a default job_board in portals.yml (provider: arbeitnow).
  // Its postings should count as "in Sources" without a careers_url.
  const jd: FetchJdResult = { jd: 'Plan events.', meta: { title: 'Event Manager', location: 'Berlin, Germany' } };
  const { ctx } = setup(async () => jd);
  const result = await explainFilter(ctx, { link: 'https://www.arbeitnow.com/jobs/event-manager-123' });
  assert.ok(result.text.startsWith('No filter rejects it'), `should be in sources: ${result.text}`);
});

// --- N2: role-name gap only on keyword-queried sources ---

test('why: role-name match on keyword-queried source (arbeitsagentur) → advises adding search term', async () => {
  // "Software Engineer" matches title_include ('engineer') but not search_terms ('event manager').
  // arbeitsagentur is keyword-queried, so a role-name match isn't enough to surface it.
  const jd: FetchJdResult = { jd: 'Build software.', meta: { title: 'Software Engineer', location: 'Berlin, Germany' } };
  const { ctx } = setup(async () => jd);
  const result = await explainFilter(ctx, { link: 'https://www.arbeitsagentur.de/jobsuche/jobdetail/abc123' });
  assert.ok(result.text.includes('role name filter'), `expected role-name gap message: ${result.text}`);
  assert.ok(result.text.includes('search term') || result.text.includes('search'), `should advise search term: ${result.text}`);
});

test('why: role-name match on fetch-all source (arbeitnow) → "No filter rejects it" (N2 non-keyword)', async () => {
  // "Software Engineer" matches title_include ('engineer') but not search_terms ('event manager').
  // arbeitnow is a fetch-all board, so title_include match is enough — it would be fetched.
  const jd: FetchJdResult = { jd: 'Build software.', meta: { title: 'Software Engineer', location: 'Berlin, Germany' } };
  const { ctx } = setup(async () => jd);
  const result = await explainFilter(ctx, { link: 'https://www.arbeitnow.com/jobs/software-engineer-456' });
  assert.ok(result.text.startsWith('No filter rejects it'), `fetch-all source: title_include match = passing: ${result.text}`);
});

// --- siteInSources: disabled boards, shared ATS hosts ---

test('siteInSources: board dropped via sources.drop is no longer in Sources', async () => {
  // arbeitnow is a default job_board; dropping it by name removes it from the plan.
  // A URL from arbeitnow.com should then not be found in Sources.
  const cfgDropped: UserConfig = { ...cfg, sources: { add: [], drop: ['arbeitnow'] } };
  const jd: FetchJdResult = { jd: 'Build things.', meta: { title: 'Engineer', location: 'Berlin, Germany' } };
  const { ctx: baseCtx } = setup(async () => jd);
  const ctx = { ...baseCtx, config: async () => cfgDropped };
  const result = await explainFilter(ctx as typeof baseCtx, { link: 'https://www.arbeitnow.com/jobs/engineer-123' });
  assert.ok(result.text.includes('not in your Sources'),
    `expected not-in-sources for dropped board: ${result.text}`);
});

test('siteInSources: greenhouse URL matching tracked company slug is in Sources', async () => {
  // Acme's careers_url is boards.greenhouse.io/acme; a posting at /acme/jobs/123 matches.
  const cfgWithGh = { ...cfg, sources: { add: [{ name: 'Acme', careers_url: 'https://boards.greenhouse.io/acme' }], drop: [] } };
  const jd: FetchJdResult = { jd: 'Build things.', meta: { title: 'Engineer', location: 'Berlin, Germany' } };
  const { ctx: baseCtx } = setup(async () => jd);
  const ctx = { ...baseCtx, config: async () => cfgWithGh };
  const result = await explainFilter(ctx as typeof baseCtx, { link: 'https://boards.greenhouse.io/acme/jobs/9001' });
  assert.ok(result.text.startsWith('No filter rejects it') || result.text.includes('Acme'),
    `expected in-sources for matching greenhouse slug: ${result.text}`);
});

test('siteInSources: greenhouse URL with DIFFERENT company slug is NOT in Sources', async () => {
  // Only Acme is tracked; a posting under /other-company should not match.
  const cfgWithGh = { ...cfg, sources: { add: [{ name: 'Acme', careers_url: 'https://boards.greenhouse.io/acme' }], drop: [] } };
  const jd: FetchJdResult = { jd: 'Build things.', meta: { title: 'Engineer', location: 'Berlin, Germany' } };
  const { ctx: baseCtx } = setup(async () => jd);
  const ctx = { ...baseCtx, config: async () => cfgWithGh };
  const result = await explainFilter(ctx as typeof baseCtx, { link: 'https://boards.greenhouse.io/other-company/jobs/9001' });
  assert.ok(result.text.includes('not in your Sources'),
    `expected not-in-sources for non-matching greenhouse slug: ${result.text}`);
});

async function sourcesVerdict(careersUrl: string, link: string) {
  const cfgTracked = { ...cfg, sources: { add: [{ name: 'Acme', careers_url: careersUrl }], drop: [] } };
  const jd: FetchJdResult = { jd: 'Build things.', meta: { title: 'Engineer', location: 'Berlin, Germany' } };
  const { ctx: baseCtx } = setup(async () => jd);
  // A fixed public address, so the test needs no DNS.
  const net = { ...baseCtx.net, urlGuard: { lookup: async () => [{ address: '8.8.8.8', family: 4 as const }] } };
  const ctx = { ...baseCtx, net, config: async () => cfgTracked };
  return (await explainFilter(ctx as typeof baseCtx, { link })).text;
}

test('siteInSources: Personio is a shared host, so only the tracked company slug matches', async () => {
  const other = await sourcesVerdict('https://jobs.personio.de/acme', 'https://jobs.personio.de/other-company/job/1');
  assert.ok(other.includes('not in your Sources'), other);
  const own = await sourcesVerdict('https://jobs.personio.de/acme', 'https://jobs.personio.de/acme/job/1');
  assert.ok(!own.includes('not in your Sources'), own);
});

test('siteInSources: a shared-host careers URL with an empty path matches no posting', async () => {
  const text = await sourcesVerdict('https://boards.greenhouse.io/', 'https://boards.greenhouse.io/other-company/jobs/9001');
  assert.ok(text.includes('not in your Sources'), text);
});
