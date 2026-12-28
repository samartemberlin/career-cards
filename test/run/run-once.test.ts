import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runOnce, ARCHIVE_MARGIN_MS, REFRESH_RESERVE_MS } from '../../src/run/run-once.ts';
import type { RunDeps, RunOpts } from '../../src/run/run-once.ts';
import { REFRESH_SHARE } from '../../src/run/refresh.ts';
import { parseStatusCard } from '../../src/run/status.ts';
import type { ScanOutput } from '../../src/run/scan.ts';
import type { Defaults } from '../../src/run/sources-plan.ts';
import type { ParsedFacts } from '../../src/pipeline/facts.ts';
import type { Job } from '../../src/pipeline/keys.ts';
import { createTrelloClient } from '../../src/trello/client.ts';
import { isRunSummaryTitle, parseJobKey, parseTitleScore, parseJobTrace } from '../../src/trello/cards.ts';
import type { TCard, TrelloApi } from '../../src/trello/api.ts';
import { FakeTrello } from '../support/fake-trello.ts';
import { SAMPLE_COMPILED, fakeLlm, fakeLlmEnv } from '../support/fake-llm.ts';
import type { CompileReply } from '../support/fake-llm.ts';
import { seedLayout, useSampleConfig } from '../support/seed-layout.ts';
import { SAMPLE_PROFILES, starterProfiles } from '../../tools/sample/profiles.ts';
import type { Recording } from '../../tools/sample/scrub.ts';

const DIR = join(import.meta.dirname, '..', 'fixtures', 'trello');
const load = (name: string): Recording =>
  JSON.parse(readFileSync(join(DIR, `${name}.recording.json`), 'utf8')) as Recording;

const boardId = (rec: Recording): string => rec.find((c) => /^\/boards\/[^/]+$/.test(c.path))!.path.split('/')[2]!;
const body = <T>(rec: Recording, suffix: string): T => rec.find((c) => c.method === 'GET' && c.path.endsWith(suffix))!.body as T;

const NOW = new Date('2026-11-10T00:00:00Z');
const COLUMN = 'Nov 10 · 01:00';
const OLD_COLUMN = 'Oct 1 · 01:00';
// The sample Sources card drops "Old Example AG"; with it in the defaults the drop is not a typo.
const DEFAULTS: Defaults = { portals: { tracked_companies: [{ name: 'Old Example AG', careers_url: 'https://jobs.example.com/old' }] }, extra: {} };
const JD = 'Plan, write and edit articles for an online magazine in a small team. '.repeat(20).slice(0, 1000);

/** Rows that pass the sample "Content editor" filters (an editor title, Berlin). */
const row = (n: number, o: Partial<Job> = {}): Job => ({
  key: `test:row-${n}`, url: `https://jobs.example.com/row-${n}`, company: `Row Company ${n}`,
  title: `Content Editor ${n}`, location: 'Berlin', source: 'test', ...o,
});
const SCORES: Record<string, number> = { 'test:row-1': 2, 'test:row-2': 9, 'test:row-3': 7 };

type Setup = {
  rows?: Job[];
  score?: (key: string) => number | 'quota' | 'bad';
  facts?: (key: string) => Partial<ParsedFacts> | 'quota';
  scan?: () => Promise<ScanOutput>;
  defaults?: Defaults;
  /** Called before every request reaches the fake; `init.body` is the JSON the client sent. */
  onRequest?: (method: string, path: string, init: RequestInit | undefined) => void;
  /** Another run holds the lock, or acquiring it throws. */
  lock?: 'held' | 'broken';
  compile?: () => CompileReply;
};

async function setup(s: Setup = {}) {
  const recs = { jobs: load('jobs'), profiles: load('profiles'), system: load('system') };
  const fake = FakeTrello.fromRecordings(recs.jobs, recs.profiles, recs.system, load('lookups'));
  const boards = { jobs: boardId(recs.jobs), profiles: boardId(recs.profiles), system: boardId(recs.system) };
  useSampleConfig(fake, boards);
  const fetchImpl: typeof fetch = (input, init) => {
    const u = new URL(String(input));
    s.onRequest?.((init?.method ?? 'GET').toUpperCase(), u.pathname.replace(/^\/1(?=\/)/, ''), init);
    return fake.fetch(input, init);
  };
  const client = (f: typeof fetch): TrelloApi =>
    createTrelloClient({ key: 'trello-key-0000', token: 'trello-token-0000', fetchImpl: f, sleep: async () => {}, maxPer10s: 1e9 });
  const llm = fakeLlm({ score: s.score ?? ((k) => SCORES[k] ?? 5), ...(s.facts ? { facts: s.facts } : {}), ...(s.compile ? { compile: s.compile } : {}) });
  const rows = s.rows ?? [row(1), row(2), row(3)];
  const scans: unknown[] = [];
  const fetched: string[] = [];
  const sink: string[] = [];
  const lock = {
    acquired: 0, released: 0,
    acquire: async () => {
      if (s.lock === 'broken') throw new Error('lock file unwritable');
      if (s.lock === 'held') return false;
      lock.acquired++;
      return true;
    },
    release: async () => { lock.released++; },
  };
  const deps: RunDeps = {
    trello: client(fetchImpl),
    boards,
    lock,
    scan: async (plan) => {
      scans.push(plan);
      return s.scan ? s.scan() : { jobs: rows, bySource: { test: rows.length }, errors: [] };
    },
    fetchJd: async (j) => { fetched.push(j.key); return { jd: JD, meta: {} }; },
    env: { ...fakeLlmEnv, TRELLO_TOKEN: 'trello-token-0000' },
    call: { fetchImpl: llm.fetchImpl, retries: 0 },
    defaults: s.defaults ?? DEFAULTS,
    extractor: 'Extract facts as JSON.',
    now: () => NOW,
    sink: (l) => sink.push(l),
    compile: { pauseMs: 0 },
  };
  const lists = (rec: Recording) => body<{ id: string; name: string }[]>(rec, '/lists');
  const cards = (rec: Recording) => body<{ id: string; name: string; checklists?: { id: string }[] }[]>(rec, '/cards/open');
  const user = client(fake.fetch);
  const profileCards = await user.cards(boards.profiles, { filter: 'open' });
  return {
    fake, deps, llm, scans, fetched, sink, boards, lock,
    // A second client for the test's own reads and the user's edits; it is not the run's client.
    user,
    runsList: lists(recs.system).find((l) => l.name === 'Runs')!.id,
    settingsCard: cards(recs.system).find((c) => c.name === 'Settings')!.id,
    detailsCard: profileCards.find((c) => c.name === 'Personal details')!,
    listId: (name: string) => lists(recs.jobs).find((l) => l.name === name)!.id,
  };
}

