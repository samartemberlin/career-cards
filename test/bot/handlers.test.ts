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

const statusDesc = (iso: string, deferredLine?: string) => [
  'Scanned 9',
  ...(deferredLine ? [deferredLine] : []),
  '',
  `career-cards-run: ${iso} ok`,
].join('\n');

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

test('show_last_run: 0 new cards and deferred > 0 — status card shows its own breakdown', async () => {
  const s = setup();
  const deferredLine = 'Deferred: 3 (LinkedIn description cap: 2 · fetch cap: 1)';
  const statusCard = await s.raw.createCard({ idList: RUNS_LIST, name: 'latest', desc: statusDesc('2026-11-11T00:00:00.000Z', deferredLine), pos: 'top' });
  const result = await HANDLERS['show_last_run']!(s.ctx, {});
  assert.equal(result.text, `Last run: latest\n${statusCard.shortUrl}\n${deferredLine}`);
  assert.deepEqual(result.links, [statusCard.shortUrl]);
});

test('show_last_run: no deferred line when status card has none', async () => {
  const s = setup();
  const statusCard = await s.raw.createCard({ idList: RUNS_LIST, name: 'latest', desc: statusDesc('2026-11-11T00:00:00.000Z'), pos: 'top' });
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
