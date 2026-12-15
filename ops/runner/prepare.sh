#!/usr/bin/env bash
# Fast setup for self-hosted runners: installs node_modules, the Claude CLI, and
# career-ops into a persistent cache keyed by content hash, then symlinks them into
# the workspace and adds the CLI's bin to GITHUB_PATH.
#
# Usage: prepare.sh <cache-root>
#
# Cache layout: <cache-root>/<kind>/<key>
# - node_modules/<sha256-of-package-lock.json>
# - claude-cli/<CLAUDE_CLI_VERSION>
# - career-ops/<git-rev-of-HEAD:career-ops>
#
# Entries are never deleted by this script; prune manually.
# Builds happen in <...>.tmp.<PID> and finish with an atomic mv -T.
# If a concurrent run wins the race, the temp dir is removed.
set -euo pipefail

CACHE_ROOT="${1:?usage: prepare.sh <cache-root>}"

# ── node_modules ──────────────────────────────────────────────────────────────

NM_KEY=$(sha256sum package-lock.json | awk '{print $1}')
NM_ENTRY="$CACHE_ROOT/node_modules/$NM_KEY"
NM_TMP="$NM_ENTRY.tmp.$$"

if [[ ! -d "$NM_ENTRY" ]]; then
  echo "prepare: installing node_modules (key $NM_KEY)"
  mkdir -p "$NM_TMP"
  # Install into a temp copy of the workspace so npm ci can resolve package-lock.json
  cp package-lock.json package.json "$NM_TMP/"
  npm ci --prefix "$NM_TMP" --omit=dev --no-audit --no-fund
  if mv -T "$NM_TMP" "$NM_ENTRY" 2>/dev/null; then
    echo "prepare: node_modules cached at $NM_ENTRY"
  else
    rm -rf "$NM_TMP"
    echo "prepare: node_modules already cached (race), reusing $NM_ENTRY"
  fi
else
  echo "prepare: node_modules cache hit ($NM_KEY)"
fi

ln -sfn "$NM_ENTRY/node_modules" node_modules

# ── Claude CLI ────────────────────────────────────────────────────────────────

CLI_KEY="${CLAUDE_CLI_VERSION:?CLAUDE_CLI_VERSION is required}"
CLI_ENTRY="$CACHE_ROOT/claude-cli/$CLI_KEY"
CLI_TMP="$CLI_ENTRY.tmp.$$"

if [[ ! -d "$CLI_ENTRY" ]]; then
  echo "prepare: installing Claude CLI $CLI_KEY"
  mkdir -p "$CLI_TMP"
  npm install -g --prefix "$CLI_TMP" "@anthropic-ai/claude-code@$CLI_KEY"
  if mv -T "$CLI_TMP" "$CLI_ENTRY" 2>/dev/null; then
    echo "prepare: Claude CLI cached at $CLI_ENTRY"
  else
    rm -rf "$CLI_TMP"
    echo "prepare: Claude CLI already cached (race), reusing $CLI_ENTRY"
  fi
else
  echo "prepare: Claude CLI cache hit ($CLI_KEY)"
fi

echo "$CLI_ENTRY/bin" >> "$GITHUB_PATH"

# ── career-ops ────────────────────────────────────────────────────────────────

OPS_KEY=$(git rev-parse HEAD:career-ops)
OPS_ENTRY="$CACHE_ROOT/career-ops/$OPS_KEY"
OPS_TMP="$OPS_ENTRY.tmp.$$"

if [[ ! -d "$OPS_ENTRY" ]]; then
  echo "prepare: fetching career-ops (key $OPS_KEY)"
  mkdir -p "$OPS_TMP"
  git -c protocol.version=2 submodule update --init --depth=1 career-ops
  cp -a career-ops/. "$OPS_TMP/"
  if mv -T "$OPS_TMP" "$OPS_ENTRY" 2>/dev/null; then
    echo "prepare: career-ops cached at $OPS_ENTRY"
  else
    rm -rf "$OPS_TMP"
    echo "prepare: career-ops already cached (race), reusing $OPS_ENTRY"
  fi
else
  echo "prepare: career-ops cache hit ($OPS_KEY)"
fi

ln -sfn "$OPS_ENTRY" career-ops
