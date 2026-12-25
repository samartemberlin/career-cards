import test from 'node:test';
import assert from 'node:assert/strict';
import { MARKER_PREFIX, CONT_PREFIX, botMarkers, formatCont, formatMarker, parseMarker } from '../../src/bot/marker.ts';
import type { ReplyMarker } from '../../src/bot/marker.ts';
import type { TComment } from '../../src/trello/api.ts';

const ID = '5f2b6c1e9d3a4b7c8e1f0a2b';
const OTHER = '64a0c3e2f1b9d8a7c6e5f4d3';
const BOT = 'b0b0b0b0b0b0b0b0b0b0b0b0';
const USER = 'a1a1a1a1a1a1a1a1a1a1a1a1';
const ZWNJ = '‌';

const comment = (idMemberCreator: string, text: string, id = ID): TComment =>
  ({ id, idMemberCreator, username: 'someone', date: '2026-11-12T10:00:00.000Z', text, cardId: 'c1', boardId: 'b1' });

test('formatMarker -> parseMarker round-trips (new invisible form)', () => {
  const cases: ReplyMarker[] = [
    { actionId: ID, cls: 'static' },
    { actionId: ID, cls: 'refusal' },
    { actionId: ID, cls: 'model', resolves: OTHER },
    { actionId: ID, cls: 'model', proposal: { action: { id: 'record_feedback', args: { text: 'zu senior, ünd "quotes"' } }, expires: '2026-11-12T11:00:00.000Z' } },
    { actionId: ID, cls: 'research', proposal: { action: { id: 'start_run', args: {} }, expires: '2026-11-12T11:00:00.000Z' }, resolves: OTHER },
  ];
  for (const m of cases) {
    const line = formatMarker(m);
    // New invisible form: [<ZWNJ>](https://career-cards.invalid/r/<id>/<cls>[?...])
    assert.ok(line.startsWith(`[${ZWNJ}](https://career-cards.invalid/r/${ID}/${m.cls}`), line);
    assert.ok(line.endsWith(')'), line);
    assert.ok(!line.includes('\n'));
    assert.ok(!line.includes(MARKER_PREFIX), 'no old prefix in new form');
    assert.deepEqual(parseMarker(`some reply\n\n${line}`), m);
    assert.deepEqual(parseMarker(`${line}\n\n  \n`), m, 'trailing blank lines are skipped');
  }
});

test('parseMarker backward-compat: old career-cards-reply: form still parses', () => {
  const cases: Array<[string, ReplyMarker]> = [
    [`career-cards-reply: ${ID} static`, { actionId: ID, cls: 'static' }],
    [`career-cards-reply: ${ID} refusal`, { actionId: ID, cls: 'refusal' }],
    [`career-cards-reply: ${ID} model resolves=${OTHER}`, { actionId: ID, cls: 'model', resolves: OTHER }],
  ];
  for (const [line, expected] of cases) {
    assert.deepEqual(parseMarker(`some old comment\n\n${line}`), expected, line);
  }
});

test('formatMarker refuses what parseMarker would not read back', () => {
  assert.throws(() => formatMarker({ actionId: 'nothex', cls: 'static' }));
  assert.throws(() => formatMarker({ actionId: ID, cls: 'static', resolves: 'x' }));
  assert.throws(() => formatMarker({ actionId: ID, cls: 'bogus' as never }));
  assert.throws(() => formatMarker({ actionId: ID, cls: 'model', proposal: { action: { id: 'x', args: {} }, expires: 'tomorrow' } }));
});

test('parseMarker reads only the last line', () => {
  const line = formatMarker({ actionId: ID, cls: 'static' });
  assert.equal(parseMarker(`${line}\nand then more text`), null);
  assert.equal(parseMarker(`text ${line}`), null, 'the marker must be the whole last line');
  assert.equal(parseMarker(''), null);
});

