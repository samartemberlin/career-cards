import test from 'node:test';
import assert from 'node:assert/strict';
import { CATALOGUE, RouterOutputSchema, matchStatic } from '../../src/bot/catalogue.ts';

test('catalogue has exactly the spec rows', () => {
  assert.deepEqual(CATALOGUE.map((s) => [s.id, s.verbs[0], s.stage, s.router]), [
    ['check_posting', 'check', 'reader', 'auto'],
    ['apply_needs', 'needs', 'reader', 'auto'],
    ['explain_fit', 'fit', 'advisor', 'auto'],
    ['cv_tips', 'cv', 'advisor', 'auto'],
    ['company_research', 'company', 'researcher', 'auto'],
    ['explain_filter', 'why', 'reader', 'auto'],
    ['record_feedback', 'feedback', 'code', 'confirm'],
    ['show_last_run', 'last', 'code', 'auto'],
    ['start_run', 'run', 'code', 'confirm'],
    ['refilter_column', 'refilter', 'reader', 'confirm'],
  ]);
});

test('no verb is claimed twice, and none collides with a builtin', () => {
  const verbs = CATALOGUE.flatMap((s) => s.verbs);
  assert.equal(new Set(verbs).size, verbs.length);
  for (const b of ['help', 'yes', 'no']) assert.ok(!verbs.includes(b), b);
});

const ok = (action: unknown, reply = '') => RouterOutputSchema.safeParse({ reply, action }).success;

test('router output: unknown action id rejected', () => {
  assert.equal(ok({ id: 'delete_board', args: {} }), false);
});

test('router output: extra key rejected', () => {
  assert.equal(RouterOutputSchema.safeParse({ reply: '', action: null, note: 'x' }).success, false);
  assert.equal(ok({ id: 'check_posting', args: {}, extra: 1 }), false);
  assert.equal(ok({ id: 'check_posting', args: { url: 'https://example.com' } }), false);
  assert.equal(ok({ id: 'company_research', args: { topic: 'news', more: true } }), false);
});

test('router output: company topic outside enum rejected', () => {
  assert.equal(ok({ id: 'company_research', args: { topic: 'stocks' } }), false);
  assert.equal(ok({ id: 'company_research', args: { topic: 'news' } }), true);
  const r = RouterOutputSchema.parse({ reply: '', action: { id: 'company_research', args: {} } });
  assert.deepEqual(r.action?.args, { topic: 'about' });
});

test('router output: null action with reply accepted', () => {
  assert.equal(ok(null, 'It scored 7 because of the German requirement.'), true);
  assert.equal(ok(null, 'x'.repeat(4001)), false);
});

test('router output: argument sets are closed', () => {
  assert.equal(ok({ id: 'explain_filter', args: { link: 'not a url' } }), false);
  assert.equal(ok({ id: 'explain_filter', args: { link: 'https://jobs.example.com/1' } }), true);
  assert.equal(ok({ id: 'explain_filter', args: { link: 'javascript:alert(1)' } }), false);
  assert.equal(ok({ id: 'record_feedback', args: { text: 'x'.repeat(2001) } }), false);
  assert.equal(ok({ id: 'record_feedback', args: { text: '' } }), false);
  assert.equal(ok({ id: 'refilter_column', args: {} }), true);
  assert.equal(ok({ id: 'refilter_column', args: { list: 'fa4e00000000000000000005' } }), true);
  assert.equal(ok({ id: 'refilter_column', args: { list: 'Applied' } }), false);
  assert.equal(ok({ id: 'refilter_column', args: { list: 'fa4e00000000000000000005', board: 'x' } }), false);
});

const T = { botUsername: 'bot', keyword: '/bot' };

const action = (comment: string) => {
  const m = matchStatic(comment, T);
  assert.equal(m.kind, 'action', JSON.stringify(m));
  return m as Extract<typeof m, { kind: 'action' }>;
};

test('matchStatic: "@bot company news" → company_research {topic:news}', () => {
  const m = action('@bot company news');
  assert.equal(m.spec.id, 'company_research');
  assert.deepEqual(m.args, { topic: 'news' });
  assert.deepEqual(action('@bot company').args, { topic: 'about' });
});

test('matchStatic: "@Bot CHECK" → check_posting', () => {
  const m = action('@Bot CHECK');
  assert.equal(m.spec.id, 'check_posting');
  assert.deepEqual(m.args, {});
});

