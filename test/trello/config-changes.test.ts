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

// ── I3: list-based Runs card exclusion ────────────────────────────────────────

test('configChangesSince: excludes desc edits on cards in a Runs list', async () => {
  const { fake, api } = setup();
  fake.addDescChange(PROFILES, 'My dream job', '2026-11-10T10:00:00.000Z', '👤 My profile');
  fake.addDescChange(PROFILES, '✅ Nov 10 · 01:00 · manual · +4 cards', '2026-11-10T01:05:00.000Z', '⚙️ Runs');
  const result = await configChangesSince(api, PROFILES, new Date('2026-11-01T00:00:00Z'));
  assert.equal(result.length, 1);
  assert.equal(result[0]!.card, 'My dream job');
});

test('configChangesSince: a ✅-titled card on a profile list is NOT excluded', async () => {
  const { fake, api } = setup();
  // User named a profile card with a checkmark — it should still count as a config change.
  fake.addDescChange(PROFILES, '✅ Must haves', '2026-11-10T10:00:00.000Z', '👤 My profile');
  const result = await configChangesSince(api, PROFILES, new Date('2026-11-01T00:00:00Z'));
  assert.equal(result.length, 1);
  assert.equal(result[0]!.card, '✅ Must haves');
});

test('configChangesSince: a card in a bare "Runs" list is excluded (backward compat)', async () => {
  const { fake, api } = setup();
  fake.addDescChange(PROFILES, '✅ Nov 10 · 01:00 · manual · +4 cards', '2026-11-10T01:05:00.000Z', 'Runs');
  const result = await configChangesSince(api, PROFILES, new Date('2026-11-01T00:00:00Z'));
  assert.equal(result.length, 0);
});

test('configChangesSince: desc edits with no listName are not excluded', async () => {
  // Trello may omit data.list for some action types; treat as not a Runs card.
  const { fake, api } = setup();
  fake.addDescChange(PROFILES, 'My dream job', '2026-11-10T10:00:00.000Z');
  const result = await configChangesSince(api, PROFILES, new Date('2026-11-01T00:00:00Z'));
  assert.equal(result.length, 1);
});

