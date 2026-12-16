/**
 * Sanity checks for ops/runner shell scripts.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../../', import.meta.url));
const runnerDir = join(root, 'ops/runner');

const shellScripts = readdirSync(runnerDir)
  .filter((f) => f.endsWith('.sh'))
  .map((f) => join(runnerDir, f));

const allFiles = readdirSync(runnerDir).map((f) => join(runnerDir, f));

// IAP range explicitly allow-listed: 35.235.240.0/20 is a documented GCP value.
const IAP_ALLOWLIST = /35\.235\.240\.0\/20/g;

// Patterns that must not appear in any ops/runner file.
const SENSITIVE = /ghp_|github_pat_|AIza|ocid1\./;
// IP address pattern — four dotted octets.
const IP_PATTERN = /\b\d{1,3}(\.\d{1,3}){3}\b/;

describe('ops/runner shell scripts', () => {
  it('at least one script exists', () => assert.ok(shellScripts.length > 0, 'no .sh files found'));

  for (const script of shellScripts) {
    const name = script.split('/').pop()!;

    it(`${name}: passes bash -n syntax check`, () => {
      const r = spawnSync('bash', ['-n', script], { encoding: 'utf-8' });
      assert.strictEqual(r.status, 0, r.stderr);
    });
  }
});

describe('ops/runner files: no sensitive content', () => {
  for (const file of allFiles) {
    const name = file.split('/').pop()!;

    it(`${name}: no token or cloud-key patterns`, () => {
      const content = readFileSync(file, 'utf-8');
      assert.doesNotMatch(content, SENSITIVE, `${name} contains a sensitive token pattern`);
    });

    it(`${name}: no IP addresses (IAP range 35.235.240.0/20 excepted)`, () => {
      const content = readFileSync(file, 'utf-8');
      const stripped = content.replace(IAP_ALLOWLIST, '');
      assert.doesNotMatch(stripped, IP_PATTERN, `${name} contains an unexpected IP address`);
    });
  }
});
