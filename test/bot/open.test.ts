import test from 'node:test';
import assert from 'node:assert/strict';
import { apiLiveness, checkOpen } from '../../src/bot/open.ts';
import type { SafeResponse } from '../../src/net/safe-fetch.ts';

const FIXTURE = new URL('../fixtures/liveness-fake/api.mjs', import.meta.url).pathname;
const ENV = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };

// --- apiLiveness ---

test('apiLiveness: passes careerOpsEnv only (no TRELLO_TOKEN)', async () => {
  const result = await apiLiveness('https://8.8.8.8/env', {
    env: { ...ENV, TRELLO_TOKEN: 'secret', TRELLO_KEY: 'key' },
    script: FIXTURE,
  });
  assert.ok(result !== null, 'should return a result');
  assert.ok(!result!.reason.split(',').includes('TRELLO_TOKEN'), 'TRELLO_TOKEN must not reach the child');
  assert.ok(!result!.reason.split(',').includes('TRELLO_KEY'), 'TRELLO_KEY must not reach the child');
  assert.ok(result!.reason.split(',').includes('PATH'), 'PATH should be in env');
});

test('apiLiveness: bad JSON → null', async () => {
  const result = await apiLiveness('https://8.8.8.8/badjson', { env: ENV, script: FIXTURE });
  assert.equal(result, null);
});

test('apiLiveness: exit 1 → null', async () => {
  const result = await apiLiveness('https://8.8.8.8/exit1', { env: ENV, script: FIXTURE });
  assert.equal(result, null);
});

// --- checkOpen ---

const noFetch = (): Promise<SafeResponse> => { throw new Error('safeFetch must not be called'); };
const noApi = async (): Promise<null> => null;

test('checkOpen: api active → open, without fetching the page', async () => {
  const result = await checkOpen('https://8.8.8.8/active', {
    env: ENV,
    api: async () => ({ result: 'active', code: 'test_active', reason: 'ATS says live' }),
    fetch: noFetch,
  });
  assert.equal(result.verdict, 'open');
  assert.equal(result.reason, 'ATS says live');
});

test('checkOpen: api null, page 404 → closed (http_gone)', async () => {
  const result = await checkOpen('https://8.8.8.8/jobs/1', {
    env: ENV,
    api: noApi,
    fetch: async () => ({ ok: false, status: 404, url: 'https://8.8.8.8/jobs/1', text: 'Not Found' }),
  });
  assert.equal(result.verdict, 'closed');
  assert.match(result.reason, /HTTP 404/);
});

test('checkOpen: api null, page 200 with an apply button → open', async () => {
  const result = await checkOpen('https://8.8.8.8/jobs/2', {
    env: ENV,
    api: noApi,
    fetch: async () => ({
      ok: true,
      status: 200,
      url: 'https://8.8.8.8/jobs/2',
      text: '<html><body><h1>Engineer</h1>' +
        '<p>Join us.</p>'.repeat(20) +
        '<a class="apply-btn">Apply now</a></body></html>',
    }),
  });
  assert.equal(result.verdict, 'open');
});

test('checkOpen: api null, page 403 bot wall → unknown, never closed', async () => {
  const result = await checkOpen('https://8.8.8.8/jobs/3', {
    env: ENV,
    api: noApi,
    fetch: async () => ({ ok: false, status: 403, url: 'https://8.8.8.8/jobs/3', text: 'Forbidden' }),
  });
  assert.equal(result.verdict, 'unknown');
  assert.notEqual(result.verdict, 'closed');
});

test('checkOpen: api null, SPA page (insufficient_content) → unknown, not closed', async () => {
  // Pages that need JS render near-empty HTML. classifyLiveness returns
  // expired/insufficient_content — but that is ambiguous, not a real expiry signal.
  const result = await checkOpen('https://8.8.8.8/jobs/4', {
    env: ENV,
    api: noApi,
    fetch: async () => ({ ok: true, status: 200, url: 'https://8.8.8.8/jobs/4', text: '<html><body></body></html>' }),
  });
  assert.equal(result.verdict, 'unknown');
  assert.notEqual(result.verdict, 'closed');
});

test('checkOpen: blocked address → unknown, neither api nor fetch called', async () => {
  let apiCalled = false;
  let fetchCalled = false;
  const result = await checkOpen('http://10.0.0.5/jobs/1', {
    env: ENV,
    api: async () => { apiCalled = true; return null; },
    fetch: async () => { fetchCalled = true; return { ok: false, status: 0, url: '', text: '' }; },
  });
  assert.equal(result.verdict, 'unknown');
  assert.match(result.reason, /isn't public/);
  assert.equal(apiCalled, false, 'api must not be called for private address');
  assert.equal(fetchCalled, false, 'fetch must not be called for private address');
});

