import test from 'node:test';
import assert from 'node:assert/strict';
import { makeCardCheck, CHECK_WORST_MS } from '../../src/bot/net.ts';
import { DEFAULT_QUICK_RETRIES } from '../../src/pipeline/sources/linkedin.ts';
import { jobCardDesc } from '../../src/trello/cards.ts';
import type { TCard } from '../../src/trello/api.ts';

function makeLinkedInCard(slug: string): TCard {
  return {
    id: `card-${slug}`, name: `7 · Co — Role`, idList: 'list1', idBoard: 'board1', pos: 100, closed: false,
    desc: jobCardDesc({ key: `test:co:${slug}`, company: 'Co', title: 'Role', url: `https://www.linkedin.com/jobs/view/${slug}/`, location: 'Berlin', posted: '', deadline: '', jd: 'Job.', source: 'test' }).desc,
    shortUrl: `https://trello.com/c/${slug}`,
    list: { id: 'list1', name: 'Nov 10 · 01:00' },
  } as unknown as TCard;
}

function makeOtherCard(url: string): TCard {
  return {
    id: 'card-other', name: `7 · Co — Role`, idList: 'list1', idBoard: 'board1', pos: 100, closed: false,
    desc: jobCardDesc({ key: 'test:co:role', company: 'Co', title: 'Role', url, location: 'Berlin', posted: '', deadline: '', jd: 'Job.', source: 'test' }).desc,
    shortUrl: 'https://trello.com/c/other',
    list: { id: 'list1', name: 'Nov 10 · 01:00' },
  } as unknown as TCard;
}

// ── LinkedIn quick-retry ─────────────────────────────────────────────────────

test('makeCardCheck: LinkedIn blocked then active → open after retry', async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const checkFn = async () => {
    calls++;
    if (calls === 1) return { verdict: 'unknown' as const, reason: 'rate limited', blocked: true as const };
    return { verdict: 'open' as const, reason: 'live' };
  };

  const check = makeCardCheck(checkFn, {
    sleep: async (ms) => { sleeps.push(ms); },
    deadline: () => Date.now() + 60_000,
  });

  const result = await check(makeLinkedInCard('123'));
  assert.equal(result.verdict, 'open', 'retried and got open');
  assert.equal(calls, 2, 'called twice (initial + 1 retry)');
  assert.equal(sleeps.length, 1, 'one sleep between retries');
  assert.ok(sleeps[0]! >= 5_000 && sleeps[0]! <= 10_000, `sleep should be 5-10s, got ${sleeps[0]}`);
});

test('makeCardCheck: LinkedIn always blocked → unknown after all retries exhausted', async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const checkFn = async () => { calls++; return { verdict: 'unknown' as const, reason: 'rate limited', blocked: true as const }; };

  const check = makeCardCheck(checkFn, {
    sleep: async (ms) => { sleeps.push(ms); },
    deadline: () => Date.now() + 60_000,
  });

  const result = await check(makeLinkedInCard('456'));
  assert.equal(result.verdict, 'unknown');
  assert.equal(calls, DEFAULT_QUICK_RETRIES + 1, `initial + ${DEFAULT_QUICK_RETRIES} retries = ${DEFAULT_QUICK_RETRIES + 1} calls`);
  assert.equal(sleeps.length, DEFAULT_QUICK_RETRIES);
});

test('makeCardCheck: non-LinkedIn unknown → no retry', async () => {
  let calls = 0;
  const checkFn = async () => { calls++; return { verdict: 'unknown' as const, reason: 'page down' }; };

  const check = makeCardCheck(checkFn, {
    sleep: async () => { throw new Error('sleep should not be called'); },
  });

  const result = await check(makeOtherCard('https://acme.example/job'));
  assert.equal(result.verdict, 'unknown');
  assert.equal(calls, 1, 'no retry for non-LinkedIn URLs');
});

test('makeCardCheck: LinkedIn unknown without blocked flag → no retry (insufficient_content, login wall, etc.)', async () => {
  let calls = 0;
  const checkFn = async () => { calls++; return { verdict: 'unknown' as const, reason: 'insufficient content' }; };

  const check = makeCardCheck(checkFn, {
    sleep: async () => { throw new Error('sleep should not be called'); },
    deadline: () => Date.now() + 60_000,
  });

  const result = await check(makeLinkedInCard('no-block'));
  assert.equal(result.verdict, 'unknown');
  assert.equal(calls, 1, 'no retry when blocked flag is absent');
});

test('makeCardCheck: deadline prevents retry when not enough time remains', async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const checkFn = async () => { calls++; return { verdict: 'unknown' as const, reason: 'blocked', blocked: true as const }; };

  // Deadline is only 5s away — not enough for waitMs (5-10s) + CHECK_WORST_MS (35s)
  const deadline = Date.now() + 5_000;
  const check = makeCardCheck(checkFn, {
    sleep: async (ms) => { sleeps.push(ms); },
    deadline: () => deadline,
  });

  const result = await check(makeLinkedInCard('789'));
  assert.equal(result.verdict, 'unknown');
  assert.equal(calls, 1, 'only initial call, no retry');
  assert.equal(sleeps.length, 0, 'no sleep when deadline too close');
});

test('makeCardCheck: retry that would overrun deadline is not started', async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const checkFn = async () => { calls++; return { verdict: 'unknown' as const, reason: 'blocked', blocked: true as const }; };

  // Deadline is exactly CHECK_WORST_MS + min waitMs - 1 ms away → still not enough
  const deadline = Date.now() + CHECK_WORST_MS + 5_000 - 1;
  const check = makeCardCheck(checkFn, {
    sleep: async (ms) => { sleeps.push(ms); },
    deadline: () => deadline,
  });

  const result = await check(makeLinkedInCard('overrun'));
  assert.equal(result.verdict, 'unknown');
  assert.equal(calls, 1, 'only initial call; retry would not leave enough time for a full check');
  assert.equal(sleeps.length, 0, 'no sleep when deadline margin insufficient');
});

test('makeCardCheck: card with no link returns unknown without calling checkFn', async () => {
  let calls = 0;
  const checkFn = async () => { calls++; return { verdict: 'open' as const, reason: 'live' }; };

  const check = makeCardCheck(checkFn);
  const noLinkCard = { ...makeLinkedInCard('x'), desc: 'No link here' } as unknown as TCard;
  const result = await check(noLinkCard);
  assert.equal(result.verdict, 'unknown');
  assert.equal(calls, 0, 'checkFn not called without a URL');
});