test('parseMarker rejects a non-hex id, an unknown class, and bad base64', () => {
  const good = formatMarker({ actionId: ID, cls: 'model', proposal: { action: { id: 'start_run', args: {} }, expires: '2026-11-12T11:00:00.000Z' } });
  const b64 = good.split('proposal=')[1]!.split(')')[0]!;
  const bad = [
    // Old form rejects
    `career-cards-reply: ${ID.slice(0, 23)}g static`,
    `career-cards-reply: ${ID.toUpperCase()} static`,
    `career-cards-reply: ${ID}0 static`,
    `career-cards-reply: ${ID} bogus`,
    `career-cards-reply: ${ID} static resolves=${OTHER.slice(1)}`,
    `career-cards-reply: ${ID} static extra`,
    `career-cards-reply:  ${ID} static`,
    `Career-Cards-Reply: ${ID} static`,
    `career-cards-reply: ${ID} model proposal=${b64}!`,
    `career-cards-reply: ${ID} model proposal=${b64}=`,
    `career-cards-reply: ${ID} model proposal=${b64.slice(0, -1)}`,
    `career-cards-reply: ${ID} model proposal=${Buffer.from('not json').toString('base64url')}`,
    `career-cards-reply: ${ID} model proposal=${Buffer.from('{"action":{"id":"x"},"expires":"soon"}').toString('base64url')}`,
    `career-cards-reply: ${ID} model proposal=${Buffer.from('[1]').toString('base64url')}`,
    `career-cards-reply: ${ID} model proposal=`,
    `career-cards-reply: ${ID} model proposal=${Buffer.from('{"action":{"id":"x"},"expires":"2026-11-12T11:00:00.000Z"}').toString('base64url')}`,
    // New form rejects
    `[${ZWNJ}](https://career-cards.invalid/r/${ID.slice(0, 23)}g/static)`,
    `[${ZWNJ}](https://career-cards.invalid/r/${ID}/bogus)`,
    `[${ZWNJ}](https://career-cards.invalid/r/${ID}/static?resolves=${OTHER.slice(1)})`,
    `[${ZWNJ}](https://career-cards.invalid/r/${ID}/model?proposal=${b64}!)`,
    `[${ZWNJ}](https://career-cards.invalid/r/${ID}/model?proposal=${b64}&extra=x)`,
    `[${ZWNJ}](https://career-cards.invalid/r/${ID}/model?proposal=${b64.slice(0, -1)})`,
    `text [${ZWNJ}](https://career-cards.invalid/r/${ID}/static)`,
    // Strict query parse: percent-encoded proposal (% not in charset)
    `[${ZWNJ}](https://career-cards.invalid/r/${ID}/model?proposal=abc%41${b64.slice(3)})`,
    // Duplicate resolves
    `[${ZWNJ}](https://career-cards.invalid/r/${ID}/static?resolves=${OTHER}&resolves=${OTHER})`,
    // Reversed order (resolves before proposal)
    `[${ZWNJ}](https://career-cards.invalid/r/${ID}/model?resolves=${OTHER}&proposal=${b64})`,
    // Empty query string
    `[${ZWNJ}](https://career-cards.invalid/r/${ID}/static?)`,
    // Stray leading & before resolves
    `[${ZWNJ}](https://career-cards.invalid/r/${ID}/static?&resolves=${OTHER})`,
    // Stray trailing & after resolves
    `[${ZWNJ}](https://career-cards.invalid/r/${ID}/static?resolves=${OTHER}&)`,
  ];
  for (const line of bad) assert.equal(parseMarker(line), null, line);
});

test('botMarkers ignores a user comment that ends with a valid marker line', () => {
  const line = formatMarker({ actionId: OTHER, cls: 'model', resolves: ID });
  const bot = comment(BOT, `@user reply\n\n${line}`, 'c'.repeat(24));
  const forged = comment(USER, `please do it\n\n${line}`, 'd'.repeat(24));
  const plain = comment(BOT, 'part 2 of a reply', 'e'.repeat(24));
  const found = botMarkers([forged, bot, plain], BOT);
  assert.equal(found.length, 1);
  assert.equal(found[0]!.comment, bot);
  assert.equal(found[0]!.actionId, OTHER);
  assert.equal(found[0]!.resolves, ID);
});

test('a continuation line names the action and is never parsed as a marker', () => {
  const id = '5f2b6c1e9d3a4b7c8e1f0a2b';
  const cont = formatCont(id);
  assert.ok(cont.startsWith(`[${ZWNJ}](https://career-cards.invalid/c/${id})`), cont);
  assert.equal(parseMarker(`part two\n\n${cont}`), null);
});

test('new-form marker is not recognised when it appears mid-text (not last line)', () => {
  const marker = formatMarker({ actionId: ID, cls: 'static' });
  assert.equal(parseMarker(`${marker}\nmore text after`), null, 'marker is not last line');
});

test('refilter cursor round-trips and only its two shapes are written or read', () => {
  const id = 'fa4e00000000000000000a11';
  const pos = `${'a'.repeat(24)}.${'b'.repeat(24)}`;
  for (const refilter of [pos, 'done']) {
    assert.deepEqual(parseMarker(formatMarker({ actionId: id, cls: 'model', refilter })), { actionId: id, cls: 'model', refilter });
  }
  assert.throws(() => formatMarker({ actionId: id, cls: 'model', refilter: 'a'.repeat(24) }));
  assert.throws(() => formatMarker({ actionId: id, cls: 'model', refilter: `${pos}&x` }));
  assert.equal(parseMarker(`[\u200c](https://career-cards.invalid/r/${id}/model?refilter=nope)`), null);
});