type T = Awaited<ReturnType<typeof setup>>;

const run = (deps: RunDeps, o: Partial<RunOpts> = {}) => runOnce(deps, { trigger: 'scheduled', dryRun: false, ...o });

async function runCards(t: T): Promise<TCard[]> {
  return (await t.user.cards(t.boards.system, { filter: 'open' })).filter((c) => c.idList === t.runsList).sort((a, b) => a.pos - b.pos);
}

async function columnCards(t: T, name: string): Promise<TCard[]> {
  const list = (await t.user.lists(t.boards.jobs, 'open')).filter((l) => l.name === name);
  assert.equal(list.length, 1, `one open list named ${name}`);
  return (await t.user.cards(t.boards.jobs, { filter: 'open' })).filter((c) => c.idList === list[0]!.id).sort((a, b) => a.pos - b.pos);
}

const cardWrites = (t: T) => t.fake.requests.filter((r) => r.method !== 'GET');

test('one run: a column named Nov 10 · 01:00, summary first, cards best first', async () => {
  const t = await setup();
  const out = await run(t.deps);
  assert.equal(out.state, 'ok');
  assert.equal(out.exitCode, 0);
  assert.equal(out.column, COLUMN);
  const cards = await columnCards(t, COLUMN);
  assert.ok(isRunSummaryTitle(cards[0]!.name));
  assert.match(cards[0]!.name, /· 3 new ·/);
  assert.deepEqual(cards.slice(1).map((c) => parseTitleScore(c.name)), [9, 7, 2]);
  assert.deepEqual(cards.slice(1).map((c) => parseJobKey(c.desc)), ['test:row-2', 'test:row-3', 'test:row-1']);
  assert.deepEqual(out.stats.cards, { created: 3, failed: 0 });
});

test('status card: written once, at the end, as ✅ … · scheduled · +3 cards on top of Runs', async () => {
  const posted: string[] = [];
  const t: T = await setup({
    onRequest: (method, path, init) => {
      if (method !== 'POST' || path !== '/cards') return;
      const card = JSON.parse(String(init!.body)) as { name: string; idList: string };
      if (card.idList === t.runsList) posted.push(card.name);
    },
  });
  const out = await run(t.deps);
  assert.deepEqual(posted, [`✅ ${COLUMN} · scheduled · +3 cards`]);
  const top = (await runCards(t))[0]!;
  assert.equal(top.name, posted[0]);
  assert.equal(parseStatusCard(top)?.state, 'ok');
  assert.equal(parseStatusCard(top)?.start.toISOString(), NOW.toISOString());
  assert.equal(out.statusUrl, top.shortUrl);
  assert.equal(out.report, top.desc);
  assert.match(top.desc, /Cards: 3 created · 0 failed/);
});

test('no card is ever changed: the only card update a run sends archives it', async () => {
  const puts: { path: string; body: unknown }[] = [];
  const t = await setup({
    onRequest: (method, path, init) => {
      if (method === 'PUT') puts.push({ path, body: JSON.parse(String(init?.body ?? '{}')) });
    },
  });
  const out = await run(t.deps);
  assert.equal(out.stats.archived.archived, 1050);
  const cardPuts = puts.filter((p) => p.path.startsWith('/cards/'));
  assert.equal(cardPuts.length, 1050);
  for (const p of cardPuts) assert.deepEqual(p.body, { closed: true }, p.path);
  assert.deepEqual(puts.filter((p) => !p.path.startsWith('/cards/')), []);
});

test('known keys get no card, from both key-line formats', async () => {
  // The sample's Applied list holds a migrated card with a `samjobs-key: sample:old-1` line.
  const t = await setup({ rows: [row(1), row(2), row(3), row(4, { key: 'sample:old-1' })] });
  t.fake.addCards(t.listId('To apply'), 1, () => ({ name: '9 · Row Company 2 — Content Editor 2', desc: 'Moved.\n\n---\ncareer-cards-key: test:row-2' }));
  const out = await run(t.deps);
  assert.equal(out.stats.known, 2);
  const cards = await columnCards(t, COLUMN);
  assert.deepEqual(cards.slice(1).map((c) => parseJobKey(c.desc)), ['test:row-3', 'test:row-1']);
  assert.deepEqual(t.fetched.sort(), ['test:row-1', 'test:row-3']);
});

test('running twice creates nothing twice', async () => {
  const t = await setup();
  await run(t.deps);
  const second = await run(t.deps);
  assert.equal(second.state, 'ok');
  assert.equal((await t.user.lists(t.boards.jobs, 'all')).filter((l) => l.name === COLUMN).length, 1);
  assert.equal((await runCards(t))[0]!.name, `✅ ${COLUMN} · scheduled · +0 cards`);
  const keys = (await t.user.allCards(t.boards.jobs)).map((c) => parseJobKey(c.desc)).filter((k) => k !== null);
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(second.stats.known, 3);
});

test('no scored jobs → no column', async () => {
  const t = await setup({ score: () => 'bad' });
  const out = await run(t.deps);
  assert.equal(out.state, 'ok');
  assert.equal(out.stats.scoreErrors, 3);
  assert.ok(!(await t.user.lists(t.boards.jobs, 'all')).some((l) => l.name === COLUMN));
  assert.ok(!t.fake.requests.some((r) => r.method === 'POST' && r.path === '/lists'));
  assert.equal((await runCards(t))[0]!.name, `✅ ${COLUMN} · scheduled · +0 cards`);
});

test("the archived run column's cards are archived; its summary card is not", async () => {
  const t = await setup();
  const old = t.listId(OLD_COLUMN);
  t.fake.addCards(old, 1, () => ({ name: 'ℹ️ Run · 5 new · 0 filtered · 0 deferred', desc: 'Summary.' }));
  const out = await run(t.deps);
  assert.deepEqual(out.stats.archived, { archived: 1050, failed: 0, left: 0 });
  const inOld = (await t.user.allCards(t.boards.jobs)).filter((c) => c.idList === old);
  assert.equal(inOld.filter((c) => !c.closed).length, 1);
  assert.ok(isRunSummaryTitle(inOld.find((c) => !c.closed)!.name));
});

