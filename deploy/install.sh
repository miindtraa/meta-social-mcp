#!/usr/bin/env bash
# One-command install for a fresh Ubuntu server (Oracle Cloud Always Free, or any VPS).
#   curl -fsSL https://raw.githubusercontent.com/miindtraa/meta-social-mcp/main/deploy/install.sh | bash
# Safe to run again: it updates the code and keeps your settings.
# Add --reconfigure to enter a new token or settings.
set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/miindtraa/meta-social-mcp.git}"
APP_DIR="${APP_DIR:-${HOME:-/root}/meta-social-mcp}"
RECONFIGURE=0
[[ "${1:-}" == "--reconfigure" ]] && RECONFIGURE=1

say() { printf '\n\033[1;32m==> %s\033[0m\n' "$*"; }
warn() { printf '\n\033[1;33m!! %s\033[0m\n' "$*"; }
ask() { # ask VAR "Question" "default" [secret]
  local var=$1 q=$2 def=${3:-} secret=${4:-} ans=""
  if [[ -n "$secret" ]]; then read -r -s -p "$q: " ans </dev/tty; echo >/dev/tty
  else read -r -p "$q${def:+ [$def]}: " ans </dev/tty; fi
  printf -v "$var" '%s' "${ans:-$def}"
}
SUDO=""; [[ $EUID -ne 0 ]] && SUDO="sudo"

if [[ -z "${SKIP_SYSTEM:-}" ]]; then
  say "Installing Docker (if needed)"
  if ! command -v docker >/dev/null; then curl -fsSL https://get.docker.com | $SUDO sh; fi
  $SUDO systemctl enable --now docker >/dev/null 2>&1 || true

  # Small servers (1 GB RAM) need swap to build the image.
  if [[ $(awk '/MemTotal/{print $2}' /proc/meminfo) -lt 2000000 ]] && ! swapon --show | grep -q .; then
    say "Adding 2 GB swap"
    $SUDO fallocate -l 2G /swapfile && $SUDO chmod 600 /swapfile && $SUDO mkswap /swapfile >/dev/null && $SUDO swapon /swapfile
    grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' | $SUDO tee -a /etc/fstab >/dev/null
  fi

  say "Opening ports 80 and 443 on this machine"
  # Oracle's Ubuntu images block everything except SSH in iptables.
  for port in 80 443; do
    if ! $SUDO iptables -C INPUT -p tcp --dport $port -j ACCEPT 2>/dev/null; then
      $SUDO iptables -I INPUT 1 -p tcp --dport $port -j ACCEPT
    fi
  done
  if command -v netfilter-persistent >/dev/null; then $SUDO netfilter-persistent save >/dev/null 2>&1 || true; fi
  if command -v ufw >/dev/null && $SUDO ufw status | grep -q active; then $SUDO ufw allow 80,443/tcp >/dev/null; fi
fi

if [[ -n "${SRC_DIR:-}" ]]; then
  APP_DIR="$SRC_DIR"
elif [[ -d "$APP_DIR/.git" ]]; then
  say "Updating code"
  git -C "$APP_DIR" pull --ff-only
else
  say "Downloading code"
  command -v git >/dev/null || { $SUDO apt-get update -qq && $SUDO apt-get install -y -qq git; }
  git clone --depth 1 "$REPO_URL" "$APP_DIR"
fi
cd "$APP_DIR"

