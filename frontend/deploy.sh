#!/usr/bin/env bash
#
# Deploy the PWA frontend to the VPS.
#
# SCOPE: this script touches /root/pwa-web/dist and NOTHING else. It never restarts a
# service, never edits the Caddyfile, and never writes outside that directory — so it cannot
# affect pokeplay.fun, play.pokeplay.fun or thegachamachine.xyz, which share the same box.
#
#   ./deploy.sh --target NAME              build against that target's API and ship it
#   API=https://api.example ./deploy.sh --target NAME   override the API URL
#   PREVIEW=1 ./deploy.sh --target NAME    simulated bundle, no backend (opt-in, loud)
#
# --target is REQUIRED and has no default — see deploy/load-target.sh.
#
set -euo pipefail

# Set VPS in your environment, e.g. export VPS=$VPS. Deliberately not a
# hardcoded host: this repo is public, and naming the box that holds the operator's hot
# wallet just tells people where to aim.
VPS="${VPS:?set VPS, e.g. export VPS=$VPS}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

source "$HERE/../deploy/load-target.sh"
load_target "$@"
REMOTE_DIR="$WEB_DIR"

cd "$HERE"

# The default MUST be the real API. .env.production carries VITE_API_URL alongside the
# contract addresses, so a plain `npx vite build` is now a live build.
#
# A mock bundle built against live contract addresses is the most dangerous artifact this
# repo can produce: the buy spends real USDG on chain, then getOrder() reads the in-browser
# simulator, never finds the real order id, and polls forever. The buyer pays and the pack
# never opens. So preview mode is opt-in and loud, never a silent fallback.
ENV_FILE="$HERE/.env.$BUILD_MODE"
if [[ ! -f "$ENV_FILE" ]]; then
  echo "FATAL: $ENV_FILE does not exist." >&2
  echo "       Target '$TARGET_NAME' builds with --mode $BUILD_MODE, so Vite reads that file" >&2
  echo "       for VITE_API_URL and the contract addresses. Without it the build would" >&2
  echo "       silently inherit nothing and produce a bundle pointing at no API." >&2
  exit 1
fi

if [[ -n "${PREVIEW:-}" ]]; then
  echo "==> WARNING: preview bundle — simulated packs, NO backend."
  echo "    Do not ship this to $DOMAIN: contract addresses are still live, so a buy"
  echo "    would spend real USDG and then poll a mock order that does not exist."
  VITE_API_URL= npx vite build --mode "$BUILD_MODE"
elif [[ -n "${API:-}" ]]; then
  echo "==> building against API override: $API"
  VITE_API_URL="$API" npx vite build --mode "$BUILD_MODE"
else
  echo "==> building against the API in .env.$BUILD_MODE"
  npx vite build --mode "$BUILD_MODE"
fi

# A live build that lost its API URL is the failure this script exists to prevent, so prove
# it landed in the bundle rather than trusting that the env file was read.
#
# This checks THIS TARGET's domain specifically. A generic "some API URL is present" check
# would pass on the worst possible artifact: the other product's bundle, built from the
# wrong env file, about to be rsynced over this target's web root.
if [[ -z "${PREVIEW:-}" ]]; then
  if [[ -n "${API:-}" ]]; then
    EXPECT_URL="$API"
  else
    EXPECT_URL="$DOMAIN/api"
  fi
  if ! grep -rqF "$EXPECT_URL" dist/assets/*.js; then
    echo "FATAL: '$EXPECT_URL' is not in the bundle — refusing to ship." >&2
    echo "       Either VITE_API_URL was not read, or this bundle belongs to a" >&2
    echo "       different target than '$TARGET_NAME'." >&2
    exit 1
  fi
  echo "==> verified: $EXPECT_URL is present in the bundle"

  # Cross-target contamination check: the bundle must not carry ANOTHER target's
  # domain. That would mean the wrong .env was read, and the guard above could
  # still pass if both URLs ended up in the file.
  for other_file in "$HERE/../deploy/targets"/*.sh; do
    [[ -e "$other_file" ]] || continue
    other_name="$(basename "$other_file" .sh)"
    [[ "$other_name" == "$TARGET_NAME" ]] && continue
    other_domain=$(grep -oE '^DOMAIN="[^"]+"' "$other_file" | cut -d'"' -f2 || true)
    [[ -z "$other_domain" ]] && continue
    if grep -rqF "$other_domain/api" dist/assets/*.js; then
      echo "FATAL: this bundle also contains '$other_domain/api'." >&2
      echo "       It was built from the wrong env file. Refusing to ship it to" >&2
      echo "       $TARGET_NAME's web root." >&2
      exit 1
    fi
  done
fi

echo "==> uploading to $VPS:$REMOTE_DIR"
# --delete keeps the remote an exact mirror so stale hashed assets don't pile up.
# The trailing slashes matter: they sync CONTENTS, not the directory itself.
rsync -az --delete "$HERE/dist/" "$VPS:$REMOTE_DIR/"

echo "==> done"
ssh "$VPS" "du -sh $REMOTE_DIR && ls $REMOTE_DIR"
