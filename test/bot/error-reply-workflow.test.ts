// Tests that Layer 2 (bot.yml "Reply on failure" step) uses the same marker format as marker.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execSync } from 'node:child_process';
import { load as yamlLoad } from 'js-yaml';
import { formatMarker } from '../../src/bot/marker.ts';
import { MAPPED_REASONS } from '../../src/bot/error-reply.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const BOT_YML = join(ROOT, '.github', 'workflows', 'bot.yml');

type Step = { name?: string; run?: string; if?: string; env?: Record<string, string> };
type Workflow = { jobs: Record<string, { steps: Step[] }> };

function getDoc(): Workflow {
  return yamlLoad(readFileSync(BOT_YML, 'utf8')) as Workflow;
}

function getHandleStep(): Step {
  const steps = getDoc().jobs['handle']?.steps ?? [];
  const step = steps.find((s) => s.name === 'Handle action');
  assert.ok(step, 'Handle action step must exist in bot.yml');
  return step;
}

function getFailureStepScript(): string {
  const steps = getDoc().jobs['handle']?.steps ?? [];
  const step = steps.find((s) => s.name === 'Reply on failure');
  assert.ok(step, 'Reply on failure step must exist in bot.yml');
  assert.ok(typeof step.run === 'string', 'Reply on failure step must have a run block');
  return step.run;
}

test('Layer 2: Reply on failure step exists with if: failure() || cancelled()', () => {
  const steps = getDoc().jobs['handle']?.steps ?? [];
  const step = steps.find((s) => s.name === 'Reply on failure');
  assert.ok(step, 'Reply on failure step must exist');
  assert.match(step.if ?? '', /failure\(\)/, 'step must run on failure');
  assert.match(step.if ?? '', /cancelled\(\)/, 'step must run on cancelled');
});

test('Layer 2: Handle action step sets BOT_ERROR_FILE', () => {
  const step = getHandleStep();
  assert.ok(step.env, 'Handle action step must have env');
  assert.ok('BOT_ERROR_FILE' in step.env!, 'BOT_ERROR_FILE must be in Handle action env');
  assert.match(String(step.env!['BOT_ERROR_FILE']), /bot-error\.txt/, 'BOT_ERROR_FILE should name bot-error.txt');
});

test('Layer 2: script marker URL base matches marker.ts MARKER_URL_BASE', () => {
  const script = getFailureStepScript();
  const tsMarker = formatMarker({ actionId: 'a'.repeat(24), cls: 'refusal' });
  // Extract URL base from TypeScript marker: [‌](https://career-cards.invalid/r/aaa.../refusal)
  const urlMatch = /\(([^)]+)\)/.exec(tsMarker);
  assert.ok(urlMatch, 'formatMarker must produce a URL in parentheses');
  const tsBase = urlMatch[1]!.replace(/[^/]+\/[^/]+$/, '');
  assert.ok(script.includes(tsBase), `script must contain URL base "${tsBase}" from marker.ts`);
});

test('Layer 2: script marker class is refusal', () => {
  const script = getFailureStepScript();
  assert.ok(script.includes('/refusal)'), 'script marker must end with /refusal)');
});

test('Layer 2: script uses ZWNJ (U+200C) for the marker bracket notation', () => {
  const script = getFailureStepScript();
  // ZWNJ encoded as octal \342\200\214 in a bash $'...' literal
  const hasOctalZwnj = script.includes('\\342\\200\\214');
  const tsMarker = formatMarker({ actionId: 'a'.repeat(24), cls: 'refusal' });
  assert.ok(tsMarker.includes('\u200c'), 'formatMarker must use ZWNJ');
  assert.ok(hasOctalZwnj || script.includes('ZWNJ'), 'script must reference ZWNJ for the marker');
});

test('Layer 2: script reads bot-error.txt for the reason when present', () => {
  const script = getFailureStepScript();
  assert.ok(script.includes('bot-error.txt'), 'script must reference bot-error.txt for the reason');
});

test('Layer 2: shellcheck passes (if shellcheck is installed)', () => {
  let shellcheckPath: string;
  try {
    shellcheckPath = execSync('which shellcheck', { encoding: 'utf8' }).trim();
  } catch {
    return; // shellcheck not installed; skip
  }
  const script = getFailureStepScript();
  const tmpDir = mkdtempSync(join(tmpdir(), 'cc-shellcheck-'));
  const tmp = join(tmpDir, 'bot-failure-step.sh');
  try {
    writeFileSync(tmp, `#!/bin/bash\n${script}`);
    execSync(`${shellcheckPath} --severity=warning --shell=bash "${tmp}"`, { encoding: 'utf8' });
  } catch (e) {
    const output = (e as { stdout?: string; stderr?: string }).stdout ?? (e as Error).message;
    assert.fail(`shellcheck found issues:\n${output}`);
  } finally {
    rmSync(tmpDir, { recursive: true });
  }
});

test('Layer 2: script action fetch uses correct Trello query fields (C1)', () => {
  const script = getFailureStepScript();
  assert.ok(
    script.includes('fields=id,type,date,idMemberCreator,data&memberCreator=true&memberCreator_fields=username'),
    'script must use the same Trello action fields as client.ts',
  );
});

test('Layer 2: script fetches bot identity from /members/me (I2)', () => {
  const script = getFailureStepScript();
  assert.ok(script.includes('/members/me'), 'script must call /members/me to get bot identity');
  assert.ok(script.includes('bot_id'), 'script must use bot_id from /members/me for author/dedupe checks');
});

test('Layer 2: script whitelist exactly matches MAPPED_REASONS from error-reply.ts — both directions (I5)', () => {
  const script = getFailureStepScript();
  // Extract quoted patterns from the is_allowed_reason case block (after "case "$1" in")
  const caseBlock = /case "\$1" in\n([\s\S]*?)return 0/.exec(script)?.[1] ?? '';
  const casePatterns = [...caseBlock.matchAll(/"([^"]+)"/g)].map((m) => m[1]!).sort();
  const mappedSorted = [...MAPPED_REASONS].sort();
  assert.deepEqual(
    casePatterns,
    mappedSorted,
    'script case patterns must equal MAPPED_REASONS exactly (add/remove in both places)',
  );
});

test('Layer 2: script checks board id against job board ids (I6)', () => {
  const script = getFailureStepScript();
  assert.ok(script.includes('.data.board.id'), 'script must read .data.board.id from the action');
  assert.ok(script.includes('JOBS_BOARD_ID'), 'script must check against JOBS_BOARD_ID');
  assert.ok(script.includes('PROFILES_BOARD_ID'), 'script must check against PROFILES_BOARD_ID');
  assert.ok(script.includes('SYSTEM_BOARD_ID'), 'script must check against SYSTEM_BOARD_ID');
});

test('Layer 2: Reply on failure step env includes board id vars (I6)', () => {
  const steps = getDoc().jobs['handle']?.steps ?? [];
  const step = steps.find((s) => s.name === 'Reply on failure');
  assert.ok(step?.env, 'Reply on failure step must have env');
  assert.ok('JOBS_BOARD_ID' in step.env!, 'JOBS_BOARD_ID must be in Reply on failure env');
  assert.ok('PROFILES_BOARD_ID' in step.env!, 'PROFILES_BOARD_ID must be in Reply on failure env');
  assert.ok('SYSTEM_BOARD_ID' in step.env!, 'SYSTEM_BOARD_ID must be in Reply on failure env');
});
