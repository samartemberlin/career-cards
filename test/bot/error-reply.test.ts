import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { classifyReason, writeErrorReason } from '../../src/bot/error-reply.ts';
import { TrelloError } from '../../src/trello/client.ts';

// ── classifyReason ────────────────────────────────────────────────────────────

test('classifyReason: Trello 401 → access refused', () => {
  assert.equal(classifyReason(new TrelloError(401, 'GET', '/boards/x/cards', 'unauthorized'), []), 'my Trello access was refused');
});

test('classifyReason: Trello 403 → access refused', () => {
  assert.equal(classifyReason(new TrelloError(403, 'GET', '/boards/x', 'forbidden'), []), 'my Trello access was refused');
});

test('classifyReason: Trello 404 → board not found', () => {
  assert.match(classifyReason(new TrelloError(404, 'GET', '/boards/x/cards', 'not found'), []), /boards in my settings/);
});

test('classifyReason: AbortError → it took too long', () => {
  const e = Object.assign(new Error('aborted'), { name: 'AbortError' });
  assert.equal(classifyReason(e, []), 'it took too long');
});

test('classifyReason: TimeoutError → it took too long', () => {
  const e = Object.assign(new Error('it took too long'), { name: 'TimeoutError' });
  assert.equal(classifyReason(e, []), 'it took too long');
});

test('classifyReason: quota message → AI providers busy', () => {
  assert.match(classifyReason(new Error('overloaded: request quota exceeded'), []), /AI providers/);
});

test('classifyReason: rate-limit message → AI providers busy', () => {
  assert.match(classifyReason(new Error('rate limit reached'), []), /AI providers/);
});

test('classifyReason: other error → first line only, second line ignored', () => {
  const e = new Error('Some random error\nSecond line ignored');
  assert.ok(!classifyReason(e, []).includes('Second'), 'only first line');
});

test('classifyReason: reason capped at 200 chars', () => {
  const e = new Error('x'.repeat(300));
  assert.ok(classifyReason(e, []).length <= 200);
});

test('classifyReason: secret in message is redacted', () => {
  const secret = 'tok-secret-0000000000000';
  const e = new Error(`auth failed token=${secret}`);
  const r = classifyReason(e, [secret]);
  assert.ok(!r.includes(secret), `secret must be redacted; got: ${r}`);
  assert.ok(r.includes('***'));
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

test('writeErrorReason: redacts secrets in the written file', () => {
  withTmpDir((dir) => {
    const file = join(dir, 'bot-error.txt');
    const secret = 'tok-secret-xxxxxxxxxxxxxxxxxx';
    writeErrorReason(new Error(`bad token=${secret}`), { BOT_ERROR_FILE: file, TRELLO_TOKEN: secret }, () => {});
    const content = readFileSync(file, 'utf8');
    assert.ok(!content.includes(secret), 'secret must not appear in file');
    assert.ok(content.includes('***'));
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
