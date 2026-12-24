import test from 'node:test';
import assert from 'node:assert/strict';
import { cardCreatedAt, configChangesSince } from '../../src/trello/config-changes.ts';
import { FakeTrello } from '../support/fake-trello.ts';
import { createTrelloClient } from '../../src/trello/client.ts';
import { scopeUserBoards } from '../../src/trello/scoped.ts';
import type { UserBoards } from '../../src/trello/scoped.ts';

const JOBS = 'fa4e00000000000000000005';
const PROFILES = 'fa4e0000000000000000000c';
const SYSTEM = 'fa4e0000000000000000000d';
const BOARDS: UserBoards = { jobs: JOBS, profiles: PROFILES, system: SYSTEM };

function setup() {
  const fake = new FakeTrello();
  const raw = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  return { fake, api: scopeUserBoards(raw, BOARDS) };
}

test('cardCreatedAt: extracts creation time from card id', () => {
  // Trello card IDs: first 8 hex chars = Unix timestamp seconds
  // fa4e0000 = 4200931328 seconds (year 2103 — fake test id, just check round-trip)
  const id = 'fa4e000000000000deadbeef';
  const ts = parseInt('fa4e0000', 16); // 4200931328
  const d = cardCreatedAt(id);
  assert.equal(d.getTime(), ts * 1000);
});

test('cardCreatedAt: known epoch value', () => {
  // 00000001 = 1 second since Unix epoch
  const id = '00000001000000000000000a';
  const d = cardCreatedAt(id);
  assert.equal(d.getTime(), 1000);
});

test('configChangesSince: returns board desc actions since date, newest first', async () => {
  const { fake, api } = setup();
  fake.addDescChange(PROFILES, 'My dream job', '2026-11-10T10:00:00.000Z');
  fake.addDescChange(PROFILES, 'Where & how I work', '2026-11-15T12:00:00.000Z');
  const since = new Date('2026-11-01T00:00:00Z');
  const result = await configChangesSince(api, PROFILES, since);
  assert.equal(result.length, 2);
  // Results are sorted newest first.
  assert.equal(result[0]!.card, 'Where & how I work');
  assert.equal(result[0]!.at, '2026-11-15T12:00:00.000Z');
  assert.equal(result[1]!.card, 'My dream job');
  assert.equal(result[1]!.at, '2026-11-10T10:00:00.000Z');
});

test('configChangesSince: empty when no changes', async () => {
  const { api } = setup();
  const result = await configChangesSince(api, PROFILES, new Date('2026-11-01T00:00:00Z'));
  assert.equal(result.length, 0);
});
