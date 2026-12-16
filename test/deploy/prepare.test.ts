/**
 * Tests for ops/runner/prepare.sh — cache-keyed setup on self-hosted runners.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync,
  rmSync,
  lstatSync,
} from 'node:fs';
import { join } from 'node:path';
import { spawnSync, spawn, execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const prepareScript = join(root, 'ops/runner/prepare.sh');
const CLI_VERSION = '2.1.322';
const OPS_SHA = 'aabbccdd1122334455667788990011aabbccdd11';

// Resolve the real git before any PATH overrides so the fake falls through correctly.
const REAL_GIT = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();

/** Create a fake bin directory. npm honours --prefix; git mocks rev-parse and submodule update. */
function makeFakeBin(dir: string, npmLog: string, gitLog: string): string {
  const binDir = join(dir, 'fake-bin');
  mkdirSync(binDir, { recursive: true });

  // npm: parse --prefix from args; create node_modules/.bin there for ci; create bin/claude for install -g.
  // sleep in ci to let parallel runs overlap.
  writeFileSync(
    join(binDir, 'npm'),
    [
      '#!/bin/sh',
      `echo "npm $*" >> "${npmLog}"`,
      'prefix=""',
      'prev=""',
      'for arg in "$@"; do',
      '  if [ "$prev" = "--prefix" ]; then prefix="$arg"; fi',
      '  prev="$arg"',
      'done',
      'case "$1" in',
      '  ci)',
      '    dir="${prefix:-.}"',
      '    mkdir -p "$dir/node_modules/.bin"',
      '    touch "$dir/node_modules/.bin/.keep"',
      '    sleep 0.1',
      '    ;;',
      '  install)',
      '    if [ -n "$prefix" ]; then',
      '      mkdir -p "$prefix/bin"',
      `      printf '#!/bin/sh\\necho "claude ${CLI_VERSION}"\\n' > "$prefix/bin/claude"`,
      '      chmod +x "$prefix/bin/claude"',
      '    fi',
      '    ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );

  // git: return a fixed SHA for rev-parse HEAD:career-ops; intercept submodule update;
  // fall through to the real git (resolved at module load) for everything else.
  writeFileSync(
    join(binDir, 'git'),
    [
      '#!/bin/sh',
      'if [ "$1" = "rev-parse" ] && [ "$2" = "HEAD:career-ops" ]; then',
      `  echo "${OPS_SHA}"`,
      '  exit 0',
      'fi',
      'case "$*" in',
      `  *"submodule update"*)`,
      `    echo "git $*" >> "${gitLog}"`,
      '    mkdir -p career-ops',
      '    touch career-ops/scan.mjs',
      '    touch career-ops/.keep',
      '    ;;',
      `  *) "${REAL_GIT}" "$@" ;;`,
      'esac',
    ].join('\n'),
    { mode: 0o755 },
  );

  return binDir;
}

/** Populate a workspace directory with the minimum files prepare.sh needs. */
function makeWorkspace(dir: string): void {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'test', version: '1.0.0' }));
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {} }));
  writeFileSync(
    join(dir, '.gitmodules'),
    '[submodule "career-ops"]\n\tpath = career-ops\n\turl = https://example.com/career-ops\n',
  );
  // Simulate post-actions/checkout: career-ops exists as an uninitialised empty dir.
  mkdirSync(join(dir, 'career-ops'), { recursive: true });
}

/** Run prepare.sh synchronously; returns { status, stdout, stderr }. */
function runSync(
  cwd: string,
  cacheDir: string,
  env: NodeJS.ProcessEnv,
): { status: number; stdout: string; stderr: string } {
  const r = spawnSync('bash', [prepareScript, cacheDir], { cwd, env, encoding: 'utf8' });
  return { status: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

/** Run prepare.sh asynchronously; resolves when the process exits. */
function runAsync(
  cwd: string,
  cacheDir: string,
  env: NodeJS.ProcessEnv,
): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const out: string[] = [];
    const err: string[] = [];
    const proc = spawn('bash', [prepareScript, cacheDir], { cwd, env });
    proc.stdout.on('data', (d: Buffer) => out.push(d.toString()));
    proc.stderr.on('data', (d: Buffer) => err.push(d.toString()));
    proc.on('close', (code) => resolve({ status: code ?? 1, stdout: out.join(''), stderr: err.join('') }));
  });
}

