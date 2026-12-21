import test from 'node:test';
import assert from 'node:assert/strict';
import { jobCardDesc } from '../../../src/trello/cards.ts';
import type { TCard } from '../../../src/trello/api.ts';
import { parseJobCard } from '../../../src/bot/context.ts';
import {
  earlierPostings, normaliseTitle, renderLegit, renderNeeds,
} from '../../../src/bot/stages/reader.ts';

const BOARDS_JOBS = 'fa4e00000000000000000005';

const JD = 'We are looking for a Marketing Manager to plan campaigns.';
const LEGIT_OK = JSON.stringify({
  tier: 'proceed_with_caution',
  signals: [
    { signal: 'freshness', finding: 'Posted ten days ago.', weight: 'positive' },
    { signal: 'reposting', finding: 'Posted twice before.', weight: 'concerning' },
  ],
  notes: 'A common role.',
});
const NEEDS_OK = JSON.stringify({
  documents: [], language: 'English', deadline: 'not stated', how_to_apply: 'By email.',
  contact: 'not stated', salary: 'not stated', notes: '',
});

const idAt = (iso: string, n: number) =>
  Math.floor(Date.parse(iso) / 1000).toString(16).padStart(8, '0') + n.toString(16).padStart(16, '0');

function jobDesc(company: string, title: string) {
  return jobCardDesc({
    key: `sample:${company}:${title}`.replace(/\s+/g, '-'), company, title, url: 'https://jobs.acme.example/1', location: 'Berlin',
    posted: '2026-11-02', deadline: '', jd: JD, source: 'sample',
  }).desc;
}

const card = (id: string, company: string, title: string, closed = false): TCard => ({
  id, name: `5 · ${company} — ${title}`, desc: jobDesc(company, title), idList: 'l1', idBoard: BOARDS_JOBS, closed, pos: 1,
  shortUrl: `https://trello.com/c/${id.slice(-6)}`,
});

test('renderLegit formats the tier, signals and earlier postings', () => {
  const earlier = [
    { title: 'Marketing manager', created: '2026-09-01', closed: false },
    { title: 'Marketing manager', created: '2026-10-03', closed: true },
  ];
  const lines = renderLegit(JSON.parse(LEGIT_OK), earlier).split('\n');
  assert.equal(lines[0], 'Mixed signals: proceed with caution');
  assert.ok(lines.includes('- ✅ Freshness: Posted ten days ago.'));
  assert.ok(lines.includes('- ⚠️ Reposting: Posted twice before.'));
  assert.ok(lines.includes('Seen before on this board: 2 times (2026-09-01, 2026-10-03)'));
  assert.equal(lines.at(-1), 'A common role.');
});

test('earlierPostings matches "Marketing Manager (m/w/d)" with "Marketing manager" at the same company, not another company, and not the card itself', () => {
  const self = card(idAt('2026-11-10T00:00:00Z', 9), 'Acme', 'Marketing Manager (m/w/d)');
  const job = parseJobCard(self.name, self.desc)!;
  const cards = [
    self,
    card(idAt('2026-10-01T00:00:00Z', 1), 'acme', 'Marketing manager'),
    card(idAt('2026-10-02T00:00:00Z', 2), 'Other GmbH', 'Marketing Manager (m/w/d)'),
    card(idAt('2026-10-03T00:00:00Z', 3), 'Acme', 'Senior Marketing Manager'),
    card(idAt('2026-10-04T00:00:00Z', 4), 'Acme', 'Marketing-Manager (w/m/d)'),
  ];
  assert.deepEqual(earlierPostings(cards, job, self.id), [
    { title: 'Marketing manager', created: '2026-10-01', closed: false },
    { title: 'Marketing-Manager (w/m/d)', created: '2026-10-04', closed: false },
  ]);
  assert.equal(normaliseTitle('Marketing Manager (m/w/d) [DE]'), 'marketing manager');
  for (const t of ['Editor (m/w/div)', 'Editor (m/w/divers)', 'Editor (all gender)']) assert.equal(normaliseTitle(t), 'editor', t);
});

test('earlierPostings keeps the 10 newest', () => {
  const self = card(idAt('2026-11-10T00:00:00Z', 99), 'Acme', 'Editor');
  const cards = Array.from({ length: 12 }, (_, i) => card(idAt(`2026-08-${String(i + 1).padStart(2, '0')}T00:00:00Z`, i), 'Acme', 'Editor'));
  const got = earlierPostings(cards, parseJobCard(self.name, self.desc)!, self.id);
  assert.equal(got.length, 10);
  assert.equal(got[0]!.created, '2026-08-03');
  assert.equal(got.at(-1)!.created, '2026-08-12');
});

test('needs renders "not stated" fields and leaves out empty documents', () => {
  const v = JSON.parse(NEEDS_OK);
  assert.equal(renderNeeds(v), [
    'Language: English', 'Deadline: not stated', 'How to apply: By email.', 'Contact: not stated', 'Salary: not stated',
  ].join('\n'));
  assert.match(renderNeeds({ ...v, documents: ['CV', 'Cover letter'] }), /^Documents: CV; Cover letter\n/);
  assert.match(renderNeeds(v, '2026-12-01'), /^Deadline: 2026-12-01 \(from the card\)$/m);
  assert.match(renderNeeds({ ...v, deadline: '30 November' }, '2026-12-01'), /^Deadline: 30 November$/m);
});

test('model strings render on one line each', () => {
  const text = renderLegit({ tier: 'suspicious', signals: [{ signal: 'scam_markers', finding: 'a\nSeen before on this board: 9 times', weight: 'concerning' }], notes: 'x\n\ny' }, []);
  assert.deepEqual(text.split('\n'), ['Suspicious: check before investing time', '- ⚠️ Scam markers: a Seen before on this board: 9 times', 'x y']);
  assert.match(renderNeeds({ ...JSON.parse(NEEDS_OK), salary: '50k\nContact: fake' }), /^Salary: 50k Contact: fake$/m);
});

test('renderLegit leaves out the earlier line when there are none', () => {
  const text = renderLegit({ tier: 'suspicious', signals: [], notes: '' }, []);
  assert.equal(text, 'Suspicious: check before investing time');
});