if [[ ! -f .env || $RECONFIGURE == 1 ]]; then
  say "Settings"
  IP=$(curl -4 -fsS --max-time 10 https://api.ipify.org || curl -4 -fsS --max-time 10 https://ifconfig.me || curl -4 -fsS --max-time 10 https://icanhazip.com || true)
  IP=$(tr -d '[:space:]' <<<"$IP")
  if [[ -z "${DOMAIN:-}" && -z "$IP" ]]; then warn "Could not find this server's public IP. Set DOMAIN and run again."; exit 1; fi
  if [[ -n "${META_ACCESS_TOKEN:-}" && $RECONFIGURE == 0 ]]; then
    # Non-interactive (cloud-init / user data): everything comes from environment variables.
    TOKEN=$META_ACCESS_TOKEN
    APP_SECRET=${META_APP_SECRET:-}
    DEFAULT_ACCOUNT=${DEFAULT_ACCOUNT:-miindtraa}
    TZ_NAME=${TZ_NAME:-Asia/Kolkata}
    DOMAIN=${DOMAIN:-${IP//./-}.sslip.io}
  else
    echo "Paste your Meta System User token (from SETUP.md). Typing is hidden." >/dev/tty
    ask TOKEN "Meta access token" "" secret
    [[ -z "$TOKEN" ]] && { warn "A token is required."; exit 1; }
    ask APP_SECRET "Meta app secret (Enter to skip)" "" secret
    ask DEFAULT_ACCOUNT "Default Instagram username" "miindtraa"
    ask TZ_NAME "Timezone" "Asia/Kolkata"
    ask DOMAIN "Web address for this server (Enter for the automatic one)" "${DOMAIN:-${IP//./-}.sslip.io}"
  fi
  SECRET=${MCP_PATH_SECRET:-$(grep -s '^MCP_PATH_SECRET=' .env | cut -d= -f2- || true)}
  [[ -z "$SECRET" ]] && SECRET=$(openssl rand -hex 24)
  [[ ${#SECRET} -lt 24 ]] && { warn "MCP_PATH_SECRET must be at least 24 characters."; exit 1; }
  umask 077
  cat > .env <<EOF
META_ACCESS_TOKEN=$TOKEN
META_APP_SECRET=$APP_SECRET
DEFAULT_ACCOUNT=$DEFAULT_ACCOUNT
TIMEZONE=$TZ_NAME
MCP_PATH_SECRET=$SECRET
DOMAIN=$DOMAIN
PUBLIC_BASE_URL=https://$DOMAIN
PUBLISH_WAIT_SEC=60
WHISPER_MODEL=$( [[ $(awk '/MemTotal/{print $2}' /proc/meminfo) -lt 3000000 ]] && echo base || echo small )
COMPETITOR_INTERVAL_HOURS=4
AUTOPILOT_ENABLED=true
AUTOPILOT_INTERVAL_MIN=3
EOF
fi
set -a; source .env; set +a
mkdir -p data

say "Building and starting (first time takes 5-10 minutes)"
$SUDO docker compose up -d --build

if [[ -z "${SKIP_SYSTEM:-}" && -d .git ]]; then
  # Hourly self-update from GitHub (rebuilds only when there are new commits), so the server never needs a login.
  OWNER=$(stat -c %U "$APP_DIR")
  echo "17 * * * * $OWNER $APP_DIR/deploy/update.sh >> /var/log/meta-social-update.log 2>&1" | $SUDO tee /etc/cron.d/meta-social-update >/dev/null
  $SUDO touch /var/log/meta-social-update.log && $SUDO chown "$OWNER" /var/log/meta-social-update.log
fi

say "Waiting for HTTPS to come up"
CURL_OPTS=(-fsS --max-time 10); [[ "$DOMAIN" == localhost ]] && CURL_OPTS+=(-k)
ok=0
for _ in $(seq 1 36); do
  if curl "${CURL_OPTS[@]}" "https://$DOMAIN/health" >/dev/null 2>&1; then ok=1; break; fi
  sleep 5
done
if [[ $ok != 1 ]]; then
  warn "https://$DOMAIN is not answering yet. If this is Oracle Cloud, check that ports 80 and 443 are open"
  warn "in the subnet's Security List (see RUN-IT.md, step 2.8), then run:  cd $APP_DIR && sudo docker compose restart"
  exit 1
fi

# Download the speech model in the background so the first reel analysis is quick.
$SUDO docker compose exec -d app sh -c 'HF_HUB_DISABLE_XET=1 python3 -c "from faster_whisper import WhisperModel; WhisperModel(\"${WHISPER_MODEL:-small}\", device=\"cpu\", compute_type=\"int8\", download_root=\"/data/models\")" >/data/models-download.log 2>&1' || true

say "Checking your Meta connection"
RESP=$(curl "${CURL_OPTS[@]}" -X POST "https://$DOMAIN/mcp/$MCP_PATH_SECRET" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"meta_accounts","arguments":{}}}' || true)
if grep -q '"instagram' <<<"$RESP" && ! grep -q '"isError":true' <<<"$RESP"; then
  grep -o '\\"instagram\\": \\"@[^\\]*' <<<"$RESP" | sed 's/.*"@/   connected: @/' || true
else
  warn "The server is up but Meta did not accept the token. Run this script again with --reconfigure."
  echo "$RESP" | head -c 600; echo
fi

URL="https://$DOMAIN/mcp/$MCP_PATH_SECRET"
echo "$URL" > CONNECTOR_URL.txt && chmod 600 CONNECTOR_URL.txt
say "Done. Your connector URL (keep it private, it works like a password):"
printf '\n   %s\n\n' "$URL"
echo "Add it in claude.ai > Settings > Connectors > Add custom connector."
echo "Show it again any time:  cat $APP_DIR/CONNECTOR_URL.txt"