test('config error: ❌ with one comment on the bad card, nothing scanned or written to Jobs', async () => {
  const t = await setup();
  t.fake.setCardDesc(t.settingsCard, 'no yaml');
  const out = await run(t.deps);
  assert.equal(out.state, 'failed');
  assert.equal(out.exitCode, 1);
  assert.equal((await runCards(t))[0]!.name, `❌ ${COLUMN} · scheduled · config error`);
  const comments = t.fake.commentsOn(t.settingsCard);
  assert.equal(comments.length, 1);
  assert.match(comments[0]!, new RegExp(`^career-cards: this card stopped the run of ${COLUMN}:\\n- no \`\`\`yaml block`));
  assert.equal(t.scans.length, 0);
  assert.ok(out.problems.some((p) => p.startsWith('System › Settings:')));
  const jobsLists = new Set((await t.user.lists(t.boards.jobs, 'all')).map((l) => l.id));
  const jobsCards = new Set((await t.user.allCards(t.boards.jobs)).map((c) => c.id));
  for (const w of cardWrites(t)) {
    const id = /^\/(?:cards|lists)\/([^/]+)/.exec(w.path)?.[1];
    assert.ok(!id || (!jobsLists.has(id) && !jobsCards.has(id)), `${w.method} ${w.path}`);
  }
  assert.ok(!t.fake.requests.some((r) => r.method === 'POST' && r.path === '/lists'));
});

test('board not private: ❌, nothing scanned', async () => {
  const t = await setup();
  t.fake.setBoardPermissionLevel(t.boards.jobs, 'org');
  const out = await run(t.deps);
  assert.equal(out.exitCode, 1);
  const top = (await runCards(t))[0]!;
  assert.equal(top.name, `❌ ${COLUMN} · scheduled · boards not private`);
  assert.match(top.desc, /Problems:\n- career-cards sample · Jobs: not private \(org\)/);
  assert.equal(t.scans.length, 0);
});

test('masking fails closed: no model call', async () => {
  const t = await setup();
  // "USER" is still in the masked text, inside the "[USER]" placeholder.
  t.fake.setCardDesc(t.detailsCard.id, `${t.detailsCard.desc}\nUSER`);
  const out = await run(t.deps);
  assert.equal(out.exitCode, 1);
  assert.equal((await runCards(t))[0]!.name, `❌ ${COLUMN} · scheduled · masking failed`);
  assert.equal(t.llm.requests.length, 0);
  assert.equal(t.scans.length, 0);
  assert.equal(t.fetched.length, 0);
});

test('no prompt carries a personal detail', async () => {
  const t = await setup();
  await run(t.deps);
  assert.ok(t.llm.requests.length >= 6, 'scoring and facts calls were made');
  const details = t.detailsCard.desc.split('\n').map((l) => l.replace(/^(?:address|link|email|phone):\s*/i, '').toLowerCase());
  assert.ok(details.length >= 5);
  for (const r of t.llm.requests) {
    const text = `${r.system}\n${r.user}`.toLowerCase();
    for (const d of details) assert.ok(!text.includes(d), `a prompt contains a personal detail (${details.indexOf(d)})`);
  }
  assert.ok(t.llm.requests.some((r) => r.user.includes('[USER]') || r.system.includes('[USER]')));
});

test('a crash writes one ❌ card, exits 1 and frees the lock', async () => {
  const t = await setup({ scan: async () => { throw new Error('scanner exploded\nsecond line'); } });
  const out = await run(t.deps);
  assert.equal(out.state, 'failed');
  assert.equal(out.exitCode, 1);
  const top = (await runCards(t))[0]!;
  assert.equal(top.name, `❌ ${COLUMN} · scheduled · scanner exploded`);
  assert.match(top.desc, /Error: scanner exploded\n/);
  assert.equal(parseStatusCard(top)?.state, 'failed');
  assert.deepEqual([t.lock.acquired, t.lock.released], [1, 1]);
});

test('a status card that cannot be written: exit 1, the lock is still freed', async () => {
  const t: T = await setup({
    onRequest: (method, path, init) => {
      if (method !== 'POST' || path !== '/cards') return;
      if ((JSON.parse(String(init!.body)) as { idList: string }).idList === t.runsList) t.fake.failNext('POST', /^\/cards$/, 400);
    },
  });
  const out = await run(t.deps);
  assert.equal(out.state, 'ok');
  assert.equal(out.exitCode, 1);
  assert.equal(out.statusUrl, null);
  assert.ok(t.sink.some((l) => l.startsWith('status card could not be written')));
  assert.deepEqual([t.lock.acquired, t.lock.released], [1, 1]);
});

test('quota stops scoring: scored jobs are carded, the rest left', async () => {
  const rows = Array.from({ length: 6 }, (_, i) => row(i + 1));
  const t = await setup({ rows, score: (k) => (k === 'test:row-1' || k === 'test:row-2' ? 8 : 'quota') });
  const out = await run(t.deps);
  assert.equal(out.state, 'ok');
  const s = out.stats;
  assert.ok(s.left > 0);
  assert.equal(s.scored, 2);
  assert.equal(s.scored + s.scoreErrors + s.left, 6);
  assert.deepEqual(s.cards, { created: 2, failed: 0 });
  assert.match((await runCards(t))[0]!.desc, new RegExp(`left: ${s.left}`));
});

test('cap lowers scoring_cap', async () => {
  const t = await setup();
  const out = await run(t.deps, { cap: 1 });
  assert.equal(out.stats.cards.created, 1);
  assert.equal(out.stats.scored, 1);
  // At cap 1, descriptions are fetched for 2 (twice the cap): one waits for the cap, one for its description.
  assert.equal(out.stats.deferred + out.stats.jd.deferred, 2);
  assert.equal((await columnCards(t, COLUMN)).length, 2);
});

test('a held lock: exit 3, nothing scanned, no Trello request at all', async () => {
  const t = await setup({ lock: 'held' });
  const before = t.fake.requests.length;
  const out = await run(t.deps);
  assert.equal(out.state, 'skipped');
  assert.equal(out.exitCode, 3);
  assert.equal(t.scans.length, 0);
  assert.equal(t.fake.requests.length, before);
  assert.equal(t.lock.released, 0);
  assert.ok(t.sink.some((l) => l.includes('skipped (another run in progress)')));
});

