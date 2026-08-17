#!/usr/bin/env bash
#
# Deploy the PWA fulfilment worker + API to the VPS.
#
# SCOPE: this script writes to /root/pwa-api (code) and /root/pwa-data (database),
# and manages exactly one systemd unit, pwa-api.service. It does NOT touch the Caddyfile
# and does NOT restart Caddy — that was a one-time manual step, kept out of here on purpose so
# a routine redeploy can never affect pokeplay.fun, play.pokeplay.fun or thegachamachine.xyz.
#
#   ./deploy.sh --target NAME            sync code, install deps, restart the worker
#   ./deploy.sh --target NAME --env      also ship .env (holds live keys; only when it changed)
#
# --target is REQUIRED and has no default. This repo now builds more than one product onto
# one box; see deploy/load-target.sh for why an unnamed target is a hard error rather than
# "probably pwa".
#
# The database lives OUTSIDE the synced tree. rsync --delete would otherwise destroy the
# order history on every deploy.
set -euo pipefail

# Set VPS in your environment, e.g. export VPS=$VPS. Deliberately not a
# hardcoded host: this repo is public, and naming the box that holds the operator's hot
# wallet just tells people where to aim.
VPS="${VPS:?set VPS, e.g. export VPS=$VPS}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Sets TARGET_NAME / DOMAIN / APP_DIR / DATA_DIR / WEB_DIR / SERVICE / API_PORT,
# and leaves any other flags in REMAINING_ARGS.
source "$HERE/../deploy/load-target.sh"
load_target "$@"

cd "$HERE"

SHIP_ENV=false
for arg in "${REMAINING_ARGS[@]:-}"; do
  [[ "$arg" == "--env" ]] && SHIP_ENV=true
done

echo "==> typecheck"
npx tsc --noEmit

echo "==> syncing code to $VPS:$APP_DIR"
# node_modules is installed remotely, not shipped: it may contain platform-specific builds.
# data/ is excluded so a local database can never overwrite the live one.
#
# Every .env* except the committed example is excluded, rather than just `.env`:
#   - going up, a local retired-keys file (.env.grails-retired-*) would otherwise be rsynced
#     onto the box, putting a second copy of dead operator keys somewhere nobody expects one;
#   - coming back, --delete removes receiver files that the sender lacks UNLESS an exclude
#     pattern protects them, and the server keeps its own timestamped .env.bak-* rollback
#     points. A bare `--exclude .env` protects only the live file and silently deletes every
#     backup of it — which is exactly the thing you reach for after a bad --env deploy.
# The live .env is still sent separately below, with restrictive permissions.
rsync -az --delete \
  --exclude node_modules \
  --include '.env.example' \
  --exclude '.env*' \
  --exclude 'data/' \
  --exclude '*.sqlite*' \
  "$HERE/" "$VPS:$APP_DIR/"

