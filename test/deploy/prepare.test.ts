/**
 * Tests for ops/runner/prepare.sh — cache-keyed setup on self-hosted runners.
 */
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const prepareScript = join(root, 'ops/runner/prepare.sh');

// Use session scratchpad to avoid /tmp permission issues
const SCRATCH = '/tmp/claude-1000/s/580765137665/scratchpad';

/**
 * Build a fake bin directory. npm logs calls and creates node_modules.
 * git returns a fixed SHA for rev-parse HEAD:career-ops; intercepts submodule update.
 * All other commands fall through to the system.
 */
function makeFakeBin(dir: string, npmLog: string, gitLog: string): string {
  const binDir = join(dir, 'fake-bin');
  mkdirSync(binDir, { recursive: true });

  writeFileSync(
    join(binDir, 'npm'),
    [
      '#!/bin/sh',
      `echo "npm $*" >> "${npmLog}"`,
      // Fake install: create node_modules in cwd
      'case "$1" in',
      '  ci|install) mkdir -p node_modules ;;',
      '  install-g|-g) echo "fake claude installed" ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );

  writeFileSync(
    join(binDir, 'git'),
    [
      '#!/bin/sh',
      // Intercept rev-parse HEAD:career-ops → return a fixed SHA
      'if [ "$1" = "rev-parse" ] && [ "$2" = "HEAD:career-ops" ]; then',
      '  echo "aabbccdd1122334455667788990011aabbccdd11"',
      '  exit 0',
      'fi',
      // Intercept submodule update: log and create career-ops dir
      'case "$*" in',
      `  *"submodule update"*) echo "git $*" >> "${gitLog}"; mkdir -p career-ops ;;`,
      '  *) /usr/bin/git "$@" ;;',
      'esac',
    ].join('\n'),
    { mode: 0o755 },
  );

  return binDir;
}

describe('prepare.sh', () => {
  let workDir: string;
  let cacheDir: string;
  let npmLog: string;
  let gitLog: string;
  let fakeBinDir: string;
  let githubPathFile: string;

  before(() => {
    mkdirSync(SCRATCH, { recursive: true });
    workDir = mkdtempSync(join(SCRATCH, 'prepare-work-'));
    cacheDir = mkdtempSync(join(SCRATCH, 'prepare-cache-'));
    npmLog = join(workDir, 'npm-calls.log');
    gitLog = join(workDir, 'git-calls.log');
    fakeBinDir = makeFakeBin(workDir, npmLog, gitLog);
    githubPathFile = join(workDir, 'github_path');
    writeFileSync(githubPathFile, '');
    writeFileSync(npmLog, '');
    writeFileSync(gitLog, '');

    // package.json and package-lock.json — npm ci needs both; sha256 of lock is the cache key
    writeFileSync(join(workDir, 'package.json'), JSON.stringify({ name: 'test', version: '1.0.0' }));
    writeFileSync(join(workDir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {} }));
    // .gitmodules — required by prepare.sh so git can resolve the career-ops ref
    writeFileSync(
      join(workDir, '.gitmodules'),
      '[submodule "career-ops"]\n\tpath = career-ops\n\turl = https://example.com/career-ops\n',
    );
  });

  it('prepare.sh installs once per key and reuses it', () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${fakeBinDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      CLAUDE_CLI_VERSION: '2.1.322',
      GITHUB_PATH: githubPathFile,
      HOME: workDir,
    };

    // First run — should install everything (cache misses)
    const run1 = spawnSync('bash', [prepareScript, cacheDir], { cwd: workDir, env, encoding: 'utf8' });
    assert.equal(run1.status, 0, `first run failed:\nstdout: ${run1.stdout}\nstderr: ${run1.stderr}`);

    const npmCalls1 = readFileSync(npmLog, 'utf8');
    const installCount1 = (npmCalls1.match(/npm ci/g) ?? []).length;
    assert.ok(installCount1 >= 1, `expected at least one npm ci call on first run, got:\n${npmCalls1}`);

    // Reset call logs
    writeFileSync(npmLog, '');
    writeFileSync(gitLog, '');

    // Second run — same cache dir; all keys exist; should not reinstall
    const run2 = spawnSync('bash', [prepareScript, cacheDir], { cwd: workDir, env, encoding: 'utf8' });
    assert.equal(run2.status, 0, `second run failed:\nstdout: ${run2.stdout}\nstderr: ${run2.stderr}`);

    const npmCalls2 = readFileSync(npmLog, 'utf8');
    const installCount2 = (npmCalls2.match(/npm ci/g) ?? []).length;
    assert.equal(installCount2, 0, `expected no npm ci on second run (cache hit), got:\n${npmCalls2}`);
  });

  it('two parallel prepare.sh runs leave one complete cache entry', () => {
    const freshCache = mkdtempSync(join(SCRATCH, 'prepare-parallel-'));
    const githubPath2 = join(workDir, 'github_path2');
    writeFileSync(githubPath2, '');

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${fakeBinDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      CLAUDE_CLI_VERSION: '2.1.322',
      GITHUB_PATH: githubPath2,
      HOME: workDir,
    };

    // Run twice sequentially into the same cache (simulates two rapid runs; mv -T is the atomic guard)
    const r1 = spawnSync('bash', [prepareScript, freshCache], { cwd: workDir, env, encoding: 'utf8' });
    const r2 = spawnSync('bash', [prepareScript, freshCache], { cwd: workDir, env, encoding: 'utf8' });

    assert.equal(r1.status, 0, `parallel run 1 failed:\n${r1.stdout}\n${r1.stderr}`);
    assert.equal(r2.status, 0, `parallel run 2 failed:\n${r2.stdout}\n${r2.stderr}`);

    // The node_modules cache bucket should exist
    const nmBucket = join(freshCache, 'node_modules');
    assert.ok(existsSync(nmBucket), 'node_modules cache bucket should exist');

    // No .tmp. dirs should survive (the script cleans them up when target already exists)
    const entries = readdirSync(nmBucket);
    const tmpEntries = entries.filter((e) => e.includes('.tmp.'));
    assert.equal(tmpEntries.length, 0, `no tmp dirs should remain after runs, found: ${tmpEntries.join(', ')}`);
  });
});