test('a lock that cannot be taken: ❌ card, exit 1, nothing scanned', async () => {
  const t = await setup({ lock: 'broken' });
  const out = await run(t.deps);
  assert.equal(out.state, 'failed');
  assert.equal(out.exitCode, 1);
  assert.equal(t.scans.length, 0);
  assert.equal((await runCards(t))[0]!.name, `❌ ${COLUMN} · scheduled · run lock failed`);
  assert.equal(t.lock.released, 0);
});

test('a secret in an error never reaches the status card or the log', async () => {
  const t = await setup({ scan: async () => { throw new Error('boom test-key-0000 trello-token-0000'); } });
  const out = await run(t.deps);
  const top = (await runCards(t))[0]!;
  for (const text of [top.name, top.desc, out.report, ...t.sink]) {
    assert.ok(!text.includes('test-key-0000') && !text.includes('trello-token-0000'), text);
  }
  assert.equal(top.name, `❌ ${COLUMN} · scheduled · boom *** ***`);
});

test('a provider echoing its key in a quota error never reaches the status card', async () => {
  const body = '{"error":{"message":"Quota exceeded for key test-key-0000: requests per day"}}';
  const quota = async () => ({ ok: false, status: 429, text: async () => body, json: async () => JSON.parse(body) });
  for (const stage of ['compile', 'scoring'] as const) {
    const t = await setup();
    t.deps.call = {
      retries: 0,
      // In the scoring case the compile call gets its normal reply.
      fetchImpl: async (url, init) => (stage === 'scoring' && String(init?.body).includes("You turn a job seeker's own notes") ? t.llm.fetchImpl(url, init) : quota()),
    };
    const out = await run(t.deps);
    if (stage === 'compile') assert.equal(out.stats.reading, null, 'the compile failed');
    else assert.ok(out.stats.aborted, 'scoring was aborted');
    const top = (await runCards(t))[0]!;
    for (const text of [top.name, top.desc, out.report, ...t.sink]) assert.ok(!text.includes('test-key-0000'), `${stage}: ${text}`);
  }
});

test('a source error clipped through a secret leaves no part of it', async () => {
  const t = await setup({
    scan: async () => ({ jobs: [row(1)], bySource: { test: 1 }, errors: [{ company: 'Acme', error: `${'z'.repeat(295)} trello-token-0000` }] }),
  });
  const out = await run(t.deps);
  const top = (await runCards(t))[0]!;
  for (const text of [top.desc, out.report]) assert.ok(!/z tre/.test(text), text);
});

test('a long crash message clipped through a secret leaves no part of it in the log', async () => {
  const t = await setup({ scan: async () => { throw new Error(`boom ${'w'.repeat(990)} trello-token-0000`); } });
  await run(t.deps);
  for (const text of t.sink) assert.ok(!/w tre/.test(text), text);
});

test('the scan and the description fetches share the run deadline', async () => {
  const t = await setup();
  let scanDeadline = 0;
  const jdDeadlines = new Set<number | undefined>();
  const scan = t.deps.scan;
  t.deps.scan = (plan, o) => { scanDeadline = o.deadline; return scan(plan, o); };
  t.deps.fetchJd = async (_j, o) => { jdDeadlines.add(o?.deadline); return { jd: JD, meta: {} }; };
  const before = Date.now();
  await run(t.deps, { budgetMs: 20 * 60_000 });
  const expected = before + 15 * 60_000;
  assert.ok(Math.abs(scanDeadline - expected) < 5_000, `scan deadline ${scanDeadline - before} ms after start`);
  assert.deepEqual([...jdDeadlines], [scanDeadline]);
});

test('run_minutes in Settings sets the budget (deadline = t0 + run_minutes - 5 min margin)', async () => {
  const t = await setup();
  t.fake.setCardDesc(t.settingsCard,
    '```yaml\ntimezone: Europe/Berlin\nproviders: [claude, gemini]\nallowed_members: [samplebot]\nbot_keyword: /bot\nmin_score: 0\nrun_minutes: 70\n```');
  let scanDeadline = 0;
  const scan = t.deps.scan;
  t.deps.scan = (plan, o) => { scanDeadline = o.deadline; return scan(plan, o); };
  const t0 = Date.now();
  await run(t.deps);
  // budget = 70 min; scoring margin = 5 min; deadline = t0 + 65 min
  assert.ok(Math.abs(scanDeadline - (t0 + 65 * 60_000)) < 5_000, `deadline should use run_minutes=70 budget`);
});

test('opts.budgetMs (from RUN_BUDGET_MIN) wins over run_minutes in Settings', async () => {
  const t = await setup();
  t.fake.setCardDesc(t.settingsCard,
    '```yaml\ntimezone: Europe/Berlin\nproviders: [claude, gemini]\nallowed_members: [samplebot]\nbot_keyword: /bot\nmin_score: 0\nrun_minutes: 70\n```');
  let scanDeadline = 0;
  const scan = t.deps.scan;
  t.deps.scan = (plan, o) => { scanDeadline = o.deadline; return scan(plan, o); };
  const t0 = Date.now();
  await run(t.deps, { budgetMs: 20 * 60_000 });
  // opts.budgetMs = 20 min should win over run_minutes = 70
  assert.ok(Math.abs(scanDeadline - (t0 + 15 * 60_000)) < 5_000, `budgetMs should override run_minutes`);
});

test('a Sources Drop typo is a warning on a ✅ card', async () => {
  const t = await setup({ defaults: { portals: {}, extra: {} } });
  const out = await run(t.deps);
  assert.equal(out.state, 'ok');
  const top = (await runCards(t))[0]!;
  assert.equal(top.name, `✅ ${COLUMN} · scheduled · +3 cards · ⚠️ 1 warnings`);
  assert.match(top.desc, /Warnings:\n- Sources › Drop: "Old Example AG" matches no default source/);
});

