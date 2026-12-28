import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { describedRejection, isoDateIn, processJobs } from '../../src/run/process.ts';
import { summaryTitle } from '../../src/run/column.ts';
import type { ProcessDeps, ProcessOpts } from '../../src/run/process.ts';
import { compiledFilter } from '../../src/compile/filter.ts';
import type { Compiled } from '../../src/compile/schema.ts';
import { emptyStats } from '../../src/run/stats.ts';
import type { RunStats } from '../../src/run/stats.ts';
import { buildScoreContext } from '../../src/privacy.ts';
import { llmConfig } from '../../src/pipeline/llm.ts';
import type { FetchJdResult } from '../../src/pipeline/jd.ts';
import type { ParsedFacts } from '../../src/pipeline/facts.ts';
import type { Preferences } from '../../src/pipeline/prefs.ts';
import type { Job } from '../../src/pipeline/keys.ts';
import { fakeLlm, fakeLlmEnv } from '../support/fake-llm.ts';

const compiled: Compiled = {
  places: { anywhere: true, keep: [], drop: [] },
  employment: { keep: [], remote_only: [] },
  linkedin_locations: [],
  company_exclude: [], text_exclude: ['night shifts'], languages: {}, years_experience: null,
  profiles: [{ name: 'Events', search_terms: ['event manager'], title_include: [], title_exclude: ['senior'], examples: [] }],
  unused: [], problems: [],
};
const filter = compiledFilter(compiled, ['Events']);
const profile = { rubric: 'Robin Testperson wants event work.' };

const job = (n: number, o: Partial<Job> = {}): Job =>
  ({ key: `url:job${n}`, url: `https://jobs.example/${n}`, company: `Company ${n}`, title: `Event Manager ${n}`, location: 'Berlin', ...o });
const jobs = (n: number, o: (i: number) => Partial<Job> = () => ({})): Job[] => Array.from({ length: n }, (_, i) => job(i, o(i)));

const JD = 'We plan events. '.repeat(20);

type Setup = {
  score?: (key: string) => number | 'quota' | 'bad';
  facts?: (key: string) => Partial<ParsedFacts> | 'quota';
  preferences?: Preferences;
  jd?: (key: string) => FetchJdResult | null;
  opts?: Partial<ProcessOpts>;
  fetchJd?: ProcessDeps['fetchJd'];
};

async function run(input: Job[], s: Setup = {}, known = new Set<string>()) {
  const llm = fakeLlm({ score: s.score ?? (() => 5), ...(s.facts ? { facts: s.facts } : {}) });
  const ctx = buildScoreContext({
    user: { sharedCv: 'CV of Robin Testperson', personalDetails: ['Robin Testperson'] }, profile,
    llm: llmConfig(fakeLlmEnv, { providers: ['gemini'] }), translateTitle: false,
  });
  const fetched: string[] = [];
  const logs: string[] = [];
  const deps: ProcessDeps = {
    fetchJd: async (j, o) => {
      fetched.push(j.key);
      if (s.fetchJd) return s.fetchJd(j, o);
      return s.jd ? s.jd(j.key) : { jd: JD, meta: {} };
    },
    ctx, extractor: 'Extract facts as JSON.', call: { fetchImpl: llm.fetchImpl, retries: 0 }, log: (m) => logs.push(m),
    ...(s.preferences ? { preferences: s.preferences } : {}),
  };
  const stats: RunStats = emptyStats();
  const { scored, belowMin } = await processJobs(input, known, filter, deps,
    { cap: 150, deadline: Infinity, today: '2026-11-10', dryRun: false, ...s.opts }, stats);
  return { result: scored, belowMin, stats, fetched, requests: llm.requests, logs };
}

