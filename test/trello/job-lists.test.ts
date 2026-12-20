import test from 'node:test';
import assert from 'node:assert/strict';
import { createTrelloClient } from '../../src/trello/client.ts';
import { FakeTrello } from '../support/fake-trello.ts';
import { ensureJobLists } from '../../src/trello/job-lists.ts';
import { JOB_LISTS } from '../../src/trello/cards.ts';

function setup() {
  const fake = new FakeTrello();
  const rawApi = createTrelloClient({ key: 'k', token: 't', fetchImpl: fake.fetch, sleep: async () => {} });
  return { fake, rawApi };
}

test('ensureJobLists: board with To apply and Applied creates the other four in JOB_LISTS order', async () => {
  const { fake, rawApi } = setup();
  const board = await rawApi.createBoard('Jobs', 'org1');
  await rawApi.createList(board.id, 'To apply', 'bottom');
  await rawApi.createList(board.id, 'Applied', 'bottom');

  fake.requests = [];
  const ids = await ensureJobLists(rawApi, board.id);

  // All six names present
  for (const name of JOB_LISTS) {
    assert.ok(ids[name], `missing id for "${name}"`);
  }

  // Result has exactly the JOB_LISTS keys
  assert.deepEqual(Object.keys(ids).sort(), [...JOB_LISTS].sort());

  // Four lists were created (the two existing ones were not)
  const created = fake.requests.filter((r) => r.method === 'POST' && r.path === '/lists');
  assert.equal(created.length, 4, 'four lists should be created');

  // Created lists are the four missing ones, in order
  const createdNames = (await rawApi.lists(board.id, 'open'))
    .map((l) => l.name)
    .filter((n) => !['To apply', 'Applied'].includes(n));
  assert.deepEqual(createdNames, ['Interview', 'Rejected', 'Closed', 'Irrelevant']);
});

test('ensureJobLists: a second call creates nothing', async () => {
  const { fake, rawApi } = setup();
  const board = await rawApi.createBoard('Jobs', 'org1');
  await ensureJobLists(rawApi, board.id);

  fake.requests = [];
  const ids2 = await ensureJobLists(rawApi, board.id);

  assert.equal(fake.requests.filter((r) => r.method === 'POST').length, 0, 'no creates on second call');
  for (const name of JOB_LISTS) {
    assert.ok(ids2[name], `missing id for "${name}"`);
  }
});

test('ensureJobLists: matches existing list names case-insensitively', async () => {
  const { rawApi } = setup();
  const board = await rawApi.createBoard('Jobs', 'org1');
  // Upper-case variant
  await rawApi.createList(board.id, 'TO APPLY', 'bottom');

  const ids = await ensureJobLists(rawApi, board.id);
  // 'To apply' should be matched to the upper-case list (5 creates, not 6)
  const all = await rawApi.lists(board.id, 'open');
  // No duplicate 'To apply' was created
  const toApply = all.filter((l) => l.name.trim().toLowerCase() === 'to apply');
  assert.equal(toApply.length, 1, 'must not create a duplicate when case differs');
  assert.ok(ids['To apply'], 'id must be returned for To apply');
});

test('ensureJobLists: ignores archived lists and creates a new open one', async () => {
  const { rawApi } = setup();
  const board = await rawApi.createBoard('Jobs', 'org1');
  // Create all six then archive them all
  for (const name of JOB_LISTS) {
    const l = await rawApi.createList(board.id, name, 'bottom');
    await rawApi.setListClosed(l.id, true);
  }

  const ids = await ensureJobLists(rawApi, board.id);

  // All six should now have new (open) ids
  const open = await rawApi.lists(board.id, 'open');
  for (const name of JOB_LISTS) {
    assert.ok(ids[name], `missing id for "${name}"`);
    const found = open.find((l) => l.id === ids[name]);
    assert.ok(found, `${name}: returned id must be an open list`);
    assert.equal(found!.closed, false);
  }
});

test('ensureJobLists: never renames or reorders existing lists', async () => {
  const { rawApi } = setup();
  const board = await rawApi.createBoard('Jobs', 'org1');
  // Create all six in reversed order
  for (const name of [...JOB_LISTS].reverse()) {
    await rawApi.createList(board.id, name, 'bottom');
  }

  const before = await rawApi.lists(board.id, 'open');
  const ids = await ensureJobLists(rawApi, board.id);

  const after = await rawApi.lists(board.id, 'open');
  assert.deepEqual(after.map((l) => l.name), before.map((l) => l.name), 'list order must not change');
  assert.deepEqual(after.map((l) => l.id), before.map((l) => l.id), 'list ids must not change');

  for (const name of JOB_LISTS) {
    const existing = before.find((l) => l.name === name)!;
    assert.equal(ids[name], existing.id, `${name}: id must match existing list`);
  }
});