test('a failed career-ops scan is a short warning on a ✅ card', async () => {
  const tail = 'x'.repeat(1990);
  const t = await setup({
    scan: async () => ({ jobs: [row(1)], bySource: { test: 1 }, errors: [{ company: 'career-ops', error: `scan failed (exit 1)\n${tail}` }] }),
  });
  const out = await run(t.deps);
  assert.equal(out.state, 'ok');
  const top = (await runCards(t))[0]!;
  assert.equal(top.name, `✅ ${COLUMN} · scheduled · +1 cards · ⚠️ 1 warnings`);
  assert.match(top.desc, /career-ops: scan failed \(exit 1\)\n/);
  assert.ok(!top.desc.includes('x'.repeat(300)));
});

test('preferences feed shadow penalties, never the score', async () => {
  const t = await setup({ facts: (k) => (k === 'test:row-2' ? { german: { level: 'c1', spoken_heavy: null, evidence: 'C1' } } : {}) });
  const out = await run(t.deps);
  assert.equal(out.stats.shadow.jobs, 1);
  assert.equal(out.stats.shadow.points, 3);
  assert.equal(parseTitleScore((await columnCards(t, COLUMN))[1]!.name), 9);
});

test('a run column that cannot be created is a warning; the run still archives', async () => {
  const t = await setup();
  t.fake.failNext('POST', /^\/lists$/, 400);
  const out = await run(t.deps);
  assert.equal(out.state, 'ok');
  assert.deepEqual(out.stats.cards, { created: 0, failed: 3 });
  assert.equal(out.stats.archived.archived, 1050);
  assert.equal((await runCards(t))[0]!.name, `✅ ${COLUMN} · scheduled · +0 cards · ⚠️ 1 warnings`);
});

test('dry run: no write request at all', async () => {
  const t = await setup({ rows: [row(1), row(2), row(3), row(4, { title: 'Senior Editor' })] });
  const before = t.fake.requests.length;
  const out = await runOnce(t.deps, { trigger: 'manual', dryRun: true });
  assert.equal(out.state, 'ok');
  assert.equal(out.exitCode, 0);
  assert.equal(out.statusUrl, null);
  assert.deepEqual(t.fake.requests.slice(before).filter((r) => r.method !== 'GET'), []);
  assert.equal(t.fetched.length, 0);
  // Only the compile call: a dry run previews the filters the cards make.
  assert.equal(t.llm.requests.length, 1);
  assert.equal(t.lock.acquired, 0);
  assert.match(out.report, /Scanned: 4 · Known: 0 · Fresh: 4 · Rejected pre: 1/);
  assert.match(out.report, /Would describe and score: up to 3 of the 3 jobs/);
  assert.match(out.report, /Would archive: 1050 cards/);
});

