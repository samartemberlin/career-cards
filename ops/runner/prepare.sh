#!/usr/bin/env bash
# Fast setup for self-hosted runners: installs node_modules, the Claude CLI, and
# career-ops into a persistent cache keyed by content hash, then links them into
# the workspace and adds the CLI's bin to GITHUB_PATH.
#
# Usage: prepare.sh <cache-root>
#
# Cache layout: <cache-root>/<kind>/<key>
# - node_modules/<sha256-of-package-lock.json>
# - claude-cli/<CLAUDE_CLI_VERSION>
# - career-ops/<git-rev-of-HEAD:career-ops>
#
# node_modules is symlinked (src/ imports resolve via workspace path).
# career-ops is copied into the workspace, not symlinked: Node ESM resolves real
# paths, so a symlink into ~/.cache cannot walk up to the workspace node_modules.
# actions/checkout leaves career-ops/ as an empty directory; rm -rf handles that.
#
# Cache entries are never deleted; prune manually.
# Builds use <entry>.tmp.<PID> and finish with an atomic mv -T.
# A parallel winner takes the entry; the loser cleans up its tmp dir and continues.
set -euo pipefail

CACHE_ROOT="${1:?usage: prepare.sh <cache-root>}"

NM_TMP=""
CLI_TMP=""
OPS_TMP=""
cleanup() {
  [[ -n "$NM_TMP"  ]] && rm -rf "$NM_TMP"
  [[ -n "$CLI_TMP" ]] && rm -rf "$CLI_TMP"
  [[ -n "$OPS_TMP" ]] && rm -rf "$OPS_TMP"
}
trap cleanup ERR

# ── node_modules ──────────────────────────────────────────────────────────────

NM_KEY=$(sha256sum package-lock.json | awk '{print $1}')
NM_ENTRY="$CACHE_ROOT/node_modules/$NM_KEY"

if [[ ! -d "$NM_ENTRY" ]]; then
  echo "prepare: installing node_modules (key $NM_KEY)"
  NM_TMP="$NM_ENTRY.tmp.$$"
  mkdir -p "$NM_TMP"
  cp package-lock.json package.json "$NM_TMP/"
  npm ci --prefix "$NM_TMP" --omit=dev --no-audit --no-fund
  if mv -T "$NM_TMP" "$NM_ENTRY" 2>/dev/null; then
    NM_TMP=""
    echo "prepare: node_modules cached at $NM_ENTRY"
  else
    rm -rf "$NM_TMP"; NM_TMP=""
    [[ -d "$NM_ENTRY" ]] || { echo "prepare: ERROR node_modules mv failed and entry missing" >&2; exit 1; }
    echo "prepare: node_modules already cached (race), reusing $NM_ENTRY"
  fi
else
  echo "prepare: node_modules cache hit ($NM_KEY)"
fi

ln -sfn "$NM_ENTRY/node_modules" node_modules

# ── Claude CLI ────────────────────────────────────────────────────────────────

CLI_KEY="${CLAUDE_CLI_VERSION:?CLAUDE_CLI_VERSION is required}"
CLI_ENTRY="$CACHE_ROOT/claude-cli/$CLI_KEY"

if [[ ! -d "$CLI_ENTRY" ]]; then
  echo "prepare: installing Claude CLI $CLI_KEY"
  CLI_TMP="$CLI_ENTRY.tmp.$$"
  mkdir -p "$CLI_TMP"
  npm install -g --prefix "$CLI_TMP" "@anthropic-ai/claude-code@$CLI_KEY"
  if mv -T "$CLI_TMP" "$CLI_ENTRY" 2>/dev/null; then
    CLI_TMP=""
    echo "prepare: Claude CLI cached at $CLI_ENTRY"
  else
    rm -rf "$CLI_TMP"; CLI_TMP=""
    [[ -d "$CLI_ENTRY" ]] || { echo "prepare: ERROR Claude CLI mv failed and entry missing" >&2; exit 1; }
    echo "prepare: Claude CLI already cached (race), reusing $CLI_ENTRY"
  fi
else
  echo "prepare: Claude CLI cache hit ($CLI_KEY)"
fi

echo "$CLI_ENTRY/bin" >> "$GITHUB_PATH"

# ── career-ops ────────────────────────────────────────────────────────────────

OPS_KEY=$(git rev-parse HEAD:career-ops)
OPS_ENTRY="$CACHE_ROOT/career-ops/$OPS_KEY"

if [[ ! -d "$OPS_ENTRY" ]]; then
  echo "prepare: fetching career-ops (key $OPS_KEY)"
  OPS_TMP="$OPS_ENTRY.tmp.$$"
  mkdir -p "$OPS_TMP"
  # Clear any stale content left by a previous pin before fetching the new commit.
  rm -rf career-ops
  git -c protocol.version=2 submodule update --init --depth=1 career-ops
  # Mirror the hosted workflow's cache: exclude .git, docs, tests.
  cp -a career-ops/. "$OPS_TMP/"
  rm -rf "$OPS_TMP/.git" "$OPS_TMP/docs" "$OPS_TMP/tests"
  if mv -T "$OPS_TMP" "$OPS_ENTRY" 2>/dev/null; then
    OPS_TMP=""
    echo "prepare: career-ops cached at $OPS_ENTRY"
  else
    rm -rf "$OPS_TMP"; OPS_TMP=""
    [[ -d "$OPS_ENTRY" ]] || { echo "prepare: ERROR career-ops mv failed and entry missing" >&2; exit 1; }
    echo "prepare: career-ops already cached (race), reusing $OPS_ENTRY"
  fi
else
  echo "prepare: career-ops cache hit ($OPS_KEY)"
fi

# career-ops must be a real directory, not a symlink: Node ESM resolves real paths,
# and career-ops scripts import packages by walking up to the workspace node_modules.
# actions/checkout leaves career-ops/ as an uninitialised empty directory;
# rm -rf removes it safely whether it is empty, a full directory, or a symlink.
rm -rf career-ops
cp -a --reflink=auto "$OPS_ENTRY" career-ops

# ── Versions ──────────────────────────────────────────────────────────────────

node --version
"$CLI_ENTRY/bin/claude" --version
