import test from 'node:test';
import assert from 'node:assert/strict';
import { compiledFilter, isRemote, normEmployment, RULE_TEXT, traceFilter } from '../../src/compile/filter.ts';
import type { Compiled, CompiledProfile } from '../../src/compile/schema.ts';
import type { Job } from '../../src/pipeline/keys.ts';

const BASE_PROFILE: CompiledProfile = {
  name: 'Editor',
  search_terms: ['content editor'],
  title_include: ['editor', 'redakteur'],
  title_exclude: ['senior'],
  examples: [],
};

const BASE: Compiled = {
  places: { anywhere: false, keep: ['Germany', 'Deutschland', 'Berlin', 'Remote (EU)'], drop: [] },
  employment: { keep: [], remote_only: [] },
  linkedin_locations: [],
  company_exclude: [],
  text_exclude: [],
  languages: {},
  years_experience: null,
  profiles: [BASE_PROFILE],
  unused: [],
  problems: [],
};

function compiled(overrides: {
  places?: Partial<Compiled['places']>;
  employment?: Partial<Compiled['employment']>;
  company_exclude?: string[];
  text_exclude?: string[];
  profiles?: CompiledProfile[];
} = {}): Compiled {
  return {
    ...BASE,
    ...overrides,
    places: { ...BASE.places, ...(overrides.places ?? {}) },
    employment: { ...BASE.employment, ...(overrides.employment ?? {}) },
    profiles: overrides.profiles ?? BASE.profiles,
  };
}

function job(overrides: Partial<Job> = {}): Job {
  return { key: 'test:1', url: 'https://example.com/1', company: 'Acme GmbH', title: 'Content Editor', ...overrides };
}

const filter = (c: Compiled) => compiledFilter(c, ['Editor']);

test('passes: Content Editor in Berlin', () => {
  assert.equal(filter(compiled())(job({ location: 'Berlin, Germany' })), null);
});

test('passes: Content Editor location absent', () => {
  assert.equal(filter(compiled())(job({})), null);
});

test('PLACE_NOT_KEPT: Zürich, Switzerland', () => {
  assert.equal(filter(compiled())(job({ location: 'Zürich, Switzerland' })), 'PLACE_NOT_KEPT: "Zürich, Switzerland"');
});

test('PLACE_DROPPED: Munich, Germany', () => {
  const c = compiled({ places: { drop: ['Munich'] } });
  assert.equal(filter(c)(job({ location: 'Munich, Germany' })), 'PLACE_DROPPED: "Munich, Germany"');
});

test('passes: Chefredakteur in Berlin', () => {
  assert.equal(filter(compiled())(job({ title: 'Chefredakteur', location: 'Berlin, Germany' })), null);
});

test('TITLE_EXCLUDED: Senior Editor', () => {
  assert.equal(filter(compiled())(job({ title: 'Senior Editor', location: 'Berlin, Germany' })), 'TITLE_EXCLUDED: "Senior"');
});

test('TITLE_NOT_INCLUDED: Sales Manager in Berlin', () => {
  assert.equal(filter(compiled())(job({ title: 'Sales Manager', location: 'Berlin, Germany' })), 'TITLE_NOT_INCLUDED: "Sales Manager"');
});

test('COMPANY_EXCLUDED: Example Staffing GmbH', () => {
  const c = compiled({ company_exclude: ['Example Staffing'] });
  assert.equal(filter(c)(job({ company: 'Example Staffing GmbH' })), 'COMPANY_EXCLUDED: "Example Staffing"');
});

test('TEXT_EXCLUDED: unpaid in jd', () => {
  const c = compiled({ text_exclude: ['unpaid'] });
  assert.equal(filter(c)(job({ jd: 'This is an unpaid role' })), 'TEXT_EXCLUDED: "unpaid"');
});

test('REMOTE_NEEDS: Remote (EU), PART_TIME', () => {
  const c = compiled({ employment: { remote_only: ['full_time'] } });
  assert.equal(filter(c)(job({ location: 'Remote (EU)', employment_type: 'PART_TIME' })), 'REMOTE_NEEDS: "part_time"');
});

test('passes: Remote (EU), employment_type absent', () => {
  const c = compiled({ employment: { remote_only: ['full_time'] } });
  assert.equal(filter(c)(job({ location: 'Remote (EU)' })), null);
});

test('passes: Berlin, PART_TIME, remote_only full_time', () => {
  const c = compiled({ employment: { remote_only: ['full_time'] } });
  assert.equal(filter(c)(job({ location: 'Berlin', employment_type: 'PART_TIME' })), null);
});

