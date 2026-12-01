#!/usr/bin/env bash
# Pull the latest code from GitHub and rebuild if this server is not running it yet. Settings (.env) and data/ are kept.
# Runs hourly from /etc/cron.d/meta-social-update. Run by hand with --force to rebuild anyway:
#   sudo bash /opt/meta-social-mcp/deploy/update.sh --force
set -euo pipefail
cd "$(dirname "$0")/.."
# The hourly cron runs as the login user, but the checkout belongs to root on most installs.
# Without write access git fetch fails quietly and the server never updates, so re-run as root.
if [[ $EUID -ne 0 && ! -w .git ]]; then
  exec sudo -n bash "$PWD/deploy/update.sh" "$@"
fi
SUDO=""; [[ $EUID -ne 0 ]] && SUDO="sudo"
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"
log() { echo "$(date -Is) $*"; }

# Older installs checked once a night; switch them to hourly so fixes land within the hour.
CRON=/etc/cron.d/meta-social-update
if [[ -f $CRON ]] && grep -q '^17 3 \* \* \*' "$CRON"; then
  $SUDO sed -i 's/^17 3 \* \* \*/17 * * * */' "$CRON" || true
fi

git config --global --add safe.directory "$PWD" >/dev/null 2>&1 || true
if ! git fetch -q --depth 50 origin main; then
  log "could not reach GitHub; will try again next hour"
  exit 1
fi
# Fast-forward when possible. If the server's copy has drifted (a rewritten history, an edited file), match GitHub
# exactly: only tracked code is reset; .env and data/ are untracked and stay as they are.
if ! git merge --ff-only -q origin/main 2>/dev/null; then
  log "local copy differs from GitHub; resetting code to origin/main"
  git reset -q --hard origin/main
fi

# Rebuild whenever the running build is not this commit, so a failed build is retried next hour
# instead of being skipped forever because the code was already pulled.
mkdir -p data
STAMP=data/.last-build
head=$(git rev-parse HEAD)
if [[ "$(cat "$STAMP" 2>/dev/null || true)" != "$head" || "${1:-}" == "--force" ]]; then
  # A rebuild restarts the app and loses any reel being rendered. If a render started in the last
  # 20 minutes is still running, wait for the next hourly run (older ones are treated as stuck).
  if [[ "${1:-}" != "--force" ]] && find data/renders -name job.json -mmin -20 -print0 2>/dev/null | xargs -0 -r grep -l '"status": "rendering"' | grep -q .; then
    log "a render is in progress; will update next hour"
    exit 0
  fi
  log "building $(git rev-parse --short HEAD)"
  if $SUDO docker compose up -d --build; then
    echo "$head" > "$STAMP"
    $SUDO docker image prune -f >/dev/null || true
    log "updated to $(git rev-parse --short HEAD)"
  else
    log "build FAILED for $(git rev-parse --short HEAD); the previous version keeps running. Free disk with: sudo docker system prune -af"
    exit 1
  fi
fi
