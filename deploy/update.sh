#!/usr/bin/env bash
# Pull the latest code from GitHub and restart if anything changed. Settings and data are kept.
# Runs hourly from /etc/cron.d/meta-social-update (rebuilds only when GitHub has new commits).
# Run by hand with --force to rebuild anyway.
set -euo pipefail
cd "$(dirname "$0")/.."
SUDO=""; [[ $EUID -ne 0 ]] && SUDO="sudo"
# Older installs checked once a night; switch them to hourly so fixes land within the hour.
CRON=/etc/cron.d/meta-social-update
if [[ -f $CRON ]] && grep -q '^17 3 \* \* \*' "$CRON"; then
  $SUDO sed -i 's/^17 3 \* \* \*/17 * * * */' "$CRON" || true
fi
before=$(git rev-parse HEAD)
git pull --ff-only -q
if [[ "$before" != "$(git rev-parse HEAD)" || "${1:-}" == "--force" ]]; then
  $SUDO docker compose up -d --build
  $SUDO docker image prune -f >/dev/null
  echo "$(date -Is) updated to $(git rev-parse --short HEAD)"
fi