test('EMPLOYMENT: Teilzeit', () => {
  const c = compiled({ employment: { keep: ['full_time'] } });
  assert.equal(filter(c)(job({ employment_type: 'Teilzeit' })), 'EMPLOYMENT: "part_time"');
});

test('passes: C++ Developer with title_include [C++]', () => {
  const c = compiled({ profiles: [{ ...BASE_PROFILE, title_include: ['C++'] }] });
  assert.equal(filter(c)(job({ title: 'C++ Developer', location: 'Berlin' })), null);
});

test('passes: Sales Manager when second profile includes sales', () => {
  const c = compiled({
    profiles: [
      BASE_PROFILE,
      { name: 'Sales', search_terms: ['sales'], title_include: ['sales'], title_exclude: [], examples: [] },
    ],
  });
  const f = compiledFilter(c, ['Editor', 'Sales']);
  assert.equal(f(job({ title: 'Sales Manager', location: 'Berlin' })), null);
});

test('passes: anywhere true, Tokyo', () => {
  const c = compiled({ places: { anywhere: true } });
  assert.equal(filter(c)(job({ location: 'Tokyo' })), null);
});

// isRemote
test('isRemote: Remote (EU) is remote', () => {
  assert.equal(isRemote('Remote (EU)'), true);
});

test('isRemote: Berlin is not remote', () => {
  assert.equal(isRemote('Berlin'), false);
});

// normEmployment
test('normEmployment: FULL_TIME → full_time', () => {
  assert.equal(normEmployment('FULL_TIME'), 'full_time');
});

test('normEmployment: PART_TIME → part_time', () => {
  assert.equal(normEmployment('PART_TIME'), 'part_time');
});

test('normEmployment: Teilzeit → part_time', () => {
  assert.equal(normEmployment('Teilzeit'), 'part_time');
});

test('normEmployment: undefined → null', () => {
  assert.equal(normEmployment(undefined), null);
});

test('normEmployment: unknown string → null', () => {
  assert.equal(normEmployment('something_else'), null);
});

test('normEmployment: "Vollzeit, Teilzeit" (comma-combined) → null', () => {
  assert.equal(normEmployment('Vollzeit, Teilzeit'), null);
});

test('normEmployment: "Vollzeit/Teilzeit" (slash-combined) → null', () => {
  assert.equal(normEmployment('Vollzeit/Teilzeit'), null);
});

test('passes: employment.keep part_time + "Vollzeit, Teilzeit" → ambiguous, not rejected', () => {
  const c = compiled({ employment: { keep: ['part_time'] } });
  assert.equal(filter(c)(job({ employment_type: 'Vollzeit, Teilzeit' })), null);
});

// RULE_TEXT
test('RULE_TEXT: PLACE_NOT_KEPT is exactly correct', () => {
  assert.equal(RULE_TEXT['PLACE_NOT_KEPT'], 'location not in your places');
});

test('bare "Remote" is kept; a ruled-out remote region is dropped first', () => {
  const c = compiled({ places: { keep: ['Remote', 'Berlin'], drop: ['United States'] } });
  assert.equal(filter(c)(job({ location: 'Remote' })), null);
  assert.equal(filter(c)(job({ location: 'Remote, United States' })), 'PLACE_DROPPED: "Remote, United States"');
});

test('normEmployment: befristet / fixed-term → temporary; Werkvertrag / contractor → contract', () => {
  assert.equal(normEmployment('befristet'), 'temporary');
  assert.equal(normEmployment('Befristet'), 'temporary');
  assert.equal(normEmployment('fixed-term'), 'temporary');
  assert.equal(normEmployment('Fixed term'), 'temporary');
  assert.equal(normEmployment('Werkvertrag'), 'contract');
  assert.equal(normEmployment('contractor'), 'contract');
  assert.equal(normEmployment('unbefristet'), null);
});

const places = () => compiled({ places: { keep: ['Berlin', 'Germany', 'Europe', 'Remote'], drop: ['London', 'UK', 'US', 'Munich'] } });

for (const location of [
  'Berlin · Germany · Munich · London · UK',
  'London, UK; Berlin, Germany',
  'London / Berlin',
  'London | Berlin',
  'UK • Berlin',
]) {
  test(`multi-location: kept because one listed place is wanted: ${location}`, () => {
    assert.equal(filter(places())(job({ location })), null);
  });
}

for (const location of ['Remote · US', 'US; Home office', 'London · Munich', 'London, UK', 'Remote - US']) {
  test(`multi-location: still dropped: ${location}`, () => {
    const c = compiled({ places: { keep: ['Berlin', 'Remote', 'Home office'], drop: ['London', 'UK', 'US', 'Munich'] } });
    assert.equal(filter(c)(job({ location })), `PLACE_DROPPED: "${location}"`);
  });
}

