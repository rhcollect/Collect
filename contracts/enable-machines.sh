#!/usr/bin/env bash
#
# Enable the sale machines on a PackSale.
#
# This is the ONE on-chain step left after Deploy.s.sol runs: the deploy hands ownership to
# OWNER_ADDRESS and leaves every machine DISABLED on purpose, so a fresh collection cannot take
# money until someone deliberately turns the machines on. That someone is the owner key.
#
# It is also the step that decides what the SHOP contains. The site lists a machine only if it
# is both in frontend/src/catalogue.ts AND enabled here, because the backend intersects the two
# (the on-chain set is the authority, so a machine that is offered but not enabled simply does
# not appear rather than offering a purchase that reverts). The list below therefore mirrors
# the catalogue, in the same order, and the two must be changed together.
#
# Prices are Collector Crypt's own, read from their /machines endpoint on 2026-07-28. All USDG,
# 6 decimals. Re-read them before a run: CC moves prices, and a price here that is lower than
# theirs means every pack of that machine is sold at a loss.
#
#   ./enable-machines.sh <packSaleAddress>                # dry run — prints the calls, sends nothing
#   ./enable-machines.sh <packSaleAddress> --live         # actually broadcast (owner-signed)
#   ./enable-machines.sh <packSaleAddress> --live pokemon_25 anime_75   # only these
#
# The trailing machine names are optional and exist so a machine can be added later without
# re-sending twenty setMachine calls that would change nothing.
#
# THE $250 CEILING. Nothing above $250 a pack is offered, by decision. Collector Crypt's $1000
# Pokemon, $2500 Pokemon and $1000 One Piece machines are deliberately absent from the list
# below, and their prices are not even in the lookup, so a typo cannot enable one.
#
# The ceiling is also enforced on chain: `MAX_PACK_PRICE_USDG=250000000` at deploy, and
# PackSale checks it inside `_buy` as well as inside `setMachine`. This script reads the live
# value and refuses to run against a cap that would reject any machine in its list.
#
# Requires in contracts/.env:  RH_RPC_URL  and  OWNER_PRIVATE_KEY  (the cold admin key that
# Deploy.s.sol handed ownership to — NOT the deployer key). The key never leaves this machine.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
export PATH="$HOME/.foundry/bin:$PATH"

SALE="${1:?usage: ./enable-machines.sh <packSaleAddress> [--live] [machine ...]}"
LIVE="${2:-}"
[[ "$SALE" =~ ^0x[0-9a-fA-F]{40}$ ]] || { echo "!! '$SALE' is not an address"; exit 1; }

[[ -f .env ]] || { echo "!! contracts/.env not found"; exit 1; }
set -a; source .env; set +a
: "${RH_RPC_URL:?set RH_RPC_URL in .env}"
: "${OWNER_PRIVATE_KEY:?set OWNER_PRIVATE_KEY in .env (the cold admin key, post-transfer owner)}"
[[ "$OWNER_PRIVATE_KEY" == 0x* ]] || OWNER_PRIVATE_KEY="0x${OWNER_PRIVATE_KEY}"

# The full catalogue, in shop order: category first, then cheapest to dearest inside it.
# Mirrors frontend/src/catalogue.ts. A case lookup rather than an associative array — macOS
# ships bash 3.2, which has no `declare -A`.
ALL_MACHINES=(
  pokemon_25 pokemon_50 water_100 pokemon_250
  onepiece_50 onepiece_250
  basketball_100 basketball_250 football_100 football_250
  baseball_100 baseball_250 soccer_50 soccer_100 soccer_250 sports_100
  anime_75
  sealed_80
)

price_for() {
  case "$1" in
    pokemon_25)      echo 25000000 ;;
    pokemon_50)      echo 50000000 ;;
    water_100)       echo 100000000 ;;
    pokemon_250)     echo 250000000 ;;
    onepiece_50)     echo 50000000 ;;
    onepiece_250)    echo 250000000 ;;
    basketball_100)  echo 100000000 ;;
    basketball_250)  echo 250000000 ;;
    football_100)    echo 100000000 ;;
    football_250)    echo 250000000 ;;
    baseball_100)    echo 100000000 ;;
    baseball_250)    echo 250000000 ;;
    soccer_50)       echo 50000000 ;;
    soccer_100)      echo 100000000 ;;
    soccer_250)      echo 250000000 ;;
    sports_100)      echo 100000000 ;;
    anime_75)        echo 75000000 ;;
    sealed_80)       echo 80000000 ;;
    *) echo "!! unknown machine $1" >&2; exit 1 ;;
  esac
}