if [[ "$SHIP_ENV" == true ]]; then
  # The local .env is a DEVELOPMENT file: USE_MOCKS=true and a relative DB_PATH. Shipping it
  # verbatim over a live server would put production into mock mode while real buys are
  # enabled — real money, mock fulfilment — and move the database inside the rsynced tree.
  # Both are carried over from the server rather than trusted from here.
  # Read the server's current value. Three outcomes, and they must NOT be conflated:
  #   ssh worked + found a value  -> carry it across
  #   ssh worked + no .env yet    -> first deploy, mocks on is genuinely the safe default
  #   ssh failed                  -> we know NOTHING. Abort.
  #
  # This used to be one `|| true` with `${LIVE_MOCKS:-true}`, which collapsed all three into
  # "mocks on". A transient network blip, an expired ssh agent or a changed host key would
  # silently rewrite a LIVE production .env to USE_MOCKS=true and restart the service. That is
  # the worst state this system has: on-chain buys stay enabled and real, so buyers pay real
  # USDG, while MockCollectorCrypt fabricates a card and the REAL Fulfiller mints it and
  # releases their escrow. Money in, worthless token out, no pack ever bought.
  #
  # "Mocks on" is only fail-safe when nothing is deployed. With live contracts it is the
  # dangerous side, so an unknown answer now stops the deploy instead of guessing.
  set +e
  ENV_PROBE=$(ssh "$VPS" "if [ -f $APP_DIR/.env ]; then grep -E '^[[:space:]]*(export[[:space:]]+)?USE_MOCKS[[:space:]]*=' $APP_DIR/.env | tail -1 | sed 's#.*=[[:space:]]*##' | tr -d '\r\"'\"'\"' '; else echo __NO_ENV__; fi")
  PROBE_RC=$?
  set -e

  if [[ $PROBE_RC -ne 0 ]]; then
    echo "FATAL: could not read $APP_DIR/.env over ssh (exit $PROBE_RC)." >&2
    echo "       Refusing to guess USE_MOCKS: guessing 'true' would put a LIVE server into" >&2
    echo "       mock fulfilment while real buys stay enabled. Fix ssh and re-run." >&2
    exit 1
  fi

  if [[ "$ENV_PROBE" == "__NO_ENV__" ]]; then
    LIVE_MOCKS=true          # genuinely a first deploy; nothing is live yet
    echo "==> no .env on the server yet: first deploy, defaulting USE_MOCKS=true"
  elif [[ "$ENV_PROBE" == "true" || "$ENV_PROBE" == "false" ]]; then
    LIVE_MOCKS="$ENV_PROBE"
  else
    echo "FATAL: USE_MOCKS on the server is '$ENV_PROBE', which is neither true nor false." >&2
    echo "       config.ts bool() treats anything that is not true/1 as FALSE, so an empty or" >&2
    echo "       malformed value here means live spending. Fix it on the server and re-run." >&2
    exit 1
  fi

  echo "==> shipping .env (chmod 600, preserving live USE_MOCKS=$LIVE_MOCKS)"
  scp -q "$HERE/.env" "$VPS:$APP_DIR/.env"
  ssh "$VPS" "chmod 600 $APP_DIR/.env \
    && sed -i 's#^DB_PATH=.*#DB_PATH=$DATA_DIR/$DB_FILE#' $APP_DIR/.env \
    && sed -i 's#^USE_MOCKS=.*#USE_MOCKS=$LIVE_MOCKS#' $APP_DIR/.env \
    && grep -E '^(DB_PATH|USE_MOCKS)=' $APP_DIR/.env"

  if [[ "$LIVE_MOCKS" == "false" ]]; then
    echo "    NOTE: production is LIVE (mocks off). Change it on the server, never from here."
  fi
fi

# The path the app WILL open (systemd Environment=DB_PATH) must be the file that already
# holds the data. A mismatch here does not error — it silently starts the worker on an empty
# database — so it is checked before the restart rather than discovered by a customer whose
# orders have all "vanished". Advisory only: warn and continue, since a first-ever deploy has
# no database yet.
echo "==> verifying the live DB path points at existing data"
ssh "$VPS" "
  UNIT_PATH=\$(systemctl show -p Environment --value $SERVICE | tr ' ' '\n' | grep '^DB_PATH=' | cut -d= -f2-)
  if [ -n \"\$UNIT_PATH\" ] && [ ! -f \"\$UNIT_PATH\" ]; then
    echo \"  WARNING: systemd DB_PATH=\$UNIT_PATH does not exist. The worker will create an EMPTY database there.\"
  else
    echo \"  ok: \$UNIT_PATH (\$(du -h \"\$UNIT_PATH\" 2>/dev/null | cut -f1))\"
  fi
"

echo "==> installing production dependencies"
ssh "$VPS" "cd $APP_DIR && npm install --omit=dev --no-audit --no-fund"

echo "==> restarting $SERVICE"
ssh "$VPS" "systemctl restart $SERVICE && sleep 2 && systemctl is-active $SERVICE"

echo "==> health check"
#
# Hit it through Caddy, not the loopback port, so the proxy route is covered too.
#
# ⚠ HEALTH_HOST, not DOMAIN, and it defaults to the API's permanent host rather than the
# human-facing one. DOMAIN was gachaonrh.xyz, which has no DNS A record — so this printed a
# curl resolution error on every deploy and then went on to say "done", because `&&` only
# guards the echo. A health check that cannot reach the host reports the same as one that
# reaches a broken service: nothing useful.
#
# huntgrails.xyz is the right default because it is load-bearing for a reason unrelated to
# branding — every minted card's tokenURI names it — so it is the one origin that cannot be
# renamed out from under this check.
#
HEALTH_HOST="${HEALTH_HOST:-huntgrails.xyz}"
if curl -fsS --max-time 10 "https://$HEALTH_HOST/api/health"; then
  echo
else
  echo "🔴 the API did not answer on https://$HEALTH_HOST/api/health" >&2
  echo "   The code IS deployed and the unit restarted — this is a reachability failure," >&2
  echo "   not a rollback. Check DNS for that host and the Caddy block for it." >&2
  exit 1
fi
echo "==> done"
