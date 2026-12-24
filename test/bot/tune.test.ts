import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceCardFor } from '../../src/bot/tune.ts';
import { testConfig } from '../support/user-config.ts';

const cfg = testConfig({
  settings: {
    timezone: 'UTC', providers: ['gemini'], scoring_cap: 150, min_score: 4,
    linkedin: false, allowed_members: [], bot_keyword: '/bot',
    caps: { model_per_day: 30, model_per_card_per_day: 8, research_per_day: 10, static_per_day: 100 },
  },
  dream: 'Events work in Berlin.', cv: 'CV here.', personalDetails: [],
});

// ── sourceCardFor ─────────────────────────────────────────────────────────────

test('sourceCardFor: PLACE_DROPPED → where card', () => {
  const c = sourceCardFor('PLACE_DROPPED', cfg, null);
  assert.ok(c !== null);
  assert.equal(c!.name, 'Where & how I work');
  assert.equal(c!.url, 'https://trello.com/c/where');
});

test('sourceCardFor: PLACE_NOT_KEPT → where card', () => {
  const c = sourceCardFor('PLACE_NOT_KEPT', cfg, null);
  assert.ok(c !== null);
  assert.equal(c!.name, 'Where & how I work');
});

test('sourceCardFor: EMPLOYMENT → contract card', () => {
  const c = sourceCardFor('EMPLOYMENT', cfg, null);
  assert.ok(c !== null);
  assert.equal(c!.name, 'Contract & visa');
});

test('sourceCardFor: COMPANY_EXCLUDED → never card', () => {
  const c = sourceCardFor('COMPANY_EXCLUDED', cfg, null);
  assert.ok(c !== null);
  assert.equal(c!.name, 'Never these companies or words');
});

test('sourceCardFor: TEXT_EXCLUDED → never card', () => {
  const c = sourceCardFor('TEXT_EXCLUDED', cfg, null);
  assert.ok(c !== null);
  assert.equal(c!.name, 'Never these companies or words');
});

test('sourceCardFor: TITLE_EXCLUDED with no profile → first active profile roles card', () => {
  const c = sourceCardFor('TITLE_EXCLUDED', cfg, null);
  assert.ok(c !== null);
  assert.equal(c!.name, "Role names I'd take");
  assert.equal(c!.url, 'https://trello.com/c/roles');
});

test('sourceCardFor: TITLE_NOT_INCLUDED with matching profile name → that profile roles card', () => {
  const c = sourceCardFor('TITLE_NOT_INCLUDED', cfg, 'Default');
  assert.ok(c !== null);
  assert.equal(c!.name, "Role names I'd take");
});

test('sourceCardFor: TITLE_EXCLUDED with unknown profile → falls back to first active', () => {
  const c = sourceCardFor('TITLE_EXCLUDED', cfg, 'NonExistent');
  assert.ok(c !== null);
  assert.equal(c!.name, "Role names I'd take");
});

test('sourceCardFor: EXPIRED → null (no config card for expiry)', () => {
  const c = sourceCardFor('EXPIRED', cfg, null);
  assert.equal(c, null);
});

test('sourceCardFor: unknown rule → null', () => {
  const c = sourceCardFor('SCORE_BELOW_MIN', cfg, null);
  assert.equal(c, null);
});
