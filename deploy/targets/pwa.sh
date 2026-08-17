#!/usr/bin/env bash
#
# Deploy target: PWA (Pokemon World Assets).
#
# This project shares a VPS with unrelated services but shares NOTHING else —
# its own code directory, its own database, its own systemd unit, its own port,
# its own contracts and its own wallets. Nothing here may be pointed at another
# project's paths.

TARGET_NAME="pwa"
DOMAIN="rhgrails.xyz"        # PRIMARY since 14 Aug 2026. gachaonrh.xyz and gachapools.xyz now 302 here.
#
# ⚠ gachaonrh.xyz, the previous value, NEVER had a DNS A record — so this target pointed the
# build and every deploy check at a host that did not resolve, and the site was dark to
# visitors from 11 Aug until today.

APP_DIR="/root/pwa-api"           # code, rsynced
DATA_DIR="/root/pwa-data"         # sqlite, OUTSIDE the deploy tree so --delete cannot eat it

# The database FILENAME, which must match the systemd unit's Environment=DB_PATH.
# It was hardcoded to gacha.sqlite in backend/deploy.sh, inherited from the fork, so every
# --env deploy rewrote .env to name a file that does not exist. systemd's value wins at
# runtime, so nothing broke, but .env described a database nobody was using — and removing
# that one systemd line would have silently started the app on an empty database.
DB_FILE="pwa.sqlite"
WEB_DIR="/root/pwa-web/dist"      # built frontend
SERVICE="pwa-api"                 # systemd unit

# Loopback only, fronted by Caddy. On this box 8787 is taken by gacha-dashboard
# and 8788 by another service, so PWA takes 8789.
API_PORT="8789"

# Selects frontend/.env.pwa.
BUILD_MODE="pwa"
