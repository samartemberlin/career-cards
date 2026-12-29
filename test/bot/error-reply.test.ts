import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { classifyReason, writeErrorReason, MAPPED_REASONS } from '../../src/bot/error-reply.ts';
import { TrelloError } from '../../src/trello/client.ts';

// ── classifyReason ────────────────────────────────────────────────────────────

test('classifyReason: Trello 401 → access refused', () => {
  assert.equal(classifyReason(new TrelloError(401, 'GET', '/boards/x/cards', 'unauthorized')), 'my Trello access was refused');
});

test('classifyReason: Trello 403 → access refused', () => {
  assert.equal(classifyReason(new TrelloError(403, 'GET', '/boards/x', 'forbidden')), 'my Trello access was refused');
});

test('classifyReason: Trello 404 on board → board not found', () => {
  assert.match(classifyReason(new TrelloError(404, 'GET', '/boards/x/cards', 'not found')), /boards in my settings/);
});

test('classifyReason: Trello 404 on non-board path → unexpected', () => {
  assert.equal(classifyReason(new TrelloError(404, 'GET', '/cards/x', 'not found')), MAPPED_REASONS[4]);
});

test('classifyReason: AbortError → it took too long', () => {
  const e = Object.assign(new Error('aborted'), { name: 'AbortError' });
  assert.equal(classifyReason(e), 'it took too long');
});

test('classifyReason: TimeoutError → it took too long', () => {
  const e = Object.assign(new Error('it took too long'), { name: 'TimeoutError' });
  assert.equal(classifyReason(e), 'it took too long');
});

test('classifyReason: quota message → AI providers busy', () => {
  assert.match(classifyReason(new Error('overloaded: request quota exceeded')), /AI providers/);
});

test('classifyReason: rate-limit message → AI providers busy', () => {
  assert.match(classifyReason(new Error('rate limit reached')), /AI providers/);
});

test('classifyReason: unmapped error → something unexpected went wrong (never free text)', () => {
  const e = new Error('Some random error\nSecond line ignored');
  assert.equal(classifyReason(e), MAPPED_REASONS[4]);
});

test('classifyReason: always returns one of the MAPPED_REASONS', () => {
  const cases: unknown[] = [
    new TrelloError(500, 'GET', '/boards/x', 'oops'),
    new Error('x'.repeat(300)),
    'a string error',
    null,
    42,
  ];
  for (const c of cases) {
    const r = classifyReason(c);
    assert.ok(MAPPED_REASONS.includes(r as (typeof MAPPED_REASONS)[number]), `expected mapped reason, got: ${r}`);
  }
});

// ── writeErrorReason ──────────────────────────────────────────────────────────

function withTmpDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'cc-test-'));
  try { fn(dir); } finally { rmSync(dir, { recursive: true }); }
}

test('writeErrorReason: writes reason to BOT_ERROR_FILE', () => {
  withTmpDir((dir) => {
    const file = join(dir, 'bot-error.txt');
    writeErrorReason(new TrelloError(404, 'GET', '/boards/x/cards', 'nf'), { BOT_ERROR_FILE: file }, () => {});
    assert.match(readFileSync(file, 'utf8'), /boards in my settings/);
  });
});

test('writeErrorReason: secrets are not in the written file (unmapped errors become fixed string)', () => {
  withTmpDir((dir) => {
    const file = join(dir, 'bot-error.txt');
    const secret = 'tok-secret-xxxxxxxxxxxxxxxxxx';
    writeErrorReason(new Error(`bad token=${secret}`), { BOT_ERROR_FILE: file, TRELLO_TOKEN: secret }, () => {});
    const content = readFileSync(file, 'utf8');
    assert.ok(!content.includes(secret), 'secret must not appear in file');
    assert.equal(content, MAPPED_REASONS[4]);
  });
});

test('writeErrorReason: no BOT_ERROR_FILE → no write, no throw', () => {
  assert.doesNotThrow(() => writeErrorReason(new Error('oops'), {}, () => {}));
});

test('writeErrorReason: unwritable path → logs and does not throw', () => {
  const logs: string[] = [];
  assert.doesNotThrow(() =>
    writeErrorReason(new Error('oops'), { BOT_ERROR_FILE: '/no-such-dir/bot-error.txt' }, (l) => logs.push(l)),
  );
  assert.ok(logs.some((l) => l.includes('error-file')));
});