describe('processJobs', () => {
  it('known keys are skipped and counted', async () => {
    const { result, stats, fetched } = await run(jobs(3), {}, new Set(['url:job0', 'url:job2']));
    assert.equal(stats.known, 2);
    assert.equal(stats.fresh, 1);
    assert.deepEqual(fetched, ['url:job1']);
    assert.deepEqual(result.map((r) => r.key), ['url:job1']);
  });

  it('pre-filter rejections are counted by rule', async () => {
    const { result, stats, fetched } = await run(jobs(4, (i) => (i < 2 ? { title: `Senior Planner ${i}` } : {})));
    assert.equal(stats.rejectedPre, 2);
    assert.equal(stats.rules.TITLE_EXCLUDED, 2);
    assert.deepEqual(stats.ruleExamples.TITLE_EXCLUDED, Object.assign(Object.create(null), { Senior: 2 }));
    assert.deepEqual(fetched, ['url:job2', 'url:job3']);
    assert.equal(result.length, 2);
  });

  it('rule examples: 200 distinct ones per rule, the rest counted under …', async () => {
    const only: Compiled = { ...compiled, places: { anywhere: false, keep: ['Berlin'], drop: [] } };
    const input = jobs(203, (i) => ({ location: `Town ${i}` }));
    const stats: RunStats = emptyStats();
    await processJobs(input, new Set(), compiledFilter(only, ['Events']), {
      fetchJd: async () => null, ctx: null, extractor: '', log: () => {},
    }, { cap: 150, deadline: Infinity, today: '2026-11-10', dryRun: true }, stats);
    const ex = stats.ruleExamples.PLACE_NOT_KEPT!;
    assert.equal(Object.keys(ex).length, 201);
    assert.equal(ex['Town 0'], 1);
    assert.equal(ex['…'], 3);
  });

  it('rule examples: a title like __proto__ is an ordinary key', async () => {
    const { stats } = await run([job(0, { title: 'Senior __proto__' }), job(1, { title: '__proto__' })]);
    assert.equal(stats.ruleExamples.TITLE_EXCLUDED!['Senior'], 1);
    const only: Compiled = { ...compiled, profiles: [{ ...compiled.profiles[0]!, title_include: ['planner'] }] };
    const s2: RunStats = emptyStats();
    await processJobs([job(2, { title: '__proto__' })], new Set(), compiledFilter(only, ['Events']), {
      fetchJd: async () => null, ctx: null, extractor: '', log: () => {},
    }, { cap: 150, deadline: Infinity, today: '2026-11-10', dryRun: true }, s2);
    assert.equal(s2.ruleExamples.TITLE_NOT_INCLUDED!['__proto__'], 1);
  });

  it('a missing JD is neither carded nor rejected', async () => {
    const { result, stats } = await run(jobs(2), { jd: (k) => (k === 'url:job0' ? null : { jd: JD, meta: {} }) });
    assert.equal(stats.jd.missing, 1);
    assert.equal(stats.jd.fetched, 1);
    assert.equal(stats.rejectedPost, 0);
    assert.deepEqual(result.map((r) => r.key), ['url:job1']);
  });

  it('a JD fetch that throws counts as missing', async () => {
    const { result, stats } = await run(jobs(1), { jd: () => { throw new Error('boom'); } });
    assert.equal(stats.jd.missing, 1);
    assert.deepEqual(result, []);
  });

  it('post-filter sees the JD', async () => {
    const { result, stats } = await run(jobs(2), {
      jd: (k) => ({ jd: k === 'url:job0' ? `${JD} Includes night shifts.` : JD, meta: {} }),
    });
    assert.equal(stats.rejectedPost, 1);
    assert.equal(stats.rules.TEXT_EXCLUDED, 1);
    assert.deepEqual(result.map((r) => r.key), ['url:job1']);
  });

  it('an expired deadline is rejected as EXPIRED; same day is kept', async () => {
    const { result, stats, logs } = await run(jobs(2), {
      jd: (k) => ({ jd: JD, meta: { deadline: k === 'url:job0' ? '2026-11-09' : '2026-11-10' } }),
    });
    assert.equal(stats.rejectedPost, 1);
    assert.equal(stats.rules.EXPIRED, 1);
    assert.ok(logs.some((l) => l.includes('EXPIRED: "deadline 2026-11-09"')));
    assert.deepEqual(result.map((r) => r.key), ['url:job1']);
    assert.equal(result[0]!.deadline, '2026-11-10');
  });

  it('cap: 5 ready, cap 3 → 3 scored, deferred 2', async () => {
    const { result, stats } = await run(jobs(5), { opts: { cap: 3 } });
    assert.equal(stats.scored, 3);
    assert.equal(stats.deferred, 2);
    assert.equal(result.length, 3);
  });

  it('newest posted are scored first', async () => {
    const posted = ['2026-11-01', 'last week', '2026-11-09', undefined, '2026-11-05'];
    const { result } = await run(jobs(5, (i) => (posted[i] ? { posted: posted[i] } : {})), { opts: { cap: 3 } });
    assert.deepEqual(result.map((r) => r.key).sort(), ['url:job0', 'url:job2', 'url:job4']);
  });

  it('JD fetches beyond maxFetch and maxLinkedinJd are deferred, LinkedIn last', async () => {
    const input = [job(0, { key: 'linkedin:1000001' }), job(1, { key: 'linkedin:1000002' }), job(2), job(3), job(4)];
    const { fetched, stats } = await run(input, { opts: { maxFetch: 3, maxLinkedinJd: 1 } });
    assert.deepEqual(fetched, ['url:job2', 'url:job3', 'linkedin:1000001']);
    assert.equal(stats.jd.deferred, 2);
    assert.equal(stats.jd.fetched, 3);
  });

  it('linkedin_descriptions=120 lets 120 LinkedIn JDs be fetched; deferredBy.linkedin_cap counts the rest', async () => {
    const liJobs = Array.from({ length: 150 }, (_, i) => job(i, { key: `linkedin:${1000000 + i}` }));
    const otherJobs = Array.from({ length: 10 }, (_, i) => job(150 + i));
    const { fetched, stats } = await run([...liJobs, ...otherJobs], { opts: { maxLinkedinJd: 120, cap: 200 } });
    assert.equal(fetched.filter((k) => k.startsWith('linkedin:')).length, 120);
    assert.equal(stats.deferredBy.linkedin_cap, 30);
    assert.equal(stats.jd.deferred, 30);
  });

  it('scoring cap: LinkedIn jobs enter the batch first; non-LinkedIn deferred by scoring_cap', async () => {
    const liJobs = [0, 1, 2].map((i) => job(i, { key: `linkedin:${1000000 + i}` }));
    const otherJobs = [3, 4, 5].map((i) => job(i));
    // non-LinkedIn first in input order; LinkedIn must still score first
    const { result, stats } = await run([...otherJobs, ...liJobs], { opts: { cap: 3, maxLinkedinJd: 3 } });
    assert.equal(stats.scored, 3);
    assert.equal(stats.deferredBy.scoring_cap, 3);
    assert.ok(result.every((r) => r.key.startsWith('linkedin:')), `only LinkedIn expected in result, got: ${result.map((r) => r.key).join(', ')}`);
  });

  it('quota cut: LinkedIn jobs scored first, non-LinkedIn hit quota', async () => {
    const liJobs = [0, 1, 2].map((i) => job(i, { key: `linkedin:${1000000 + i}` }));
    const otherJobs = [3, 4, 5].map((i) => job(i));
    // non-LinkedIn first in input; LinkedIn must score first so quota cuts non-LinkedIn
    const { result, stats } = await run([...otherJobs, ...liJobs], {
      score: (k) => (k.startsWith('linkedin:') ? 5 : 'quota'),
      opts: { cap: 10, maxLinkedinJd: 3 },
    });
    assert.equal(result.length, 3);
    assert.ok(result.every((r) => r.key.startsWith('linkedin:')), `only LinkedIn expected, got: ${result.map((r) => r.key).join(', ')}`);
    assert.ok(!!stats.aborted);
  });

  it('deadline cut: all fetched jobs deferred by time when deadline is in the past', async () => {
    const liJobs = [0, 1, 2].map((i) => job(i, { key: `linkedin:${1000000 + i}` }));
    const otherJobs = [3, 4, 5].map((i) => job(i));
    const { result, stats } = await run([...otherJobs, ...liJobs], {
      opts: { cap: 10, maxLinkedinJd: 3, deadline: Date.now() - 1 },
    });
    assert.equal(result.length, 0);
    assert.equal(stats.deferredBy.time, 6, 'all 6 jobs deferred by time');
  });

  it('quota after 2 scores → 2 results, aborted set, left counted', async () => {
    // scoreAll runs 3 workers, so up to 3 jobs can hit the quota before the stop is seen.
    const { result, stats } = await run(jobs(8), { score: (k) => (['url:job0', 'url:job1'].includes(k) ? 6 : 'quota') });
    assert.deepEqual(result.map((r) => r.key), ['url:job0', 'url:job1']);
    assert.equal(stats.scored, 2);
    assert.match(stats.aborted ?? '', /quota/);
    assert.ok(stats.left >= 3);
    assert.equal(stats.left + stats.scoreErrors, 6);
  });

  it('a bad reply counts as a score error and gets no result', async () => {
    const { result, stats } = await run(jobs(2), { score: (k) => (k === 'url:job0' ? 'bad' : 4) });
    assert.equal(stats.scoreErrors, 1);
    assert.deepEqual(result.map((r) => r.key), ['url:job1']);
  });

  it('facts failure still scores', async () => {
    const { result, stats } = await run(jobs(2), { facts: () => { throw new Error('no facts'); } });
    assert.equal(stats.facts.errors, 2);
    assert.equal(stats.facts.done, 0);
    assert.equal(stats.scored, 2);
    assert.equal(result.length, 2);
    assert.equal(result[0]!.facts, undefined);
  });

  it('facts German level reaches the result', async () => {
    const { result, stats } = await run(jobs(1), {
      facts: () => ({ german: { level: 'b2', spoken_heavy: false, evidence: 'Deutsch B2' } }),
    });
    assert.equal(stats.facts.done, 1);
    assert.equal(result[0]!.facts?.german.level, 'b2');
  });

  it('a quota stop during facts still leaves every scored job in the output', async () => {
    const { result, stats } = await run(jobs(4), { facts: () => 'quota' });
    assert.equal(result.length, 4);
    assert.equal(stats.scored, 4);
    assert.match(stats.facts.aborted ?? '', /quota/);
    assert.equal(stats.aborted, null);
    assert.ok(result.every((r) => r.facts === undefined));
  });

  it('facts are requested only for scored jobs, after scoring', async () => {
    const { result, requests } = await run(jobs(4), { score: (k) => (k === 'url:job1' ? 'bad' : 6), opts: { cap: 3 } });
    assert.deepEqual(result.map((r) => r.key), ['url:job0', 'url:job2']);
    const factsKeys = requests.filter((r) => !r.system.includes('You score job postings')).map((r) => /^key: (\S+)/m.exec(r.user)![1]);
    assert.deepEqual(factsKeys.sort(), ['url:job0', 'url:job2']);
    const firstFacts = requests.findIndex((r) => !r.system.includes('You score job postings'));
    assert.ok(requests.slice(firstFacts).every((r) => !r.system.includes('You score job postings')));
  });

  it('facts tokens and models are counted apart from scoring', async () => {
    const { stats } = await run(jobs(2));
    assert.equal(stats.facts.tokens, 20);
    assert.deepEqual(stats.facts.models, { 'custom:gemini-flash-lite-latest': 2 });
    assert.equal(stats.tokens, 20);
  });

  it('shadow penalties are computed and logged, never applied', async () => {
    const preferences: Preferences = { penalties: { driving_licence: { points: 2 } } };
    const { result, stats, logs } = await run(jobs(2), {
      preferences, score: () => 6, facts: (k) => ({ driving_licence: k === 'url:job0' }),
    });
    const hit = result.find((r) => r.key === 'url:job0')!;
    assert.equal(hit.score, 6);
    assert.equal(hit.shadow?.total, 2);
    assert.equal(result.find((r) => r.key === 'url:job1')!.shadow?.total, 0);
    assert.deepEqual(stats.shadow, { jobs: 1, points: 2 });
    assert.ok(logs.some((l) => l.includes('shadow penalty url:job0: -2')));
  });

  it('without preferences no shadow is computed', async () => {
    const { result, stats } = await run(jobs(1));
    assert.equal(result[0]!.shadow, undefined);
    assert.deepEqual(stats.shadow, { jobs: 0, points: 0 });
  });

  it('a facts deadline fills a missing job deadline', async () => {
    const { result } = await run(jobs(2), { facts: (k) => ({ deadline: k === 'url:job0' ? '2026-12-01' : '2026-11-01' }) });
    assert.equal(result.find((r) => r.key === 'url:job0')!.deadline, '2026-12-01');
    assert.equal(result.find((r) => r.key === 'url:job1')!.deadline, undefined);
  });

  it('results are sorted by score, ties in batch order', async () => {
    const scores: Record<string, number> = { 'url:job0': 3, 'url:job1': 7, 'url:job2': 3, 'url:job3': 9, 'url:job4': 7 };
    const { result, stats } = await run(jobs(5), { score: (k) => scores[k]! });
    assert.deepEqual(result.map((r) => r.key), ['url:job3', 'url:job1', 'url:job4', 'url:job0', 'url:job2']);
    assert.deepEqual(result.map((r) => r.score), [9, 7, 7, 3, 3]);
    assert.equal(result[0]!.reason, 'fake reason for url:job3');
    assert.equal(result[0]!.jd, JD);
    assert.equal(stats.tokens, 50);
    assert.deepEqual(stats.models, { 'custom:gemini-flash-lite-latest': 5 });
  });

  it('dry run fetches no JD and calls no model', async () => {
    const { result, stats, fetched, requests } = await run(jobs(3, (i) => (i === 0 ? { title: 'Senior Planner' } : {})),
      { opts: { dryRun: true } });
    assert.deepEqual(result, []);
    assert.deepEqual(fetched, []);
    assert.deepEqual(requests, []);
    assert.equal(stats.rejectedPre, 1);
    assert.equal(stats.fresh, 3);
  });

  it('no prompt carries a personal detail', async () => {
    const { requests } = await run(jobs(2));
    assert.ok(requests.length >= 4);
    for (const r of requests) assert.ok(!`${r.system}\n${r.user}`.includes('Robin Testperson'));
    assert.ok(requests.some((r) => r.system.includes('[USER] wants event work.')));
  });

  it('minScore 4: job scored 3 is in belowMin, counted in scoreBelowMin, NOT in rejectedPost', async () => {
    const { result, belowMin, stats } = await run(jobs(2), {
      score: (k) => (k === 'url:job0' ? 3 : 5),
      opts: { minScore: 4 },
    });
    assert.equal(stats.rules.SCORE_BELOW_MIN, 1);
    assert.equal(stats.scoreBelowMin, 1);
    assert.equal(stats.rejectedPost, 0);
    assert.deepEqual(result.map((r) => r.key), ['url:job1']);
    assert.equal(belowMin.length, 1);
    assert.equal(belowMin[0]!.key, 'url:job0');
    assert.equal(belowMin[0]!.score, 3);
    assert.match(summaryTitle(stats), /· 1 new · 1 below min ·/);
  });

  it('minScore 4: job scored exactly 4 gets a card', async () => {
    const { result } = await run(jobs(1), { score: () => 4, opts: { minScore: 4 } });
    assert.equal(result.length, 1);
  });

  it('minScore 0: nothing dropped by score', async () => {
    const { result } = await run(jobs(2), { score: () => 1, opts: { minScore: 0 } });
    assert.equal(result.length, 2);
  });
});

