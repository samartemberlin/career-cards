// Tests that Layer 2 (bot.yml "Reply on failure" step) uses the same marker format as marker.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import { load as yamlLoad } from 'js-yaml';
import { formatMarker } from '../../src/bot/marker.ts';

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
  const tmp = join(ROOT, '.superpowers', 'bot-failure-step.sh');
  writeFileSync(tmp, `#!/bin/bash\n${script}`);
  try {
    execSync(`${shellcheckPath} --severity=warning --shell=bash "${tmp}"`, { encoding: 'utf8' });
  } catch (e) {
    const output = (e as { stdout?: string; stderr?: string }).stdout ?? (e as Error).message;
    assert.fail(`shellcheck found issues:\n${output}`);
  } finally {
    unlinkSync(tmp);
  }
});
