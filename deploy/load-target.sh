#!/usr/bin/env bash
#
# Resolve and validate a deploy target. Sourced by backend/deploy.sh and
# frontend/deploy.sh; not meant to be run directly.
#
# Usage from a deploy script:
#
#   source "$HERE/../deploy/load-target.sh"
#   load_target "$@"          # consumes --target <name>, leaves the rest in REMAINING_ARGS
#
# Why a required flag rather than a default:
#
# Both products are built from this one repo and deployed to one box. The
# scripts used to hardcode pwa's paths, so standing up a second product
# meant copying them and editing five constants. A copied script that someone
# later runs from the wrong directory — or an edit that misses one constant —
# writes a staging build into /root/pwa-web/dist, which is a live site
# taking real money. Defaulting to pwa would preserve exactly that
# failure, so there is no default: an unnamed target is an error.

set -euo pipefail

load_target() {
  local target=""
  REMAINING_ARGS=()

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --target)
        target="${2:-}"
        [[ -z "$target" ]] && { echo "FATAL: --target needs a name." >&2; return 1; }
        shift 2
        ;;
      --target=*)
        target="${1#*=}"
        shift
        ;;
      *)
        REMAINING_ARGS+=("$1")
        shift
        ;;
    esac
  done

  local dir
  dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/targets"

  if [[ -z "$target" ]]; then
    echo "FATAL: no --target given. This is deliberate: there is no default." >&2
    echo "       Deploying the wrong project over a live one is the failure this" >&2
    echo "       prevents, and a default is how that happens." >&2
    echo >&2
    echo "Available targets:" >&2
    local f
    for f in "$dir"/*.sh; do
      [[ -e "$f" ]] || continue
      echo "  --target $(basename "$f" .sh)" >&2
    done
    return 1
  fi

  # Reject anything that could climb out of targets/ before it reaches the
  # filesystem: this string becomes a sourced path.
  if [[ ! "$target" =~ ^[a-z0-9][a-z0-9-]*$ ]]; then
    echo "FATAL: target '$target' is not a plain lowercase name." >&2
    return 1
  fi

  local file="$dir/$target.sh"
  if [[ ! -f "$file" ]]; then
    echo "FATAL: no such target '$target' ($file does not exist)." >&2
    return 1
  fi

  # shellcheck source=/dev/null
  source "$file"

  # A half-filled target file is worse than a missing one: it would deploy to
  # whatever the unset variables happen to expand to.
  local missing=()
  local v
  for v in TARGET_NAME DOMAIN APP_DIR DATA_DIR WEB_DIR SERVICE API_PORT BUILD_MODE; do
    [[ -z "${!v:-}" ]] && missing+=("$v")
  done
  if [[ ${#missing[@]} -gt 0 ]]; then
    echo "FATAL: target '$target' is missing: ${missing[*]}" >&2
    return 1
  fi

  # The file must describe the target it is named after, or the banner below
  # tells the operator one thing while the paths do another.
  if [[ "$TARGET_NAME" != "$target" ]]; then
    echo "FATAL: $file sets TARGET_NAME='$TARGET_NAME' but is named '$target.sh'." >&2
    return 1
  fi

  # Two products on one box, and the whole point is that they never share a
  # directory or a unit. Catch a copy-paste that left another target's paths in.
  local other
  for other in "$dir"/*.sh; do
    [[ -e "$other" ]] || continue
    [[ "$other" == "$file" ]] && continue
    local o_app o_web o_svc o_port o_data
    o_app=$(grep -oE '^APP_DIR="[^"]+"'   "$other" | cut -d'"' -f2 || true)
    o_data=$(grep -oE '^DATA_DIR="[^"]+"' "$other" | cut -d'"' -f2 || true)
    o_web=$(grep -oE '^WEB_DIR="[^"]+"'   "$other" | cut -d'"' -f2 || true)
    o_svc=$(grep -oE '^SERVICE="[^"]+"'   "$other" | cut -d'"' -f2 || true)
    o_port=$(grep -oE '^API_PORT="[^"]+"' "$other" | cut -d'"' -f2 || true)
    local label
    label="$(basename "$other" .sh)"
    [[ -n "$o_app"  && "$APP_DIR"  == "$o_app"  ]] && { echo "FATAL: APP_DIR collides with target '$label'."  >&2; return 1; }
    [[ -n "$o_data" && "$DATA_DIR" == "$o_data" ]] && { echo "FATAL: DATA_DIR collides with target '$label'." >&2; return 1; }
    [[ -n "$o_web"  && "$WEB_DIR"  == "$o_web"  ]] && { echo "FATAL: WEB_DIR collides with target '$label'."  >&2; return 1; }
    [[ -n "$o_svc"  && "$SERVICE"  == "$o_svc"  ]] && { echo "FATAL: SERVICE collides with target '$label'."  >&2; return 1; }
    [[ -n "$o_port" && "$API_PORT" == "$o_port" ]] && { echo "FATAL: API_PORT collides with target '$label'." >&2; return 1; }
  done

  # 8787 is gacha-dashboard (The Gacha Machine), which shares this box.
  if [[ "$API_PORT" == "8787" ]]; then
    echo "FATAL: API_PORT 8787 belongs to gacha-dashboard. Pick another." >&2
    return 1
  fi

  echo "==> target: $TARGET_NAME ($DOMAIN)"
  echo "    code    $APP_DIR"
  echo "    data    $DATA_DIR"
  echo "    web     $WEB_DIR"
  echo "    unit    $SERVICE  (127.0.0.1:$API_PORT)"
}