describe('processJobs without a masked context', () => {
  it('scores nothing and calls no model', async () => {
    const llm = fakeLlm({ score: () => 5 });
    const stats = emptyStats();
    const deps: ProcessDeps = {
      fetchJd: async () => ({ jd: JD, meta: {} }), ctx: null, extractor: 'x', call: { fetchImpl: llm.fetchImpl }, log: () => {},
    };
    const { scored } = await processJobs(jobs(2), new Set(), filter, deps,
      { cap: 150, deadline: Infinity, today: '2026-11-10', dryRun: false }, stats);
    assert.deepEqual(scored, []);
    assert.deepEqual(llm.requests, []);
    assert.equal(stats.scored, 0);
    assert.equal(stats.leftUnmasked, 2);
    assert.equal(stats.left, 0);
    assert.ok(stats.aborted);
  });
});

describe('describedRejection', () => {
  const noFilter = (): null => null;
  const alwaysReject = (): string => 'RULE: "matched"';
  const j = (extra: Partial<{ deadline: string }> = {}): { key: string; url: string; company: string; title: string } & typeof extra =>
    ({ key: 'url:x', url: 'https://jobs.example/x', company: 'Acme', title: 'Engineer', ...extra });

  it('filter reason wins', () => {
    assert.equal(describedRejection(j(), alwaysReject, '2026-11-12'), 'RULE: "matched"');
  });

  it('past deadline → EXPIRED', () => {
    assert.equal(describedRejection(j({ deadline: '2026-11-11' }), noFilter, '2026-11-12'), 'EXPIRED: "deadline 2026-11-11"');
  });

  it("today's deadline passes", () => {
    assert.equal(describedRejection(j({ deadline: '2026-11-12' }), noFilter, '2026-11-12'), null);
  });

  it('non-ISO deadline passes', () => {
    assert.equal(describedRejection(j({ deadline: 'asap' }), noFilter, '2026-11-12'), null);
    assert.equal(describedRejection(j({ deadline: '2026-11' }), noFilter, '2026-11-12'), null);
  });
});

describe('isoDateIn', () => {
  it('starts no description fetch past the deadline; the rest wait for the next run', async () => {
    const deadline = Date.now() + 50;
    const seen: (number | undefined)[] = [];
    const { stats, fetched } = await run(jobs(4), {
      jd: () => ({ jd: JD, meta: {} }),
      opts: { deadline, fetchConcurrency: 1 },
      fetchJd: async (_j, o) => { seen.push(o?.deadline); await new Promise((r) => setTimeout(r, 100)); return { jd: JD, meta: {} }; },
    });
    assert.equal(fetched.length, 1);
    assert.equal(stats.jd.fetched, 1);
    assert.equal(stats.jd.deferred, 3);
    assert.deepEqual(seen, [deadline]);
  });

  it('uses the given time zone', () => {
    assert.equal(isoDateIn(new Date('2026-11-09T23:30:00Z'), 'Europe/Berlin'), '2026-11-10');
    assert.equal(isoDateIn(new Date('2026-11-09T23:30:00Z'), 'UTC'), '2026-11-09');
  });
});
