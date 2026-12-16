import test, { beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchLinkedinJd, fetchLinkedinSearch, LinkedInBlocked, LinkedInProxyDown, linkedinFetch, parseCards, parseJobPosting, resetLinkedinJdBudget, linkedinStats, linkedinReportLine, resetLinkedinStats, appendLinkedinStepSummary } from '../../../src/pipeline/sources/linkedin.ts';
import { jobKey } from '../../../src/pipeline/keys.ts';

const searchHtml = readFileSync(new URL('../../fixtures/linkedin-search.html', import.meta.url), 'utf8');
const jobHtml = readFileSync(new URL('../../fixtures/linkedin-job.html', import.meta.url), 'utf8');

type FetchResult = { ok: boolean; status: number; text: () => Promise<string> };
const ok = (body: string) => async (): Promise<FetchResult> => ({ ok: true, status: 200, text: async () => body });
const res = (status: number, body = ''): FetchResult => ({ ok: status < 400, status, text: async () => body });
const noSleep = async (_ms: number): Promise<void> => {};

test('parseCards reads the real guest-search response', () => {
  const cards = parseCards(searchHtml);
  assert.equal(cards.length, 3);
  assert.match(cards[0]!.id, /^\d{8,}$/);
  assert.ok(cards[0]!.title.length > 3);
  assert.ok(cards[0]!.company.length > 1);
  assert.match(cards[0]!.url, /^https:\/\/www\.linkedin\.com\/jobs\/view\/\d+\/$/);
  assert.match(cards[0]!.posted, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(!/[<>]/.test(cards[0]!.title + cards[0]!.company + cards[0]!.location));
});

test('parseJobPosting extracts the description of a real posting, not the page chrome', () => {
  const text = parseJobPosting(jobHtml);
  assert.ok(text.length > 500, `len ${text.length}`);
  assert.ok(!/Join now|Sign in|Anmelden/i.test(text.slice(0, 300)));
  assert.equal(parseJobPosting('<html>authwall</html>'), '');
});

test('LinkedIn job urls become linkedin:<id> keys, with or without slug and tracking', () => {
  assert.equal(jobKey('https://www.linkedin.com/jobs/view/4476236349/'), 'linkedin:4476236349');
  assert.equal(jobKey('https://de.linkedin.com/jobs/view/projektassistenz-w-m-d-at-bundesamt-4476236349?position=1&pageNum=0'), 'linkedin:4476236349');
});

test('search: paginates until empty, dedups across queries, marks remote searches, sleeps between requests', async () => {
  const urls: string[] = [];
  let n = 0;
  const fetchImpl = async (u: string): Promise<FetchResult> => {
    urls.push(u);
    return { ok: true, status: 200, text: async () => (n++ % 2 === 0 ? searchHtml : '') };
  };
  let sleeps = 0;
  const rows = await fetchLinkedinSearch(
    { recency_days: 3, max_pages_per_query: 3, delay_seconds: 2, queries: ['A', 'B'], searches: [{ location: 'Berlin, Germany' }, { location: 'European Union', remote: true, queries: ['C'] }] },
    { fetchImpl, sleep: async () => { sleeps++; }, log() {} },
  );
  assert.equal(rows.length, 3);                      // same 3 cards every time → deduped
  assert.ok(urls.some((u) => u.includes('f_WT=2') && u.includes('European%20Union')));
  assert.ok(!urls.filter((u) => u.includes('Berlin')).some((u) => u.includes('f_WT')));
  assert.ok(urls[0]!.includes('f_TPR=r259200'));
  assert.ok(sleeps >= 3);
  assert.equal(rows.errors.length, 0);
});

test('a block is waited out with growing waits and the same request is retried', async () => {
  const seq = [429, 429, 200, 200];
  const waits: number[] = [];
  const urls: string[] = [];
  const fetchImpl = async (u: string): Promise<FetchResult> => {
    urls.push(u);
    const st = seq.shift() ?? 200;
    return res(st, st === 200 ? (urls.length === 3 ? searchHtml : '') : '');
  };
  const rows = await fetchLinkedinSearch(
    { queries: ['A'], max_pages_per_query: 1, block_waits_minutes: [1, 3, 7], delay_seconds: 0, quick_retries: 0 },
    { fetchImpl, sleep: async (ms) => { waits.push(ms); }, log() {}, random: () => 0.5 },
  );
  assert.equal(rows.length, 3);
  assert.equal(rows.errors.length, 0);
  assert.deepEqual(waits.filter((w) => w >= 60000), [60000, 180000]);        // 1 min, then 3 min (jitter midpoint)
  assert.equal(urls[0], urls[1]);
  assert.equal(urls[1], urls[2]);                                             // same request each time
});

test('a block that never lifts: waits are used up, the source stops, collected jobs are kept and the error is reported', async () => {
  let calls = 0;
  const waits: number[] = [];
  const fetchImpl = async (): Promise<FetchResult> => (++calls === 1 ? res(200, searchHtml) : res(999));
  const rows = await fetchLinkedinSearch(
    { queries: ['A', 'B', 'C'], max_pages_per_query: 2, block_waits_minutes: [1, 2], delay_seconds: 0, quick_retries: 0 },
    { fetchImpl, sleep: async (ms) => { waits.push(ms); }, log() {}, random: () => 0.5 },
  );
  assert.equal(rows.length, 3);
  assert.match(rows.errors[0]!.error, /rate limited/);
  assert.equal(calls, 1 + 3);                        // first ok, then the blocked request tried 1 + 2 retries, then stop
  assert.equal(waits.filter((w) => w >= 60000).length, 2);
});

test('the overall time budget is respected even if retries remain', async () => {
  const rows = await fetchLinkedinSearch(
    { queries: ['A'], block_waits_minutes: [30, 30], max_total_minutes: 1, delay_seconds: 0, quick_retries: 0 },
    { fetchImpl: async () => res(429), sleep: async () => { throw new Error('must not sleep 30 minutes'); }, log() {}, random: () => 0.5 },
  );
  assert.equal(rows.length, 0);
  assert.match(rows.errors[0]!.error, /no time left/);
});

test('a transient 5xx is retried once quickly; a persistent non-block error only skips that query', async () => {
  let calls = 0;
  const fetchImpl = async (): Promise<FetchResult> => {
    calls++;
    return calls <= 2 ? res(500) : res(200, calls === 3 ? searchHtml : '');
  };
  const rows = await fetchLinkedinSearch(
    { queries: ['A', 'B'], max_pages_per_query: 1, delay_seconds: 0 },
    { fetchImpl, sleep: async () => {}, log() {}, random: () => 0.5 },
  );
  assert.equal(rows.length, 3);
  assert.equal(rows.errors.length, 1);   // query A: 500 twice → recorded; query B ok
});

test('descriptions: a block is waited out up to the budget, then switched off for the run (jobs retried tomorrow)', async () => {
  resetLinkedinJdBudget();
  const waits: number[] = [];
  const blocked = async (): Promise<FetchResult> => res(429);
  const a = await fetchLinkedinJd('1', { fetchImpl: blocked, sleep: async (ms) => { waits.push(ms); }, maxWaitMin: 5, random: () => 0.5, log() {} });
  assert.equal(a, null);
  assert.ok(waits.some((w) => w >= 60000));
  let calls = 0;
  const b = await fetchLinkedinJd('2', { fetchImpl: async () => { calls++; return res(200, jobHtml); }, sleep: noSleep, log() {} });
  assert.equal(b, null);
  assert.equal(calls, 0);     // disabled: not even tried
  resetLinkedinJdBudget();
  assert.ok(await fetchLinkedinJd('3', { fetchImpl: ok(jobHtml), sleep: noSleep, log() {} }));
  resetLinkedinJdBudget();
});

test('descriptions: a block is not waited out past the run deadline', async () => {
  resetLinkedinJdBudget();
  const waits: number[] = [];
  const r = await fetchLinkedinJd('1', {
    fetchImpl: async () => res(429), sleep: async (ms) => { waits.push(ms); }, maxWaitMin: 20, random: () => 0.5, log() {},
    deadline: Date.now() + 1000,
  });
  assert.equal(r, null);
  assert.ok(!waits.some((w) => w >= 60000), `waited ${waits.join(', ')} ms`);
  resetLinkedinJdBudget();
});

test('a search block also switches descriptions off (same host, same block)', async () => {
  resetLinkedinJdBudget();
  await fetchLinkedinSearch(
    { queries: ['A'], block_waits_minutes: [], delay_seconds: 0 },
    { fetchImpl: async () => res(429), sleep: async () => {}, log() {}, random: () => 0.5 },
  );
  let calls = 0;
  assert.equal(
    await fetchLinkedinJd('9', { fetchImpl: async () => { calls++; return res(200, jobHtml); }, sleep: noSleep, log() {} }),
    null,
  );
  assert.equal(calls, 0);
  resetLinkedinJdBudget();
});

test('JD fetches are capped per process; over the cap returns null so the job is retried later', async () => {
  resetLinkedinJdBudget();
  const a = await fetchLinkedinJd('1', { fetchImpl: ok(jobHtml), sleep: noSleep, cap: 2 });
  const b = await fetchLinkedinJd('2', { fetchImpl: ok(jobHtml), sleep: noSleep, cap: 2 });
  const c = await fetchLinkedinJd('3', { fetchImpl: ok(jobHtml), sleep: noSleep, cap: 2 });
  assert.ok(a && b);
  assert.equal(c, null);
  resetLinkedinJdBudget();
  assert.equal(await fetchLinkedinJd('4', { fetchImpl: async () => res(429), sleep: noSleep }), null);
  resetLinkedinJdBudget();
});

test('429 twice then 200 → quick retries succeed; all sleeps 5-10 s, none ≥ 60 s', async () => {
  const seq = [429, 429, 200, 200];
  const waits: number[] = [];
  const logs: string[] = [];
  const fetchImpl = async (): Promise<FetchResult> => res(seq.shift() ?? 200, seq.length <= 1 ? searchHtml : '');
  const rows = await fetchLinkedinSearch(
    { queries: ['A'], max_pages_per_query: 1, delay_seconds: 0 },
    { fetchImpl, sleep: async (ms) => { waits.push(ms); }, log: (m) => logs.push(m), random: () => 0.5 },
  );
  assert.equal(rows.length, 3);
  assert.equal(rows.errors.length, 0);
  const blockWaits = waits.filter((w) => w < 60000 && w >= 5000);
  assert.equal(blockWaits.length, 2);                        // two quick sleeps
  assert.ok(!waits.some((w) => w >= 60000), `unexpected long wait: ${waits.join(', ')}`);
  assert.ok(logs.some((l) => /quick retry 1\/4/.test(l)));
  assert.ok(logs.some((l) => /quick retry 2\/4/.test(l)));
});

test('persistent 429 → after 4 quick retries, enters long waits (old behaviour still applies)', async () => {
  const waits: number[] = [];
  let calls = 0;
  const fetchImpl = async (): Promise<FetchResult> => { calls++; return res(429); };
  const rows = await fetchLinkedinSearch(
    { queries: ['A'], max_pages_per_query: 1, block_waits_minutes: [1, 2], delay_seconds: 0 },
    { fetchImpl, sleep: async (ms) => { waits.push(ms); }, log() {}, random: () => 0.5 },
  );
  assert.equal(rows.length, 0);
  assert.match(rows.errors[0]!.error, /rate limited/);
  // 4 quick-retry sleeps + 2 long-wait sleeps + 1 final throw (no sleep) = 7 calls
  assert.equal(calls, 4 + 2 + 1);
  assert.equal(waits.filter((w) => w < 60000 && w >= 5000).length, 4);  // 4 quick
  assert.equal(waits.filter((w) => w >= 60000).length, 2);               // 2 long
});

test('quick_retries: 0 → old behaviour, first sleep is the long wait', async () => {
  const waits: number[] = [];
  const fetchImpl = async (): Promise<FetchResult> => res(429);
  await fetchLinkedinSearch(
    { queries: ['A'], max_pages_per_query: 1, block_waits_minutes: [1], delay_seconds: 0, quick_retries: 0 },
    { fetchImpl, sleep: async (ms) => { waits.push(ms); }, log() {}, random: () => 0.5 },
  );
  assert.ok(waits[0]! >= 60000, `first sleep should be long, got ${waits[0]}`);
  assert.ok(!waits.some((w) => w >= 5000 && w < 60000), 'no quick sleep expected');
});

test('search: a 429 mid-search is quick-retried; all pages collected', async () => {
  // query A: page 0 ok, page 1 429 then 200; query B: page 0 ok
  const seq: Array<() => FetchResult> = [
    () => res(200, searchHtml),   // A page 0
    () => res(429),               // A page 1 first attempt
    () => res(200, ''),           // A page 1 retry → empty (no more pages)
    () => res(200, searchHtml),   // B page 0
    () => res(200, ''),           // B page 1
  ];
  const waits: number[] = [];
  const fetchImpl = async (): Promise<FetchResult> => (seq.shift() ?? (() => res(200, '')))();
  const rows = await fetchLinkedinSearch(
    { queries: ['A', 'B'], max_pages_per_query: 2, delay_seconds: 0 },
    { fetchImpl, sleep: async (ms) => { waits.push(ms); }, log() {}, random: () => 0.5 },
  );
  assert.equal(rows.length, 3);                             // deduped across both queries
  assert.equal(rows.errors.length, 0);
  assert.ok(waits.some((w) => w >= 5000 && w < 60000));    // at least one quick sleep
  assert.ok(!waits.some((w) => w >= 60000));               // no long wait
});

describe('stats', () => {
  beforeEach(() => { resetLinkedinStats(); resetLinkedinJdBudget(); });

  test('counts are exact for a scripted search fetch', async () => {
    // A: page 0 → 429, 429, 200 (cleared by quick retry attempt 2)
    // B: page 0 → 429 ×5, 200 (4 quick retries exhausted → 1 long wait → 200)
    const seqA = [429, 429, 200];
    const seqB = [429, 429, 429, 429, 429, 200];
    let call = 0;
    const fetchImpl = async (): Promise<FetchResult> => {
      call++;
      const st = call <= 3 ? (seqA.shift() ?? 200) : (seqB.shift() ?? 200);
      return res(st, st === 200 ? searchHtml : '');
    };
    await fetchLinkedinSearch(
      { queries: ['A', 'B'], max_pages_per_query: 1, block_waits_minutes: [1], delay_seconds: 0 },
      { fetchImpl, sleep: async () => {}, log() {}, random: () => 0.5 },
    );
    const s = linkedinStats();
    assert.equal(s.requests, 9);                    // 3 (A) + 6 (B)
    assert.equal(s.blocks, 7);                      // 2 (A) + 5 (B)
    assert.equal(s.blockedRequests, 2);             // 1 URL for A + 1 URL for B
    assert.deepEqual(s.clearsByAttempt, { 2: 1 });  // A cleared at quick attempt 2; B cleared by long wait
    assert.equal(s.longWaits, 1);                   // B: 1 long sleep
    assert.equal(s.quickSleepMs, 6 * 7500);         // 2 (A) + 4 (B) quick sleeps, (5+0.5*5)*1000=7500 each
    assert.equal(s.longSleepMs, 60000);             // 1 * 60000 * (0.85+0.5*0.3) = 60000
    assert.equal(s.failed, 0);
    assert.equal(s.searchStopped, '');
    assert.equal(s.descriptionsStopped, '');
  });

  test('formatter output matches expected shape (blocked answers on N requests, search + descriptions status)', async () => {
    // A: page 0 → 429, 200 (cleared by quick retry attempt 1)
    const seq = [429, 200, 200];
    const fetchImpl = async (): Promise<FetchResult> => res(seq.shift() ?? 200, seq.length <= 1 ? searchHtml : '');
    await fetchLinkedinSearch(
      { queries: ['A'], max_pages_per_query: 1, delay_seconds: 0 },
      { fetchImpl, sleep: async () => {}, log() {}, random: () => 0.5 },
    );
    const line = linkedinReportLine();
    // 2 HTTP calls, 1 blocked answer on 1 request, cleared by quick retry @1
    assert.match(line, /^linkedin: 2 requests, 1 blocked answers on 1 requests \(1 cleared by quick retry: 1@1\)/);
    assert.ok(line.includes('search: ok'), line);
    assert.ok(line.includes('descriptions: ok'), line);
  });

  test('empty when no LinkedIn requests were made', () => {
    assert.equal(linkedinReportLine(), '');
  });

  test('search block sets both searchStopped and descriptionsStopped', async () => {
    await fetchLinkedinSearch(
      { queries: ['A'], block_waits_minutes: [], delay_seconds: 0, quick_retries: 0 },
      { fetchImpl: async () => res(429), sleep: async () => {}, log() {}, random: () => 0.5 },
    );
    const line = linkedinReportLine();
    assert.ok(line.includes('search: stopped:'), line);
    assert.ok(line.includes('descriptions: stopped: skipped: search blocked'), line);
  });

  test('quick_retries: 0 in search propagates to fetchLinkedinJd; first sleep is the long wait', async () => {
    // Run search with quick_retries: 0; this sets jdQuickRetries to 0 for the rest of the run
    await fetchLinkedinSearch(
      { queries: ['A'], max_pages_per_query: 1, block_waits_minutes: [1], delay_seconds: 0, quick_retries: 0 },
      { fetchImpl: async () => res(200, searchHtml), sleep: async () => {}, log() {}, random: () => 0.5 },
    );
    // No stats reset here — that would also reset jdQuickRetries back to the default
    const waits: number[] = [];
    await fetchLinkedinJd('1', {
      fetchImpl: async () => res(429), sleep: async (ms) => { waits.push(ms); },
      maxWaitMin: 5, random: () => 0.5, log() {},
    });
    assert.ok(waits[0]! >= 60000, `expected first sleep to be long wait, got ${waits[0]}`);
    assert.ok(!waits.some((w) => w >= 5000 && w < 60000), 'no quick sleep expected');
  });

  test('appendLinkedinStepSummary writes a markdown section to the given file', async () => {
    const seq = [429, 200, 200];
    const fetchImpl = async (): Promise<FetchResult> => res(seq.shift() ?? 200, seq.length <= 1 ? searchHtml : '');
    await fetchLinkedinSearch(
      { queries: ['A'], max_pages_per_query: 1, delay_seconds: 0 },
      { fetchImpl, sleep: async () => {}, log() {}, random: () => 0.5 },
    );
    const dir = mkdtempSync(join(tmpdir(), 'linkedin-test-'));
    const summaryFile = join(dir, 'summary.md');
    try {
      appendLinkedinStepSummary(summaryFile);
      const content = readFileSync(summaryFile, 'utf8');
      assert.ok(content.includes('## LinkedIn'), `no heading in: ${content}`);
      assert.ok(content.includes('linkedin: '), `no stats line in: ${content}`);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  test('a proxy-down error is counted as 1 request, 1 block, 1 failed; no retries', async () => {
    const rows = await fetchLinkedinSearch(
      { queries: ['A'], block_waits_minutes: [1, 3], delay_seconds: 0 },
      {
        fetchImpl: () => { throw new LinkedInProxyDown('proxy down: connection refused'); },
        sleep: async () => { throw new Error('must not sleep'); },
        log() {},
      },
    );
    assert.equal(rows.length, 0);
    assert.match(rows.errors[0]!.error, /proxy/i);
    const s = linkedinStats();
    assert.equal(s.requests, 1);
    assert.equal(s.blocks, 1);
    assert.equal(s.blockedRequests, 1);
    assert.equal(s.failed, 1);
  });
});

test('LinkedInBlocked is an Error subclass', () => {
  const e = new LinkedInBlocked('blocked');
  assert.ok(e instanceof Error);
  assert.ok(e instanceof LinkedInBlocked);
  assert.equal(e.message, 'blocked');
});

test('linkedinFetch without a proxy is global fetch', () => {
  assert.equal(linkedinFetch({}), fetch);
});

test('linkedinFetch routes requests through LINKEDIN_PROXY', async () => {
  // undici's ProxyAgent uses CONNECT tunneling (proxyTunnel: true by default) even for plain-HTTP
  // targets. The mock proxy handles CONNECT, then replies to the inner HTTP request so we can
  // reconstruct "GET http://host/path" from the tunnel target + inner request line.
  const { createServer } = await import('node:http');
  let sawRequest = '';
  const srv = createServer();
  srv.on('connect', (req, socket) => {
    const host = (req.url ?? '').replace(/:80$/, ''); // "example.test:80" → "example.test"
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    socket.once('data', (data) => {
      const firstLine = data.toString().split('\r\n')[0] ?? '';  // "GET /x HTTP/1.1"
      const [method, path] = firstLine.split(' ');
      sawRequest = `${method} http://${host}${path}`;            // "GET http://example.test/x"
      socket.write('HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\nproxy-body');
      socket.end();
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address() as { port: number };
  try {
    const fetchFn = linkedinFetch({ LINKEDIN_PROXY: `http://127.0.0.1:${port}` });
    const response = await fetchFn('http://example.test/x');
    const body = await response.text();
    assert.equal(sawRequest, 'GET http://example.test/x');
    assert.equal(body, 'proxy-body');
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('search: a dead proxy stops LinkedIn at once, no block waits', async () => {
  const bigSleeps: number[] = [];
  const rows = await fetchLinkedinSearch(
    { queries: ['A'], block_waits_minutes: [1, 3, 7], delay_seconds: 0 },
    {
      fetchImpl: () => { throw new LinkedInProxyDown('proxy connection refused'); },
      sleep: async (ms) => { if (ms >= 60000) bigSleeps.push(ms); },
      log() {},
    },
  );
  assert.equal(bigSleeps.length, 0, 'must not wait after a proxy-down error');
  assert.equal(rows.length, 0);
  assert.match(rows.errors[0]!.error, /proxy/i);
});

test('no proxy: network ECONNRESET from LinkedIn gets one transient retry, not a proxy-down stop', async () => {
  // Without a proxy, ECONNRESET from LinkedIn must follow the existing transient-retry path
  // (one quick retry, per-query error) — not map to LinkedInProxyDown and stop the whole search.
  let calls = 0;
  const sleeps: number[] = [];
  const rows = await fetchLinkedinSearch(
    { queries: ['A'], block_waits_minutes: [1, 3], delay_seconds: 0 },
    {
      fetchImpl: () => {
        calls++;
        const inner = Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
        throw Object.assign(new TypeError('fetch failed'), { cause: inner });
      },
      sleep: async (ms) => { sleeps.push(ms); },
      log() {},
    },
  );
  assert.equal(calls, 2, 'initial attempt + one transient retry');
  assert.ok(!sleeps.some((ms) => ms >= 60000), 'no long block waits');
  assert.ok(!rows.errors.some((e) => /proxy/i.test(e.error)), 'not treated as proxy-down');
  assert.equal(rows.length, 0);
});

test('proxy + ECONNREFUSED on connect → immediate stop, no block waits (real mapping)', async () => {
  // Uses linkedinFetch itself so proxyDownMessage is exercised on the real undici error shape.
  const { createServer } = await import('node:http');
  const tmpSrv = createServer();
  await new Promise<void>((r) => tmpSrv.listen(0, '127.0.0.1', r));
  const { port } = tmpSrv.address() as { port: number };
  await new Promise<void>((r) => tmpSrv.close(() => r())); // port now closed → ECONNREFUSED

  const bigSleeps: number[] = [];
  const rows = await fetchLinkedinSearch(
    { queries: ['A'], block_waits_minutes: [1, 3, 7], delay_seconds: 0 },
    {
      fetchImpl: linkedinFetch({ LINKEDIN_PROXY: `http://127.0.0.1:${port}` }),
      sleep: async (ms) => { if (ms >= 60000) bigSleeps.push(ms); },
      log() {},
    },
  );
  assert.equal(bigSleeps.length, 0, 'must not wait after proxy-down');
  assert.equal(rows.length, 0);
  assert.match(rows.errors[0]!.error, /proxy/i);
});

test('proxy CONNECT 502 → LinkedInProxyDown (real mapping)', async () => {
  // Exercises the UND_ERR_ABORTED / 'Proxy response (502)' path in proxyDownMessage.
  const { createServer } = await import('node:http');
  const srv = createServer();
  srv.on('connect', (_req, socket) => {
    socket.write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    socket.end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address() as { port: number };
  try {
    const fetchFn = linkedinFetch({ LINKEDIN_PROXY: `http://127.0.0.1:${port}` });
    await assert.rejects(() => fetchFn('http://example.test/x'), LinkedInProxyDown);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});