test('matchStatic: German aliases go to the router (not static commands)', () => {
  for (const word of ['offen', 'echt', 'lebenslauf', 'firma', 'warum', 'prüfen', 'hilfe', 'ja', 'nein']) {
    assert.deepEqual(matchStatic(`@bot ${word}`, T), { kind: 'none' }, word);
    assert.deepEqual(matchStatic(`/bot ${word}`, T), { kind: 'none' }, word);
  }
});

test('matchStatic: "@bot company stocks" → none (router handles unknown topics)', () => {
  assert.deepEqual(matchStatic('@bot company stocks', T), { kind: 'none' });
});

test('matchStatic: "@bot what is this?" → none', () => {
  assert.deepEqual(matchStatic('@bot what is this?', T), { kind: 'none' });
  assert.deepEqual(matchStatic('open', T), { kind: 'none' });
  assert.deepEqual(matchStatic('hey @bot open', T), { kind: 'none' });
  assert.deepEqual(matchStatic('@botany open', T), { kind: 'none' });
  assert.deepEqual(matchStatic('@bot constructor', T), { kind: 'none' });
  assert.deepEqual(matchStatic('@bot toString', T), { kind: 'none' });
  assert.deepEqual(matchStatic('@bot yes, but what about the salary?', T), { kind: 'none' });
  assert.deepEqual(matchStatic('@bot fit why so low?', T), { kind: 'none' });
  assert.deepEqual(matchStatic('@bot check now please', T), { kind: 'none' });
});

test('matchStatic: "@bot yes" → builtin yes', () => {
  assert.deepEqual(matchStatic('@bot yes', T), { kind: 'builtin', name: 'yes' });
  assert.deepEqual(matchStatic('@BOT No', T), { kind: 'builtin', name: 'no' });
  assert.deepEqual(matchStatic('@bot help', T), { kind: 'builtin', name: 'help' });
});

test('matchStatic: the bot name is matched literally', () => {
  assert.equal(matchStatic('@career.bot check', { botUsername: 'career.bot', keyword: '/bot' }).kind, 'action');
  assert.deepEqual(matchStatic('@careerXbot check', { botUsername: 'career.bot', keyword: '/bot' }), { kind: 'none' });
});

test('matchStatic: arguments', () => {
  assert.deepEqual(action('@bot why https://jobs.example.com/42').args, { link: 'https://jobs.example.com/42' });
  // A bad URL after `why` goes to the router so the user gets a helpful reply, not a usage error.
  assert.equal(matchStatic('@bot why the rejection?', T).kind, 'none');
  assert.equal(matchStatic('/bot why is this job matching me', T).kind, 'none');
  assert.deepEqual(action('@bot feedback  Too senior,\nskip these. ').args, { text: 'Too senior,\nskip these.' });
  // `feedback` keeps bad_args: empty or over-limit text is a real usage error there.
  assert.equal(matchStatic('@bot feedback', T).kind, 'bad_args');
  assert.equal(matchStatic(`@bot feedback ${'x'.repeat(2001)}`, T).kind, 'bad_args');
  assert.deepEqual(action('@bot feedback why exactly is this here?').args, { text: 'why exactly is this here?' });
  assert.deepEqual(action('@bot refilter').args, {});
  assert.equal(matchStatic('@bot refilter fa4e00000000000000000005', T).kind, 'none');
  assert.deepEqual(matchStatic('@bot refilter this column please', T), { kind: 'none' });
});

test('matchStatic: a leading keyword works exactly like a leading @<botUsername>', () => {
  for (const cmd of ['company news', 'CHECK', 'yes', 'No', 'help', 'feedback  Too senior,\nskip these. ', 'why the rejection?', 'what is this?', 'fit why so low?']) {
    assert.deepEqual(matchStatic(`/bot ${cmd}`, T), matchStatic(`@bot ${cmd}`, T), cmd);
    assert.deepEqual(matchStatic(`/BOT ${cmd}`, T), matchStatic(`@bot ${cmd}`, T), cmd);
  }
  assert.deepEqual(matchStatic('\n  /bot yes', T), { kind: 'builtin', name: 'yes' });
  assert.deepEqual(matchStatic('/botyes', T), { kind: 'none' });
  assert.deepEqual(matchStatic('please /bot check', T), { kind: 'none' });
  const jobs = { ...T, keyword: '/jobs' };
  assert.deepEqual(matchStatic('/jobs no', jobs), { kind: 'builtin', name: 'no' });
  assert.deepEqual(matchStatic('/bot no', jobs), { kind: 'none' });
  assert.deepEqual(matchStatic('@bot no', jobs), { kind: 'builtin', name: 'no' });
});

test('catalogue: every row has a non-empty about', () => {
  for (const s of CATALOGUE) assert.ok(s.about.trim().length > 0, s.id);
});
