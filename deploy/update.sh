#!/usr/bin/env bash
# Pull the latest code from GitHub and restart if anything changed. Settings and data are kept.
# Runs nightly from /etc/cron.d/meta-social-update. Run by hand with --force to rebuild anyway.
set -euo pipefail
cd "$(dirname "$0")/.."
SUDO=""; [[ $EUID -ne 0 ]] && SUDO="sudo"
before=$(git rev-parse HEAD)
git pull --ff-only -q
if [[ "$before" != "$(git rev-parse HEAD)" || "${1:-}" == "--force" ]]; then
  $SUDO docker compose up -d --build
  $SUDO docker image prune -f >/dev/null
  echo "$(date -Is) updated to $(git rev-parse --short HEAD)"
fi