# Machines named on the command line win; otherwise the whole catalogue.
if [[ $# -gt 2 ]]; then
  MACHINES=("${@:3}")
elif [[ $# -gt 1 && "$LIVE" != "--live" ]]; then
  MACHINES=("${@:2}")
else
  MACHINES=("${ALL_MACHINES[@]}")
fi

# Validate every name BEFORE sending anything. Otherwise a typo in the eighth argument means
# seven machines are already enabled on chain when the script dies, which is a confusing state
# to be handed and an easy one to avoid.
for m in "${MACHINES[@]}"; do price_for "$m" >/dev/null; done

SIGNER=$(cast wallet address --private-key "$OWNER_PRIVATE_KEY")
OWNER=$(cast call "$SALE" "owner()(address)" --rpc-url "$RH_RPC_URL")
MAXP=$(cast call "$SALE" "maxPackPrice()(uint96)" --rpc-url "$RH_RPC_URL" | awk '{print $1}')

echo "PackSale : $SALE"
echo "owner    : $OWNER"
echo "signer   : $SIGNER"
echo "maxPrice : $MAXP  (\$$((MAXP / 1000000)))"
echo "machines : ${#MACHINES[@]}"
echo
if [[ "$(printf %s "$OWNER" | tr A-Z a-z)" != "$(printf %s "$SIGNER" | tr A-Z a-z)" ]]; then
  echo "!! OWNER_PRIVATE_KEY ($SIGNER) is not PackSale.owner ($OWNER). setMachine is onlyOwner."
  echo "   Confirm ownership was transferred to this key, or supply the right one."
  exit 1
fi

# Refuse up front rather than letting the dearest machines revert one by one. PriceAboveMax is
# thrown per call, so without this the run "succeeds" for most machines and the shop quietly
# comes up missing exactly the ones that take the most money.
OVER=()
for m in "${MACHINES[@]}"; do
  if [[ "$(price_for "$m")" -gt "$MAXP" ]]; then OVER+=("$m"); fi
done
if [[ ${#OVER[@]} -gt 0 ]]; then
  echo "!! maxPackPrice is \$$((MAXP / 1000000)), which is below: ${OVER[*]}"
  echo "   Every one of those would revert PriceAboveMax."
  echo
  # There is NO setMaxPackPrice. The only way to move the ceiling is setCaps, which writes
  # dailyPackCap, maxPackPrice AND maxOpenOrders in one call — so the other two must be passed
  # back at their CURRENT values or they are silently reset. They are read here rather than
  # assumed, because the defaults in the contract are not necessarily what is live.
  DCAP=$(cast call "$SALE" "dailyPackCap()(uint32)" --rpc-url "$RH_RPC_URL" | awk '{print $1}')
  MOPEN=$(cast call "$SALE" "maxOpenOrders()(uint32)" --rpc-url "$RH_RPC_URL" | awk '{print $1}')
  echo "   To raise it, preserving the other two caps at their current values:"
  echo "     cast send $SALE 'setCaps(uint32,uint96,uint32)' $DCAP <newCap6dp> $MOPEN \\"
  echo "       --private-key \$OWNER_PRIVATE_KEY --rpc-url \$RH_RPC_URL"
  echo
  echo "   (dailyPackCap=$DCAP and maxOpenOrders=$MOPEN read live just now. setCaps takes all"
  echo "    three; passing the wrong ones here quietly changes limits you did not mean to touch.)"
  exit 1
fi

if [[ "$LIVE" != "--live" ]]; then
  echo "==> dry run (nothing broadcast). Re-run with --live to send."
else
  echo "==> BROADCASTING setMachine x${#MACHINES[@]} from the owner key"
fi
echo

for m in "${MACHINES[@]}"; do
  ID=$(cast format-bytes32-string "$m")
  P=$(price_for "$m")
  printf '  setMachine(%-16s %11s, true)   # $%s\n' "$m," "$P" "$((P / 1000000))"
  if [[ "$LIVE" == "--live" ]]; then
    cast send "$SALE" "setMachine(bytes32,uint96,bool)" "$ID" "$P" true \
      --private-key "$OWNER_PRIVATE_KEY" --rpc-url "$RH_RPC_URL" >/dev/null
  fi
done

echo
echo "==> current on-chain state:"
for m in "${MACHINES[@]}"; do
  ID=$(cast format-bytes32-string "$m")
  RES=$(cast call "$SALE" "machines(bytes32)(uint96,bool)" "$ID" --rpc-url "$RH_RPC_URL" | tr '\n' ' ')
  printf '  %-15s -> %s\n' "$m" "$RES"
done
[[ "$LIVE" == "--live" ]] || echo -e "\n(dry run — state above is still the pre-run values)"
