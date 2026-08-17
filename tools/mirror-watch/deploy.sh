#!/usr/bin/env bash
#
# Install/update mirror-watch on the VPS.
#
# Isolated from everything else on the box by construction: its own directory, its own systemd
# unit, no port, no database, no keys. It reads the Robinhood Chain and writes one state file.
#
#   ./deploy.sh            install or update, then restart and show status
#   ./deploy.sh --status   just show what the running service sees
#
set -euo pipefail

# ⛔ NO DEFAULT, deliberately — this repo is public.
#
# This line used to fall back to the box's literal address. Naming the host that runs the
# operator's hot wallet just tells people where to aim, which is why backend/deploy.sh and
# frontend/deploy.sh both take it from the environment and say so. This one was written
# before that rule and kept the address as a convenience default.
#
#   export MIRROR_WATCH_HOST=root@<host>
HOST="${MIRROR_WATCH_HOST:?set MIRROR_WATCH_HOST, e.g. export MIRROR_WATCH_HOST=root@<host>}"
REMOTE_DIR="/root/mirror-watch"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ "${1:-}" == "--status" ]]; then
  ssh "$HOST" "systemctl status mirror-watch --no-pager -l | head -20; echo; cd $REMOTE_DIR && node watch.mjs --status"
  exit 0
fi

# owed.json carries card values and holder addresses. It is gitignored, so it must exist
# locally to be shipped — refusing here beats silently deploying a watcher with no amounts.
if [[ ! -f "$HERE/owed.json" ]]; then
  echo "error: owed.json is missing. Rebuild it from the live DB before deploying." >&2
  exit 1
fi

echo "==> shipping to $HOST:$REMOTE_DIR"
ssh "$HOST" "mkdir -p $REMOTE_DIR"
scp -q "$HERE/watch.mjs" "$HERE/owed.json" "$HERE/test.mjs" "$HOST:$REMOTE_DIR/"
scp -q "$HERE/mirror-watch.service" "$HOST:/etc/systemd/system/mirror-watch.service"

echo "==> installing unit"
ssh "$HOST" "systemctl daemon-reload && systemctl enable --now mirror-watch && systemctl restart mirror-watch"

sleep 5
echo "==> status"
ssh "$HOST" "systemctl is-active mirror-watch && journalctl -u mirror-watch -n 20 --no-pager"