describe('prepare.sh', () => {
  let workDir: string;
  let cacheDir: string;
  let npmLog: string;
  let gitLog: string;
  let fakeBinDir: string;
  let githubPathFile: string;
  const cleanup: string[] = [];

  before(() => {
    workDir = mkdtempSync(join(tmpdir(), 'prepare-work-'));
    cacheDir = mkdtempSync(join(tmpdir(), 'prepare-cache-'));
    cleanup.push(workDir, cacheDir);

    npmLog = join(workDir, 'npm-calls.log');
    gitLog = join(workDir, 'git-calls.log');
    fakeBinDir = makeFakeBin(workDir, npmLog, gitLog);
    githubPathFile = join(workDir, 'github_path');

    writeFileSync(githubPathFile, '');
    writeFileSync(npmLog, '');
    writeFileSync(gitLog, '');

    makeWorkspace(workDir);
    // Simulate stale content from a previous pin sitting in career-ops/.
    // prepare.sh must not let it bleed into the new cache entry.
    writeFileSync(join(workDir, 'career-ops', 'stale-previous-pin.mjs'), '// left by old version');
  });

  after(() => {
    for (const d of cleanup) {
      try { rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
  });

  it('prepare.sh installs once per key and reuses it', () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${fakeBinDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      CLAUDE_CLI_VERSION: CLI_VERSION,
      GITHUB_PATH: githubPathFile,
      HOME: workDir,
    };

    // ── Run 1: all three are cache misses; everything is installed ────────────

    const run1 = runSync(workDir, cacheDir, env);
    assert.equal(run1.status, 0, `first run failed:\nstdout: ${run1.stdout}\nstderr: ${run1.stderr}`);

    // Stale file from a previous pin must not appear in workspace or in the cache entry.
    assert.ok(
      !existsSync(join(workDir, 'career-ops', 'stale-previous-pin.mjs')),
      'stale file must not be in workspace career-ops/ after cache build',
    );
    const opsEntry = join(cacheDir, 'career-ops', OPS_SHA);
    assert.ok(
      !existsSync(join(opsEntry, 'stale-previous-pin.mjs')),
      'stale file must not be in the cache entry',
    );

    // ── Run 2: same cacheDir — cache hit; nothing is reinstalled ─────────────

    // Reset career-ops/ to an empty dir before run 2, mirroring what git clean
    // does on each checkout. This makes the cache-hit path load from the cache
    // (not from the files left by run 1), so the assertion is non-vacuous.
    rmSync(join(workDir, 'career-ops'), { recursive: true, force: true });
    mkdirSync(join(workDir, 'career-ops'), { recursive: true });

    const run2 = runSync(workDir, cacheDir, env);
    assert.equal(run2.status, 0, `second run failed:\nstdout: ${run2.stdout}\nstderr: ${run2.stderr}`);

    // ── Counts ────────────────────────────────────────────────────────────────

    // Total across both runs: exactly 1 of each install.
    const npmCalls = readFileSync(npmLog, 'utf8');
    const gitCalls = readFileSync(gitLog, 'utf8');
    assert.equal((npmCalls.match(/^npm ci\b/gm) ?? []).length, 1, `expected 1 npm ci total:\n${npmCalls}`);
    assert.equal((npmCalls.match(/^npm install\b/gm) ?? []).length, 1, `expected 1 npm install total:\n${npmCalls}`);
    assert.equal((gitCalls.match(/submodule update/g) ?? []).length, 1, `expected 1 submodule update total:\n${gitCalls}`);

    // ── Workspace after run 2 (cache hit) ────────────────────────────────────

    // node_modules/.bin accessible from workspace (symlink into cache entry).
    assert.ok(
      existsSync(join(workDir, 'node_modules', '.bin', '.keep')),
      'workspace node_modules/.bin/.keep should be accessible',
    );

    // career-ops/scan.mjs accessible as a real directory even though career-ops/
    // was reset to an empty dir before run 2 (cache-hit path, not vacuous).
    assert.ok(
      existsSync(join(workDir, 'career-ops', 'scan.mjs')),
      'workspace career-ops/scan.mjs should be restored from cache on hit',
    );
    // career-ops must be a real directory, not a symlink.
    assert.equal(
      lstatSync(join(workDir, 'career-ops')).isSymbolicLink(),
      false,
      'career-ops must be a real directory, not a symlink',
    );

    // GITHUB_PATH received the CLI bin path.
    const githubPath = readFileSync(githubPathFile, 'utf8');
    const expectedBin = `${cacheDir}/claude-cli/${CLI_VERSION}/bin`;
    assert.ok(
      githubPath.includes(expectedBin),
      `GITHUB_PATH should contain ${expectedBin}, got:\n${githubPath}`,
    );
  });

  it('two parallel prepare.sh runs leave one complete cache entry', async () => {
    const freshCache = mkdtempSync(join(tmpdir(), 'prepare-parallel-'));
    cleanup.push(freshCache);

    // Two independent workspaces sharing freshCache — simulates two jobs racing on first setup.
    const workDir1 = mkdtempSync(join(tmpdir(), 'prepare-par1-'));
    const workDir2 = mkdtempSync(join(tmpdir(), 'prepare-par2-'));
    cleanup.push(workDir1, workDir2);

    const npmLog1 = join(workDir1, 'npm.log');
    const gitLog1 = join(workDir1, 'git.log');
    const npmLog2 = join(workDir2, 'npm.log');
    const gitLog2 = join(workDir2, 'git.log');
    writeFileSync(npmLog1, '');
    writeFileSync(gitLog1, '');
    writeFileSync(npmLog2, '');
    writeFileSync(gitLog2, '');

    // Each workspace gets its own fake bin so logs don't interleave.
    const fakeBin1 = makeFakeBin(workDir1, npmLog1, gitLog1);
    const fakeBin2 = makeFakeBin(workDir2, npmLog2, gitLog2);

    makeWorkspace(workDir1);
    makeWorkspace(workDir2);

    const ghPath1 = join(workDir1, 'github_path');
    const ghPath2 = join(workDir2, 'github_path');
    writeFileSync(ghPath1, '');
    writeFileSync(ghPath2, '');

    const env1: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${fakeBin1}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      CLAUDE_CLI_VERSION: CLI_VERSION,
      GITHUB_PATH: ghPath1,
      HOME: workDir1,
    };
    const env2: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${fakeBin2}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      CLAUDE_CLI_VERSION: CLI_VERSION,
      GITHUB_PATH: ghPath2,
      HOME: workDir2,
    };

    // Both run truly in parallel; sleep in fake npm makes their installs overlap.
    const [r1, r2] = await Promise.all([
      runAsync(workDir1, freshCache, env1),
      runAsync(workDir2, freshCache, env2),
    ]);

    assert.equal(r1.status, 0, `parallel run 1 failed:\n${r1.stdout}\n${r1.stderr}`);
    assert.equal(r2.status, 0, `parallel run 2 failed:\n${r2.stdout}\n${r2.stderr}`);

    // Each cache bucket should have exactly one keyed entry and no .tmp. leftovers.
    for (const kind of ['node_modules', 'claude-cli', 'career-ops'] as const) {
      const bucket = join(freshCache, kind);
      assert.ok(existsSync(bucket), `cache bucket ${kind} should exist`);
      const entries = readdirSync(bucket);
      const tmpLeft = entries.filter((e) => e.includes('.tmp.'));
      assert.equal(tmpLeft.length, 0, `no .tmp. dirs should remain in ${kind}, found: ${tmpLeft.join(', ')}`);
      const realEntries = entries.filter((e) => !e.includes('.tmp.'));
      assert.equal(realEntries.length, 1, `expected exactly 1 entry in ${kind}, got: ${realEntries.join(', ')}`);
    }
  });
});
