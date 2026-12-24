import test from 'node:test';
import assert from 'node:assert/strict';
import { CATALOGUE, RouterOutputSchema, matchStatic } from '../../src/bot/catalogue.ts';

test('catalogue has exactly the spec rows', () => {
  assert.deepEqual(CATALOGUE.map((s) => [s.id, s.verbs[0], s.stage, s.router]), [
    ['check_posting', 'check', 'code', 'auto'],
    ['explain_filter', 'why', 'reader', 'auto'],
    ['refresh_board', 'refresh', 'code', 'auto'],
    ['show_last_run', 'last', 'code', 'auto'],
    ['start_run', 'run', 'code', 'auto'],
    ['refilter_column', 'refilter', 'reader', 'auto'],
    ['why_here', 'why-here', 'reader', 'auto'],
    ['would_pass', 'would-pass', 'reader', 'auto'],
    ['not_for_me', 'not-for-me', 'reader', 'auto'],
    ['similar_titles', 'similar-titles', 'reader', 'auto'],
  ]);
});

test('no verb is claimed twice, and none collides with a builtin', () => {
  const verbs = CATALOGUE.flatMap((s) => s.verbs);
  assert.equal(new Set(verbs).size, verbs.length);
  for (const b of ['help']) assert.ok(!verbs.includes(b), b);
});

const ok = (action: unknown, reply = '') => RouterOutputSchema.safeParse({ reply, action }).success;

test('router output: unknown action id rejected', () => {
  assert.equal(ok({ id: 'delete_board', args: {} }), false);
});

test('router output: extra key rejected', () => {
  assert.equal(RouterOutputSchema.safeParse({ reply: '', action: null, note: 'x' }).success, false);
  assert.equal(ok({ id: 'check_posting', args: {}, extra: 1 }), false);
  assert.equal(ok({ id: 'check_posting', args: { url: 'https://example.com' } }), false);
  assert.equal(ok({ id: 'company_research', args: {} }), false, 'company_research removed');
  assert.equal(ok({ id: 'record_feedback', args: { text: 'x' } }), false, 'record_feedback removed');
});

test('router output: null action with reply accepted', () => {
  assert.equal(ok(null, 'It scored 7 because of the German requirement.'), true);
  assert.equal(ok(null, 'x'.repeat(4001)), false);
});

test('router output: argument sets are closed', () => {
  assert.equal(ok({ id: 'explain_filter', args: { link: 'not a url' } }), false);
  assert.equal(ok({ id: 'explain_filter', args: { link: 'https://jobs.example.com/1' } }), true);
  assert.equal(ok({ id: 'explain_filter', args: { link: 'javascript:alert(1)' } }), false);
  assert.equal(ok({ id: 'refilter_column', args: {} }), true);
  assert.equal(ok({ id: 'refilter_column', args: { list: 'fa4e00000000000000000005' } }), false, 'list is no longer in schema');
  assert.equal(ok({ id: 'refilter_column', args: { text: 'something' } }), false, 'extra key rejected');
  assert.equal(ok({ id: 'start_run', args: {} }), true);
  assert.equal(ok({ id: 'start_run', args: { extra: 'x' } }), false, 'start_run extra key rejected');
});

const T = { botUsername: 'bot', keyword: '/bot' };

const action = (comment: string) => {
  const m = matchStatic(comment, T);
  assert.equal(m.kind, 'action', JSON.stringify(m));
  return m as Extract<typeof m, { kind: 'action' }>;
};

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

test('matchStatic: "@bot what is this?" → none', () => {
  assert.deepEqual(matchStatic('@bot what is this?', T), { kind: 'none' });
  assert.deepEqual(matchStatic('open', T), { kind: 'none' });
  assert.deepEqual(matchStatic('hey @bot open', T), { kind: 'none' });
  assert.deepEqual(matchStatic('@botany open', T), { kind: 'none' });
  assert.deepEqual(matchStatic('@bot constructor', T), { kind: 'none' });
  assert.deepEqual(matchStatic('@bot toString', T), { kind: 'none' });
  assert.deepEqual(matchStatic('@bot yes, but what about the salary?', T), { kind: 'none' });
  assert.deepEqual(matchStatic('@bot check now please', T), { kind: 'none' });
});

test('matchStatic: yes and no go to the router (not builtins)', () => {
  assert.deepEqual(matchStatic('@bot yes', T), { kind: 'none' });
  assert.deepEqual(matchStatic('@BOT No', T), { kind: 'none' });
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
  // feedback and company are gone; they go to the router as free text.
  assert.deepEqual(matchStatic('@bot feedback Too senior', T), { kind: 'none' });
  assert.deepEqual(matchStatic('@bot cv', T), { kind: 'none' });
  assert.deepEqual(matchStatic('@bot company news', T), { kind: 'none' });
  assert.deepEqual(action('@bot refilter').args, {});
  assert.equal(matchStatic('@bot refilter fa4e00000000000000000005', T).kind, 'none');
  assert.deepEqual(matchStatic('@bot refilter this column please', T), { kind: 'none' });
  assert.deepEqual(action('@bot run').args, {});
});

test('matchStatic: a leading keyword works exactly like a leading @<botUsername>', () => {
  for (const cmd of ['CHECK', 'yes', 'No', 'help', 'feedback Too senior', 'why the rejection?', 'what is this?', 'run']) {
    assert.deepEqual(matchStatic(`/bot ${cmd}`, T), matchStatic(`@bot ${cmd}`, T), cmd);
    assert.deepEqual(matchStatic(`/BOT ${cmd}`, T), matchStatic(`@bot ${cmd}`, T), cmd);
  }
  // yes and no are no longer builtins: they go to the router.
  assert.deepEqual(matchStatic('\n  /bot yes', T), { kind: 'none' });
  assert.deepEqual(matchStatic('/botyes', T), { kind: 'none' });
  assert.deepEqual(matchStatic('please /bot check', T), { kind: 'none' });
  const jobs = { ...T, keyword: '/jobs' };
  assert.equal(matchStatic('/jobs run', jobs).kind, 'action');
  assert.deepEqual(matchStatic('/bot run', jobs), { kind: 'none' });
  assert.equal(matchStatic('@bot run', jobs).kind, 'action');
});

test('catalogue: every row has a non-empty about', () => {
  for (const s of CATALOGUE) assert.ok(s.about.trim().length > 0, s.id);
});
