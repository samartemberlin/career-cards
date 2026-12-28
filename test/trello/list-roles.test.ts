import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isProfileListName,
  isSystemListName,
  isRunsListName,
  isSharedListName,
  stripProfilePrefix,
  PROFILE_EMOJI,
  SHARED_LIST_NAMES,
} from '../../src/trello/list-roles.ts';
import { LISTS } from '../../src/config/cards.ts';

// ── isProfileListName ─────────────────────────────────────────────────────────

test('isProfileListName: true for 👤 prefix', () => {
  assert.ok(isProfileListName('👤 My profile'));
  assert.ok(isProfileListName('👤Climate projects'));
  assert.ok(isProfileListName(`${PROFILE_EMOJI} Any name`));
});

test('isProfileListName: false without prefix', () => {
  assert.ok(!isProfileListName('My profile'));
  assert.ok(!isProfileListName('⚙️ System'));
  assert.ok(!isProfileListName(''));
});

// ── isSystemListName ─────────────────────────────────────────────────────────

test('isSystemListName: matches ⚙️ System in various forms', () => {
  assert.ok(isSystemListName('⚙️ System'));
  assert.ok(isSystemListName('⚙ System'));       // without FE0F variation selector
  assert.ok(isSystemListName('  ⚙️  System  ')); // extra spaces
  assert.ok(isSystemListName('⚙️ SYSTEM'));       // case-insensitive
  assert.ok(isSystemListName('system'));          // backward compat: no prefix
  assert.ok(isSystemListName('System'));
  assert.ok(isSystemListName('  system  '));
});

test('isSystemListName: false for non-system', () => {
  assert.ok(!isSystemListName('⚙️ Runs'));
  assert.ok(!isSystemListName('👤 System'));
  assert.ok(!isSystemListName('My system'));
});

// ── isRunsListName ────────────────────────────────────────────────────────────

test('isRunsListName: matches ⚙️ Runs in various forms', () => {
  assert.ok(isRunsListName('⚙️ Runs'));
  assert.ok(isRunsListName('⚙ Runs'));            // without FE0F
  assert.ok(isRunsListName('  ⚙️  Runs  '));      // extra spaces
  assert.ok(isRunsListName('⚙️ RUNS'));            // case-insensitive
  assert.ok(isRunsListName('runs'));               // backward compat: no prefix
  assert.ok(isRunsListName('Runs'));
  assert.ok(isRunsListName('  Runs  '));
});

test('isRunsListName: false for non-runs', () => {
  assert.ok(!isRunsListName('⚙️ System'));
  assert.ok(!isRunsListName('👤 Runs'));
  assert.ok(!isRunsListName('My runs'));
});

// ── isSharedListName ──────────────────────────────────────────────────────────

test('isSharedListName: true for exact shared list names', () => {
  assert.ok(isSharedListName(LISTS.dealBreakers));
  assert.ok(isSharedListName(LISTS.niceToHave));
  assert.ok(isSharedListName(LISTS.aboutMe));
});

test('isSharedListName: false for other names', () => {
  assert.ok(!isSharedListName('👤 My profile'));
  assert.ok(!isSharedListName('⚙️ System'));
  assert.ok(!isSharedListName('Not a shared list'));
});

test('SHARED_LIST_NAMES contains all three shared list names', () => {
  assert.ok(SHARED_LIST_NAMES.has(LISTS.dealBreakers));
  assert.ok(SHARED_LIST_NAMES.has(LISTS.niceToHave));
  assert.ok(SHARED_LIST_NAMES.has(LISTS.aboutMe));
  assert.equal(SHARED_LIST_NAMES.size, 3);
});

// ── stripProfilePrefix ────────────────────────────────────────────────────────

test('stripProfilePrefix: removes 👤 and trailing space', () => {
  assert.equal(stripProfilePrefix('👤 My profile'), 'My profile');
  assert.equal(stripProfilePrefix('👤  Climate projects'), 'Climate projects'); // extra space
  assert.equal(stripProfilePrefix('👤Climate'), 'Climate'); // no space
});

test('stripProfilePrefix: leaves names without prefix unchanged', () => {
  assert.equal(stripProfilePrefix('My profile'), 'My profile');
  assert.equal(stripProfilePrefix('⚙️ System'), '⚙️ System');
  assert.equal(stripProfilePrefix(''), '');
});
