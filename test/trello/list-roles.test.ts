import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isProfileListName,
  isCanonicalProfileListName,
  isSystemListName,
  isRunsListName,
  isSharedListName,
  stripProfilePrefix,
  stripProfileEmoji,
  PROFILE_EMOJI,
  SHARED_LIST_NAMES,
} from '../../src/trello/list-roles.ts';
import { LISTS } from '../../src/config/cards.ts';

// ── isProfileListName ─────────────────────────────────────────────────────────

test('isProfileListName: true for 👤 prefix', () => {
  assert.ok(isProfileListName('👤 My profile'));
  assert.ok(isProfileListName('👤Climate projects'));
  assert.ok(isProfileListName(`${PROFILE_EMOJI} Any name`));
  assert.ok(isProfileListName('👤 Profile: Coordination & events'));
});

test('isProfileListName: false without prefix', () => {
  assert.ok(!isProfileListName('My profile'));
  assert.ok(!isProfileListName('⚙️ System'));
  assert.ok(!isProfileListName(''));
});

// ── isCanonicalProfileListName ────────────────────────────────────────────────

test('isCanonicalProfileListName: true for 👤 Profile: <name>', () => {
  assert.ok(isCanonicalProfileListName('👤 Profile: Coordination & events'));
  assert.ok(isCanonicalProfileListName('👤 profile: lowercase'));          // case-insensitive
  assert.ok(isCanonicalProfileListName('👤 PROFILE: uppercase'));
  assert.ok(isCanonicalProfileListName('👤 Profile:No space after colon')); // space after colon optional
  assert.ok(isCanonicalProfileListName('👤\uFE0F Profile: with FE0F'));     // U+FE0F variation selector
  assert.ok(isCanonicalProfileListName('👤  Profile: extra space'));        // extra spaces around
});

test('isCanonicalProfileListName: false for non-canonical forms', () => {
  assert.ok(!isCanonicalProfileListName('👤 My profile'));       // legacy: no "Profile:"
  assert.ok(!isCanonicalProfileListName('My profile'));           // no emoji
  assert.ok(!isCanonicalProfileListName(''));
  assert.ok(!isCanonicalProfileListName('⚙️ System'));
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

test('isSharedListName: true for exact shared list names (bare)', () => {
  assert.ok(isSharedListName(LISTS.dealBreakers));
  assert.ok(isSharedListName(LISTS.niceToHave));
  assert.ok(isSharedListName(LISTS.aboutMe));
});

test('isSharedListName: true for 👤-prefixed shared list names (new canonical)', () => {
  assert.ok(isSharedListName(`👤 ${LISTS.dealBreakers}`));
  assert.ok(isSharedListName(`👤 ${LISTS.niceToHave}`));
  assert.ok(isSharedListName(`👤 ${LISTS.aboutMe}`));
  assert.ok(isSharedListName(`\u{1F464}\uFE0F ${LISTS.dealBreakers}`)); // with U+FE0F
});

test('isSharedListName: case-insensitive (like the rest of the reader)', () => {
  assert.ok(isSharedListName('deal-breakers'));
  assert.ok(isSharedListName('DEAL-BREAKERS'));
  assert.ok(isSharedListName('👤 nice to have'));
  assert.ok(isSharedListName('👤 NICE TO HAVE'));
});

test('isSharedListName: false for other names', () => {
  assert.ok(!isSharedListName('👤 My profile'));
  assert.ok(!isSharedListName('👤 Profile: My profile'));
  assert.ok(!isSharedListName('⚙️ System'));
  assert.ok(!isSharedListName('Not a shared list'));
});

test('SHARED_LIST_NAMES contains all three shared list names', () => {
  assert.ok(SHARED_LIST_NAMES.has(LISTS.dealBreakers));
  assert.ok(SHARED_LIST_NAMES.has(LISTS.niceToHave));
  assert.ok(SHARED_LIST_NAMES.has(LISTS.aboutMe));
  assert.equal(SHARED_LIST_NAMES.size, 3);
});

// ── stripProfileEmoji ─────────────────────────────────────────────────────────

test('stripProfileEmoji: removes 👤 (with or without FE0F) and surrounding whitespace', () => {
  assert.equal(stripProfileEmoji('👤 My profile'), 'My profile');
  assert.equal(stripProfileEmoji('👤  Climate projects'), 'Climate projects');
  assert.equal(stripProfileEmoji('👤Climate'), 'Climate');
  assert.equal(stripProfileEmoji('\u{1F464}\uFE0F My profile'), 'My profile'); // U+FE0F
});

test('stripProfileEmoji: returns trimmed original without emoji prefix', () => {
  assert.equal(stripProfileEmoji('My profile'), 'My profile');
  assert.equal(stripProfileEmoji('⚙️ System'), '⚙️ System');
  assert.equal(stripProfileEmoji(''), '');
});

// ── stripProfilePrefix ────────────────────────────────────────────────────────

test('stripProfilePrefix: strips 👤 and "Profile:" from canonical form', () => {
  assert.equal(stripProfilePrefix('👤 Profile: Coordination & events'), 'Coordination & events');
  assert.equal(stripProfilePrefix('👤 profile: lowercase'), 'lowercase'); // case-insensitive
  assert.equal(stripProfilePrefix('👤 PROFILE: uppercase'), 'uppercase');
  assert.equal(stripProfilePrefix('👤 Profile:No space'), 'No space');   // space after colon optional
  assert.equal(stripProfilePrefix('👤\uFE0F Profile: with FE0F'), 'with FE0F'); // U+FE0F
  assert.equal(stripProfilePrefix('👤  Profile: extra spaces'), 'extra spaces');
});

test('stripProfilePrefix: strips only 👤 from legacy form (no "Profile:")', () => {
  assert.equal(stripProfilePrefix('👤 My profile'), 'My profile');
  assert.equal(stripProfilePrefix('👤  Climate projects'), 'Climate projects'); // extra space
  assert.equal(stripProfilePrefix('👤Climate'), 'Climate'); // no space
});

test('stripProfilePrefix: leaves names without prefix unchanged', () => {
  assert.equal(stripProfilePrefix('My profile'), 'My profile');
  assert.equal(stripProfilePrefix('⚙️ System'), '⚙️ System');
  assert.equal(stripProfilePrefix(''), '');
});
