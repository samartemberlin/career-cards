#!/usr/bin/env bash
# Usage: sudo bash setup-runner.sh <owner/repo> <label> <registration-token> [env-lines]
#
# Registers and starts a GitHub Actions self-hosted runner as the 'runner' system user.
# Idempotent: re-running skips everything already done.
#
# env-lines (optional 4th arg, or RUNNER_ENV env var): KEY=VALUE lines written to the
# runner's .env on first registration (e.g. LINKEDIN_PROXY=http://...).
# To update .env on an already-registered runner, edit
#   /home/runner/actions-runner-<label>/.env
# then: cd /home/runner/actions-runner-<label> && sudo ./svc.sh stop && sudo ./svc.sh start
set -euo pipefail
REPO=${1:?owner/repo}
LABEL=${2:?label}
TOKEN=${3:?registration token}
RUNNER_ENV=${4:-${RUNNER_ENV:-}}

# 2 GB swap — avoids OOM on 1 GB hosts; safe to skip if already present
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq && apt-get install -y -qq git curl jq unattended-upgrades >/dev/null
id runner >/dev/null 2>&1 || useradd -m -s /bin/bash runner

DIR=/home/runner/actions-runner-$LABEL
if [ ! -f "$DIR/.runner" ]; then
  case $(uname -m) in
    x86_64)  A=x64;;
    aarch64) A=arm64;;
    *)       echo "unsupported arch: $(uname -m)" >&2; exit 1;;
  esac

  # Fetch release metadata once; extract version and SHA-256 from the release body.
  # The release body embeds per-asset hashes as <!-- BEGIN SHA linux-$A -->HASH<!-- END ... -->.
  RELEASE=$(curl -fsSL https://api.github.com/repos/actions/runner/releases/latest)
  VER=$(printf '%s' "$RELEASE" | jq -r .tag_name | sed 's/^v//')
  EXPECTED=$(printf '%s' "$RELEASE" | jq -r .body | \
    grep -oE "<!-- BEGIN SHA linux-$A -->[0-9a-fA-F]+" | grep -oE '[0-9a-fA-F]+$' | tr '[:upper:]' '[:lower:]')

  sudo -u runner mkdir -p "$DIR"
  cd "$DIR"
  sudo -u runner curl -fsSLo runner.tgz \
    "https://github.com/actions/runner/releases/download/v$VER/actions-runner-linux-$A-$VER.tar.gz"
  printf '%s  runner.tgz' "$EXPECTED" | sha256sum -c - >/dev/null
  sudo -u runner tar xzf runner.tgz && rm -f runner.tgz

  ./bin/installdependencies.sh >/dev/null
  # TOKEN is briefly visible in `ps`; it is single-use and expires in one hour.
  sudo -u runner ./config.sh --unattended \
    --url "https://github.com/$REPO" --token "$TOKEN" \
    --labels "self-hosted,linux,$LABEL" --name "$(hostname)-$LABEL"

  if [ -n "$RUNNER_ENV" ]; then
    install -m 600 -o runner -g runner /dev/null "$DIR/.env"
    printf '%s\n' "$RUNNER_ENV" > "$DIR/.env"
  fi

  ./svc.sh install runner >/dev/null
fi

# Idempotent: add a drop-in so systemd restarts the runner if it is killed (e.g. by OOM).
# svc.sh writes the unit name into .service after install.
UNIT=$(cat "$DIR/.service")
DROPIN="/etc/systemd/system/$UNIT.d/restart.conf"
mkdir -p "$(dirname "$DROPIN")"
printf '[Service]\nRestart=always\nRestartSec=10\n' > "$DROPIN"
systemctl daemon-reload

cd "$DIR" && ./svc.sh start >/dev/null 2>&1 || true
./svc.sh status | grep -E "Active:" || true
free -h | head -3