test('multi-location: anywhere keeps a job with one place that is not dropped', () => {
  const c = compiled({ places: { anywhere: true, keep: [], drop: ['London'] } });
  assert.equal(filter(c)(job({ location: 'London · Lisbon' })), null);
});

for (const location of [
  'Munich · Germany', 'München · Deutschland', 'US · Fully Remote', '100% Remote | US', 'US / Remote-first',
  'Remote job · US', 'US · Hybrid', 'London · On-site',
]) {
  test(`multi-location: a country after a dropped city, or a work-mode tag, does not rescue: ${location}`, () => {
    const c = compiled({ places: { keep: ['Berlin', 'Germany', 'Deutschland', 'Remote', 'Hybrid'], drop: ['Munich', 'München', 'London', 'US'] } });
    assert.equal(filter(c)(job({ location })), `PLACE_DROPPED: "${location}"`);
  });
}

for (const location of ['Munich · Germany · Berlin', 'Germany · Munich', 'Munich · Germany; Berlin · Germany']) {
  test(`multi-location: a country that is not that qualifier still counts: ${location}`, () => {
    const c = compiled({ places: { keep: ['Berlin', 'Germany'], drop: ['Munich'] } });
    assert.equal(filter(c)(job({ location })), null);
  });
}

test('multi-location: anywhere does not let a dropped city\'s own country rescue it', () => {
  const c = compiled({ places: { anywhere: true, keep: [], drop: ['London'] } });
  assert.equal(filter(c)(job({ location: 'London · United Kingdom' })), 'PLACE_DROPPED: "London · United Kingdom"');
});

for (const location of ['US · Germany', 'UK / Germany', 'US | Europe', 'United Kingdom · Germany', 'United States · Germany · Remote']) {
  test(`multi-location: one country listed after a dropped country still counts: ${location}`, () => {
    const c = compiled({ places: { keep: ['Germany', 'Europe', 'Remote'], drop: ['US', 'United States', 'UK', 'United Kingdom'] } });
    assert.equal(filter(c)(job({ location })), null);
  });
}

// --- traceFilter ---

test('RULE_TEXT: SCORE_BELOW_MIN exists', () => {
  assert.equal(RULE_TEXT['SCORE_BELOW_MIN'], 'score below your minimum');
});

test('traceFilter: passing job returns null reason, profile name, and passed entries', () => {
  const c = compiled({
    employment: { keep: ['full_time'] },
    text_exclude: ['unpaid'],
    profiles: [{
      name: 'Climate',
      search_terms: ['Projektmanager'],
      title_include: ['Projektmanager'],
      title_exclude: [],
      examples: [],
    }],
  });
  const tf = traceFilter(c, ['Climate']);
  const result = tf(job({
    location: 'Berlin, Germany',
    title: 'Projektmanager Klimaschutz',
    employment_type: 'FULL_TIME',
    jd: 'Some job text',
  }));
  assert.equal(result.reason, null);
  assert.equal(result.profile, 'Climate');
  assert.ok(result.passed.some((p) => /^place ".+" \(kept\)$/.test(p)), 'expected a place entry');
  assert.ok(result.passed.includes('no excluded words'), 'expected no-excluded-words entry');
  assert.ok(result.passed.some((p) => /\(accepted\)$/.test(p)), 'expected an employment entry');
  assert.ok(result.passed.some((p) => /^title ".+" \(role\)$/.test(p)), 'expected a title entry');
});

test('traceFilter: no location → no place entry in passed', () => {
  const c = compiled({
    profiles: [{ ...BASE_PROFILE, name: 'Editor', title_include: ['editor'], title_exclude: [], search_terms: [], examples: [] }],
  });
  const tf = traceFilter(c, ['Editor']);
  const result = tf(job({}));
  assert.equal(result.reason, null);
  assert.ok(!result.passed.some((p) => p.includes('(kept)')), 'no place entry when no location');
});

test('traceFilter: rejection returns reason, null profile, empty passed', () => {
  const tf = traceFilter(compiled(), ['Editor']);
  const result = tf(job({ location: 'Tokyo' }));
  assert.ok(result.reason !== null);
  assert.equal(result.profile, null);
  assert.deepEqual(result.passed, []);
});

test('traceFilter: compiledFilter returns traceFilter().reason (same behaviour)', () => {
  const c = compiled();
  const cf = compiledFilter(c, ['Editor']);
  const tf = traceFilter(c, ['Editor']);
  const j1 = job({ location: 'Berlin' });
  const j2 = job({ location: 'Tokyo' });
  assert.equal(cf(j1), tf(j1).reason);
  assert.equal(cf(j2), tf(j2).reason);
});
