import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTrelloClient } from '../../src/trello/client.ts';
import { scopeUserBoards } from '../../src/trello/scoped.ts';
import type { UserBoards } from '../../src/trello/scoped.ts';
import { HANDLERS, helpText } from '../../src/bot/handlers.ts';
import type { CommandCtx } from '../../src/bot/handlers.ts';
import { CATALOGUE } from '../../src/bot/catalogue.ts';
import type { RunStarter } from '../../src/serve/runs.ts';
import { FakeTrello } from '../support/fake-trello.ts';
import type { Recording } from '../../tools/sample/scrub.ts';
import { useSampleConfig } from '../support/seed-layout.ts';

const DIR = join(import.meta.dirname, '..', 'fixtures', 'trello');
const load = (name: string): Recording =>
  JSON.parse(readFileSync(join(DIR, `${name}.recording.json`), 'utf8')) as Recording;

const BOARDS: UserBoards = { jobs: 'fa4e00000000000000000005', profiles: 'fa4e0000000000000000000c', system: 'fa4e0000000000000000000d' };
const RUNS_LIST = 'fa4e0000000000000000047f';

function setup(starter: RunStarter = { isRunning: async () => false, start: async () => {} }) {
  const fake = FakeTrello.fromRecordings(load('jobs'), load('profiles'), load('system'));
  useSampleConfig(fake, BOARDS);
  const raw = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  const logs: string[] = [];
  const ctx = {
    api: scopeUserBoards(raw, BOARDS), boards: BOARDS, starter, log: (s: string) => logs.push(s),
  } as unknown as CommandCtx;
  return { fake, raw, ctx, logs };
}

const statusDesc = (iso: string) => `Scanned 9\n\ncareer-cards-run: ${iso} ok`;

// "Nov 9 · 01:00" run column in the jobs fixture — smallest pos = most recent
const JOBS_RUN_LIST = 'fa4e00000000000000000010';
const makeSummaryDesc = (deferredByLine: string | null) =>
  ['**Scanned:** 10', '**New:** 5', '**Filtered:** 3', '**Deferred:** 3 (picked up by the next run)',
    ...(deferredByLine ? [deferredByLine] : [])].join('\n');

test('show_last_run: the top status card in Runs, skipping cards without the contract line', async () => {
  const s = setup();
  await s.raw.createCard({ idList: RUNS_LIST, name: 'older', desc: statusDesc('2026-11-10T00:00:00.000Z'), pos: 'top' });
  const newest = await s.raw.createCard({ idList: RUNS_LIST, name: 'newer', desc: statusDesc('2026-11-11T00:00:00.000Z'), pos: 'top' });
  await s.raw.createCard({ idList: RUNS_LIST, name: 'a note', desc: 'no contract line', pos: 'top' });
  assert.deepEqual(await HANDLERS['show_last_run']!(s.ctx, {}), {
    text: `Last run: newer\n${newest.shortUrl}`,
    links: [newest.shortUrl],
  });
});

test('show_last_run: a Runs list without status cards, or no Runs list → No runs yet.', async () => {
  const s = setup();
  assert.deepEqual(await HANDLERS['show_last_run']!(s.ctx, {}), { text: 'No runs yet.' });
  s.fake.renameList(RUNS_LIST, 'Archive');
  assert.deepEqual(await HANDLERS['show_last_run']!(s.ctx, {}), { text: 'No runs yet.' });
});

test('show_last_run: includes deferred-by breakdown when the ℹ️ Run card has it', async () => {
  const s = setup();
  const statusCard = await s.raw.createCard({ idList: RUNS_LIST, name: 'latest', desc: statusDesc('2026-11-11T00:00:00.000Z'), pos: 'top' });
  // ℹ️ Run card in Jobs board run column, with a deferred-by line
  await s.raw.createCard({
    idList: JOBS_RUN_LIST, name: 'ℹ️ Run · 5 new · 3 filtered · 3 deferred',
    desc: makeSummaryDesc('LinkedIn description cap: 2 · fetch cap: 1'), pos: 'top',
  });
  const result = await HANDLERS['show_last_run']!(s.ctx, {});
  assert.equal(result.text, `Last run: latest\n${statusCard.shortUrl}\nDeferred: 3 (LinkedIn description cap: 2 · fetch cap: 1)`);
  assert.deepEqual(result.links, [statusCard.shortUrl]);
});

test('show_last_run: no deferred line when ℹ️ Run card absent or no deferredBy', async () => {
  const s = setup();
  const statusCard = await s.raw.createCard({ idList: RUNS_LIST, name: 'latest', desc: statusDesc('2026-11-11T00:00:00.000Z'), pos: 'top' });
  // ℹ️ Run card with no deferredBy line
  await s.raw.createCard({
    idList: JOBS_RUN_LIST, name: 'ℹ️ Run · 5 new · 3 filtered · 0 deferred',
    desc: makeSummaryDesc(null), pos: 'top',
  });
  const result = await HANDLERS['show_last_run']!(s.ctx, {});
  assert.equal(result.text, `Last run: latest\n${statusCard.shortUrl}`);
});

test('start_run: the copy for each start result', async () => {
  const cases: [RunStarter, string, number][] = [
    [{ isRunning: async () => false, start: async () => {} }, 'Run started. Its status card will appear on top of System › Runs.', 1],
    [{ isRunning: async () => true, start: async () => {} }, 'A run is already in progress. Its status card will appear when it ends.', 0],
    [{ isRunning: async () => { throw new Error('platform down'); }, start: async () => {} },
      "I couldn't check whether a run is in progress, so I didn't start one. Try again in a few minutes.", 0],
    [{ isRunning: async () => false, start: async () => { throw new Error('no capacity'); } }, "The run couldn't be started. The service log has details.", 1],
  ];
  for (const [inner, text, startCalls] of cases) {
    const calls: string[] = [];
    const starter: RunStarter = { isRunning: () => inner.isRunning(), start: (t) => { calls.push(t); return inner.start(t); } };
    const s = setup(starter);
    assert.deepEqual(await HANDLERS['start_run']!(s.ctx, {}), { text });
    assert.deepEqual(calls, startCalls ? ['manual'] : []);
  }
});

test('helpText: grouped by section with example sentences; no shortcuts list, no yes/no', () => {
  const text = helpText('/jobs');
  assert.match(text, /^Keep the board current:/m);
  assert.match(text, /^- \/jobs search again — /m);
  assert.match(text, /^- \/jobs refresh — /m);
  assert.match(text, /^- \/jobs is this still open\? — /m);
  assert.match(text, /^- \/jobs what did the last run find\? — /m);
  assert.match(text, /^Understand and fix the search:/m);
  assert.match(text, /^- \/jobs why didn't I get https:\/\/…\? — /m);
  assert.match(text, /^- \/jobs refilter — /m);
  assert.match(text, /^Anything else:/m);
  // No yes/no line.
  assert.doesNotMatch(text, /yes \/ .*no/);
  // No shortcuts list.
  assert.doesNotMatch(text, /^Shortcuts:/m);
});