test('compiled cards: search terms, place rule with its evidence, the reading in the log, the rubric in the scorer', async () => {
  const defaults: Defaults = { ...DEFAULTS, portals: { ...DEFAULTS.portals, job_boards: [{ name: 'BA', provider: 'arbeitsagentur' }] } };
  const t = await setup({ defaults, rows: [row(1), row(2), row(3), row(4, { location: 'Zürich, Switzerland' })] });
  const out = await run(t.deps);
  assert.equal(out.state, 'ok');
  const plan = t.scans[0] as { portals: { job_boards: { arbeitsagentur: { keywords: string[] } }[] } };
  assert.deepEqual(plan.portals.job_boards[0]!.arbeitsagentur.keywords, SAMPLE_COMPILED.profiles[0]!.search_terms);
  assert.equal(out.stats.rules['PLACE_NOT_KEPT'], 1);
  assert.equal(out.stats.ruleExamples['PLACE_NOT_KEPT']!['Zürich, Switzerland'], 1);
  assert.ok(t.sink.some((l) => l.includes('reading: **Where & how I work**')), t.sink.join('\n'));
  assert.ok(out.stats.reading?.some((r) => r.card === 'Where & how I work'));
  const scoring = t.llm.requests.filter((r) => r.system.startsWith('You score job postings'));
  assert.ok(scoring.length >= 3);
  const dream = SAMPLE_PROFILES.lists.find((l) => l.name === 'Content editor')!.cards.find((c) => c.name === 'My dream job')!.desc;
  for (const r of scoring) {
    assert.match(r.system, /### Example roles/);
    assert.ok(r.system.includes(dream), 'the dream-job text is in the rubric');
  }
  const details = t.detailsCard.desc.split('\n').map((l) => l.replace(/^(?:address|link|email|phone):\s*/i, '').toLowerCase());
  for (const r of t.llm.requests) {
    const text = `${r.system}\n${r.user}`.toLowerCase();
    for (const d of details) assert.ok(!text.includes(d), `a prompt contains a personal detail (${details.indexOf(d)})`);
  }
});

test('a compile reply with model problems: run continues, warning on the ✅ card, scan called', async () => {
  const t = await setup({ compile: () => ({ ...SAMPLE_COMPILED, problems: [{ card: 'Content editor › My dream job', reason: 'says nothing usable' }] }) });
  const out = await run(t.deps);
  assert.equal(out.state, 'ok');
  const top = (await runCards(t))[0]!;
  assert.match(top.name, /⚠️ 1 warnings/);
  assert.match(top.desc, /Content editor › My dream job: says nothing usable/);
  assert.equal(t.scans.length, 1);
});

test('the model failing three times: ❌ could not read your cards, nothing scanned', async () => {
  const t = await setup({ compile: () => 'bad' });
  const out = await run(t.deps);
  assert.equal(out.state, 'failed');
  assert.equal((await runCards(t))[0]!.name, `❌ ${COLUMN} · scheduled · could not read your cards`);
  assert.equal(t.llm.requests.length, 3);
  assert.equal(t.scans.length, 0);
});

test('a starter Profiles board: config error, one problem per unfilled card, no model call', async () => {
  const t = await setup();
  for (const l of await t.user.lists(t.boards.profiles, 'open')) await t.user.setListClosed(l.id, true);
  await seedLayout(t.fake, starterProfiles(), { board: t.boards.profiles });
  const out = await run(t.deps);
  assert.equal(out.state, 'failed');
  assert.equal((await runCards(t))[0]!.name, `❌ ${COLUMN} · scheduled · config error`);
  const unfilled = out.problems.filter((p) => p.includes('is not filled in'));
  // Every required card but Active, which the template fills with "yes".
  assert.equal(unfilled.length, 4 + 3 + 3 + 2, out.problems.join('\n'));
  assert.equal(t.llm.requests.length, 0);
  assert.equal(t.scans.length, 0);
});

test('Settings with locations: config error naming the key', async () => {
  const t = await setup();
  t.fake.setCardDesc(t.settingsCard, '```yaml\nproviders: [gemini]\nlocations: []\n```');
  const out = await run(t.deps);
  assert.equal(out.state, 'failed');
  assert.ok(out.problems.some((p) => p.startsWith('System › Settings:') && p.includes("'locations'")), out.problems.join('\n'));
  assert.equal(t.llm.requests.length, 0);
});

test('dry run without a provider key stops like a real run', async () => {
  const t = await setup();
  t.deps.env = { TRELLO_TOKEN: 'trello-token-0000' };
  const out = await runOnce(t.deps, { trigger: 'manual', dryRun: true });
  assert.equal(out.state, 'failed');
  assert.match(out.report, /no scoring provider/);
  assert.equal(t.scans.length, 0);
});

test('stats.models and stats.tokens include the compile call', async () => {
  const t = await setup();
  const out = await run(t.deps);
  assert.equal(out.state, 'ok');
  const totalKeys = Object.keys(out.stats.models);
  assert.ok(totalKeys.length > 0, 'stats.models must not be empty after a run with compile');
  // fakeLlm returns total_tokens=10 per call; scoring adds more tokens.
  assert.ok(out.stats.tokens >= 10, `stats.tokens ${out.stats.tokens} should include compile tokens`);
  const totalCalls = Object.values(out.stats.models).reduce((a, b) => a + b, 0);
  assert.ok(totalCalls >= 4, `expected at least 4 model calls (3 scoring + 1 compile), got ${totalCalls}`);
});

test('compile failed (code-detected): stats.models and stats.tokens counted from the compile reply', async () => {
  // THIN has fewer than 3 examples — code-detected unusable. All 3 attempts fail → CompileFailed.
  const THIN_COMPILE = { ...SAMPLE_COMPILED, profiles: [{ ...SAMPLE_COMPILED.profiles[0]!, examples: SAMPLE_COMPILED.profiles[0]!.examples.slice(0, 1) }] };
  const t = await setup({ compile: () => THIN_COMPILE });
  const out = await run(t.deps);
  assert.equal(out.state, 'failed');
  assert.equal((await runCards(t))[0]!.name, `❌ ${COLUMN} · scheduled · cards not usable`);
  // The model WAS called (3 times); model and tokens should be counted in stats.
  assert.ok(Object.keys(out.stats.models).length > 0, `stats.models should be set on a compile-failed run, got ${JSON.stringify(out.stats.models)}`);
  assert.ok(out.stats.tokens > 0, `stats.tokens should be > 0 on a compile-failed run, got ${out.stats.tokens}`);
});

test('min_score default (4): Settings without min_score drops a low-scoring job, counted in SCORE_BELOW_MIN', async () => {
  const t = await setup({ rows: [row(1), row(2)], score: (k) => (k === 'test:row-1' ? 2 : 8) });
  // Override Settings to omit min_score so the schema default of 4 applies.
  t.fake.setCardDesc(t.settingsCard, '```yaml\ntimezone: Europe/Berlin\nproviders: [claude, gemini]\nallowed_members: [samplebot]\nbot_keyword: /bot\n```');
  const out = await run(t.deps);
  assert.equal(out.state, 'ok');
  assert.equal(out.stats.rules['SCORE_BELOW_MIN'], 1, 'low-scoring job must be counted in SCORE_BELOW_MIN');
  assert.equal(out.stats.scored, 1, 'only one card should be scored (above min)');
  const cards = await columnCards(t, COLUMN);
  assert.equal(cards.length - 1, 1, 'only one job card in the column (plus summary)');
});

test('below-min job: card written to Irrelevant with refilter marker comment, counted in scoreBelowMin', async () => {
  // row-1 scores 2 (below default min_score 4); row-2 scores 8
  const t = await setup({ rows: [row(1), row(2)], score: (k) => (k === 'test:row-1' ? 2 : 8) });
  t.fake.setCardDesc(t.settingsCard, '```yaml\ntimezone: Europe/Berlin\nproviders: [claude, gemini]\nallowed_members: [samplebot]\nbot_keyword: /bot\n```');
  const out = await run(t.deps);
  assert.equal(out.state, 'ok');
  assert.equal(out.stats.scoreBelowMin, 1, 'one below-min job written');
  assert.deepEqual(out.stats.belowMin, { created: 1, failed: 0 }, 'belowMin write outcome');
  assert.equal(out.stats.rejectedPost, 0, 'below-min does not count as rejectedPost');
  // Irrelevant list is created by ensureJobLists and contains the below-min card
  const irrelevantCards = await columnCards(t, 'Irrelevant');
  assert.equal(irrelevantCards.length, 1, 'one below-min card in Irrelevant');
  const belowCard = irrelevantCards[0]!;
  // Key must be in the card desc for dedup
  assert.ok(parseJobKey(belowCard.desc) !== null, 'below-min card has parseable career-cards-key');
  assert.equal(parseJobKey(belowCard.desc), 'test:row-1');
  // Comment with refilter marker
  const comments = t.fake.commentsOn(belowCard.id);
  assert.equal(comments.length, 1, 'one comment on the below-min card');
  assert.ok(comments[0]!.includes('SCORE_BELOW_MIN'), 'comment includes SCORE_BELOW_MIN');
  assert.ok(comments[0]!.includes('2/10'), 'comment includes the score');
  assert.ok(comments[0]!.includes('\n[‌](https://career-cards.invalid/refilter/'), 'comment has invisible machine link');
});

test('below-min marker comment: retried once; if first attempt fails and second succeeds, card is counted', async () => {
  const t = await setup({ rows: [row(1)], score: () => 2 });
  t.fake.setCardDesc(t.settingsCard, '```yaml\ntimezone: Europe/Berlin\nproviders: [claude, gemini]\nallowed_members: [samplebot]\nbot_keyword: /bot\n```');
  // Fail the first comment POST to any card's actions/comments endpoint, succeed on retry.
  t.fake.failNext('POST', /\/actions\/comments$/, 500, 1);
  const out = await run(t.deps);
  assert.equal(out.state, 'ok');
  assert.equal(out.stats.scoreBelowMin, 1, 'card counted after retry succeeds');
  assert.deepEqual(out.stats.belowMin, { created: 1, failed: 0 });
  const irrelevantCards = await columnCards(t, 'Irrelevant');
  assert.equal(irrelevantCards.length, 1, 'card is in Irrelevant');
  assert.ok(t.fake.commentsOn(irrelevantCards[0]!.id).length === 1, 'comment written on retry');
  assert.ok(out.stats.warnings.every((w) => !w.includes('comment failed')), 'no warning when retry succeeds');
});

test('below-min marker comment: both attempts fail → card stays open in Irrelevant, warning names it, key known on second run', async () => {
  const t = await setup({ rows: [row(1)], score: () => 2 });
  t.fake.setCardDesc(t.settingsCard, '```yaml\ntimezone: Europe/Berlin\nproviders: [claude, gemini]\nallowed_members: [samplebot]\nbot_keyword: /bot\n```');
  // Fail both comment POST attempts.
  t.fake.failNext('POST', /\/actions\/comments$/, 500, 2);
  const out = await run(t.deps);
  assert.equal(out.state, 'ok');
  assert.equal(out.stats.scoreBelowMin, 0, 'unmarked card not counted in below-min written');
  assert.deepEqual(out.stats.belowMin, { created: 0, failed: 1 });
  // The card stays open in Irrelevant (not archived), so the user can see it.
  const openIrrelevant = await columnCards(t, 'Irrelevant');
  assert.equal(openIrrelevant.length, 1, 'card stays open in Irrelevant — not archived');
  // Warning names the card (title + link).
  const warn = out.stats.warnings.find((w) => w.includes('without refilter marker'));
  assert.ok(warn, 'warning pushed for unmarked card');
  assert.ok(warn!.includes(openIrrelevant[0]!.name), 'warning names the card');
  // Second run: key is known (card is still in Irrelevant with the job key in desc).
  const out2 = await run(t.deps);
  assert.equal(out2.stats.scoreBelowMin, 0, 'key is known in second run — job not re-scored');
  assert.ok(out2.stats.known >= 1, 'row-1 counted as known in second run');
});

test('below-min cards skipped when ensureJobLists fails; warning and failed count recorded', async () => {
  const t = await setup({ rows: [row(1), row(2)], score: (k) => (k === 'test:row-1' ? 2 : 8) });
  t.fake.setCardDesc(t.settingsCard, '```yaml\ntimezone: Europe/Berlin\nproviders: [claude, gemini]\nallowed_members: [samplebot]\nbot_keyword: /bot\n```');
  // Fail the POST that creates lists (ensureJobLists calls POST /boards/{id}/lists)
  t.fake.failNext('POST', /\/lists$/, 500, 1);
  const out = await run(t.deps);
  assert.equal(out.state, 'ok');
  assert.equal(out.stats.scoreBelowMin, 0, 'no below-min cards counted when ensureJobLists fails');
  assert.equal(out.stats.belowMin.failed, 1, 'one failure recorded');
  assert.ok(out.stats.warnings.some((w) => w.includes('below-min')), 'warning pushed for below-min skip');
  // The above-min card is still written
  const runCards = await columnCards(t, COLUMN);
  assert.ok(runCards.some((c) => !isRunSummaryTitle(c.name)), 'above-min job card is still written');
});

test('below-min cards skipped when run column creation fails; warning and failed count recorded', async () => {
  const t = await setup({ rows: [row(1), row(2)], score: (k) => (k === 'test:row-1' ? 2 : 8) });
  t.fake.setCardDesc(t.settingsCard, '```yaml\ntimezone: Europe/Berlin\nproviders: [claude, gemini]\nallowed_members: [samplebot]\nbot_keyword: /bot\n```');
  // Pre-seed the Irrelevant list so ensureJobLists finds it and skips the POST.
  // The only POST /lists that follows is writeRunColumn creating the run column → fail it.
  t.fake.addListToBoard(t.boards.jobs, 'Irrelevant');
  t.fake.failNext('POST', /\/lists$/, 500, 1);
  const out = await run(t.deps);
  // Run column fails → onBeforeSummary never runs → below-min cards not written
  assert.equal(out.stats.scoreBelowMin, 0, 'no below-min cards when run column fails');
  assert.equal(out.stats.belowMin.failed, 1, 'one failure recorded');
  assert.ok(out.stats.warnings.some((w) => w.includes('below-min') && w.includes('column')), 'warning mentions column failure');
});

test('below-min card: second run treats key as known and skips it', async () => {
  // row-1 always scores 2 (below min_score 4)
  const t = await setup({ rows: [row(1), row(2)], score: (k) => (k === 'test:row-1' ? 2 : 8) });
  t.fake.setCardDesc(t.settingsCard, '```yaml\ntimezone: Europe/Berlin\nproviders: [claude, gemini]\nallowed_members: [samplebot]\nbot_keyword: /bot\n```');
  // First run: creates below-min card in Irrelevant
  const out1 = await run(t.deps);
  assert.equal(out1.state, 'ok');
  assert.equal(out1.stats.scoreBelowMin, 1);
  // Second run: same rows; row-1 key is now known (in Irrelevant), so it should be skipped
  const out2 = await run(t.deps);
  assert.equal(out2.state, 'ok');
  assert.equal(out2.stats.scoreBelowMin, 0, 'below-min job is known in second run');
  assert.ok(out2.stats.known >= 1, 'row-1 at least counted as known in second run');
  const irrelevantCards = await columnCards(t, 'Irrelevant');
  assert.equal(irrelevantCards.length, 1, 'still only one card in Irrelevant after second run');
});

test('below-min only: run column still created for the summary card, summaryTitle includes below min', async () => {
  // All jobs score below min
  const t = await setup({ rows: [row(1)], score: () => 1 });
  t.fake.setCardDesc(t.settingsCard, '```yaml\ntimezone: Europe/Berlin\nproviders: [claude, gemini]\nallowed_members: [samplebot]\nbot_keyword: /bot\n```');
  const out = await run(t.deps);
  assert.equal(out.state, 'ok');
  assert.equal(out.stats.scoreBelowMin, 1);
  assert.equal(out.stats.scored, 0);
  // Run column still created (createIfEmpty)
  const cards = await columnCards(t, COLUMN);
  assert.ok(cards.length >= 1, 'run column created even when only below-min jobs');
  assert.ok(cards.some((c) => isRunSummaryTitle(c.name)), 'summary card in run column');
  // Summary title includes below min
  const summary = cards.find((c) => isRunSummaryTitle(c.name));
  assert.ok(summary!.name.includes('1 below min'), 'summary title shows below min count');
  // Irrelevant list has the card
  const irrelevantCards = await columnCards(t, 'Irrelevant');
  assert.equal(irrelevantCards.length, 1, 'one below-min card in Irrelevant');
});

test('a card written by run-once round-trips through parseJobTrace with a non-empty profile and score', async () => {
  const t = await setup({ rows: [row(2)] });
  const out = await run(t.deps);
  assert.equal(out.state, 'ok');
  const cards = await columnCards(t, COLUMN);
  const jobCard = cards.find((c) => !isRunSummaryTitle(c.name));
  assert.ok(jobCard, 'must have at least one job card');
  const trace = parseJobTrace(jobCard!.desc);
  assert.ok(trace !== null, 'parseJobTrace must return a non-null trace');
  assert.ok(trace!.profile.length > 0, 'trace.profile must be non-empty');
  assert.ok(trace!.score >= 0 && trace!.score <= 10, 'trace.score must be in 0-10');
  assert.ok(trace!.min >= 0, 'trace.min must be non-negative');
});

test('nightly run: refresh runs after column write; its counts appear on the status card', async () => {
  const t = await setup({ rows: [row(1), row(2), row(3)] });

  // Inject a fake refreshCheck that closes one card
  let checkCount = 0;
  const checkedIds: string[] = [];
  const closedCardKey = 'test:row-1';
  t.deps.refreshCheck = async (card: TCard) => {
    checkCount++;
    checkedIds.push(card.id);
    // Close the card with key test:row-1
    if (card.desc.includes(closedCardKey)) return { verdict: 'closed' as const };
    return { verdict: 'open' as const };
  };

  const out = await run(t.deps);
  assert.equal(out.state, 'ok');

  // Refresh ran and produced counts
  assert.ok(out.stats.refresh !== null, 'refresh stats should be set');
  assert.equal(out.stats.refresh!.moved, 1, 'one card moved to Closed');
  assert.equal(out.stats.refresh!.checked, checkCount, 'checked count matches');

  // The status card description includes the refresh line
  const statusCards = await runCards(t);
  const statusDesc = statusCards[0]!.desc;
  assert.ok(statusDesc.includes('Refresh:'), `expected Refresh line in status card, got: ${statusDesc.slice(0, 300)}`);
  assert.ok(statusDesc.includes('1 moved'), `expected 1 moved in Refresh line, got: ${statusDesc.slice(0, 300)}`);
});

test('nightly run: refresh deadline respects both REFRESH_SHARE and the archive-margin bounds', async () => {
  const t = await setup({ rows: [row(1)] });

  const capturedDeadlines: number[] = [];
  t.deps.onRefreshDeadline = (d) => capturedDeadlines.push(d);
  t.deps.refreshCheck = async () => ({ verdict: 'open' as const });

  const t0 = Date.now();
  const budgetMs = 300_000; // 5 minutes
  const out = await runOnce(t.deps, { trigger: 'scheduled', dryRun: false, budgetMs });
  assert.equal(out.state, 'ok');
  assert.equal(capturedDeadlines.length, 1, 'deadline callback called once');

  const deadline = capturedDeadlines[0]!;
  const tolerance = 2_000; // 2 s for processing time between t0 and the deadline calculation
  // Bound 1: at most REFRESH_SHARE of the total budget from t0
  assert.ok(deadline <= t0 + budgetMs * REFRESH_SHARE + tolerance, `deadline ${deadline} exceeds bound 1 (${t0 + budgetMs * REFRESH_SHARE})`);
  // Bound 2: leaves room for archiving (ARCHIVE_MARGIN_MS + REFRESH_RESERVE_MS before the end of the budget)
  assert.ok(deadline <= t0 + budgetMs - ARCHIVE_MARGIN_MS - REFRESH_RESERVE_MS + tolerance, `deadline ${deadline} exceeds bound 2`);
});

test('nightly run: refresh deadline is capped by archive-margin bound when budget is very small', async () => {
  const t = await setup({ rows: [row(1)] });

  const capturedDeadlines: number[] = [];
  t.deps.onRefreshDeadline = (d) => capturedDeadlines.push(d);
  t.deps.refreshCheck = async () => ({ verdict: 'open' as const });

  // With a small budget, bound 2 (t0 + budgetMs - margins) is tighter than bound 1 (t0 + 20% of budget)
  // ARCHIVE_MARGIN_MS=60s, REFRESH_RESERVE_MS=95s → combined margin=155s
  // e.g. budgetMs=300_000 → bound1=60,000, bound2=145,000; bound1 wins
  // e.g. budgetMs=80_000  → bound1=16,000, bound2=-75,000; bound2 wins (refresh deadline already past)
  const t0 = Date.now();
  const budgetMs = 80_000; // bound 2 is tighter
  const out = await runOnce(t.deps, { trigger: 'scheduled', dryRun: false, budgetMs });
  assert.equal(out.state, 'ok');
  assert.equal(capturedDeadlines.length, 1, 'deadline callback called once');

  const deadline = capturedDeadlines[0]!;
  const tolerance = 2_000;
  const bound2 = t0 + budgetMs - ARCHIVE_MARGIN_MS - REFRESH_RESERVE_MS;
  assert.ok(deadline <= bound2 + tolerance, `deadline ${deadline} should respect archive bound ${bound2}`);
});

test('nightly run: a refresh error becomes a warning on the status card; archiving still runs', async () => {
  const t = await setup({ rows: [row(1)] });

  // refreshBoardFn throws a non-guard error (simulates board API failure)
  t.deps.refreshBoardFn = async () => { throw new Error('simulated network failure'); };

  const out = await run(t.deps);
  assert.equal(out.state, 'ok', 'run does not fail on a refresh error');

  // Warning appears on the status card
  const statusCards = await runCards(t);
  const desc = statusCards[0]!.desc;
  assert.ok(desc.includes('refresh failed'), `expected refresh warning in status card, got: ${desc.slice(0, 400)}`);

  // stats.refresh is null (not populated on failure)
  assert.equal(out.stats.refresh, null, 'refresh stats not set when refresh throws');
});
