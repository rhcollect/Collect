#!/usr/bin/env bash
#
# Put a **Pons V1** token on the site. One env change and a restart.
#
#   ./scripts/go-live-pons.sh 0xCA            # ship the CA
#   ./scripts/go-live-pons.sh --dry-run 0xCA  # run every check, change nothing
#   ./scripts/go-live-pons.sh --clear         # back to pre-launch
#
# WHY THIS IS FAST
#
# It sets one environment variable on the server and restarts the API. No frontend build and no
# rsync, because the token page asks the API for the contract address rather than reading it out
# of the bundle. That was done to stop the address living in two places; the side effect is that
# launching costs a restart.
#
# ⚠⚠ POOLS_TOKEN_ADDRESS WINS IF IT IS STILL SET.
#
# `config.ts` picks the reader with `POOLS_TOKEN_ADDRESS ? "pools" : "pons"`, so leaving the old
# pools.trade address in place would keep the pools.trade reader — and it would go on serving the
# OLD token's figures under the new launch, with no error anywhere. This script therefore deletes
# both POOLS_ variables as part of shipping, and says so.
#
# WHAT IT VERIFIES BEFORE TOUCHING ANYTHING
#
#   1. the address is well formed, and has code on Robinhood Chain
#   2. WHICH PONS GENERATION launched it, asked of both factories  <- the one that matters
#   3. its market exists — a v3 pool on V1, or the bonding curve and its phase on V2
#   4. who would actually be paid, resolved on chain
#   5. what is owed today
#
# ⭐ Check 2 is what makes a venue mix-up impossible to ship. A pools.trade or flap.sh token has
# a record in neither factory, so it fails there instead of producing a token page that quietly
# denies its own token exists.
#
# ⚠ The generation is DETECTED, not passed in. It is a fact about the token, written in the
# factory that launched it — a flag would only let a typo assert something false.
set -euo pipefail

VPS="${VPS:?set VPS, e.g. export VPS=root@…}"
APP_DIR=/root/pwa-api

# The sqlite file, which lives OUTSIDE the deploy tree so an rsync --delete cannot eat it.
# Needed here only by --clear/--pending, to wipe the persisted claim accumulator; see the long
# comment above that step for why clearing the CA alone is not enough.
DB_PATH="${DB_PATH:-/root/pwa-data/pwa.sqlite}"

# Where this script CHECKS its own work. Overridable because the human-facing domain has moved
# four times and this line does not get updated when it does.
#
# ⚠⚠ It pointed at gachaonrh.xyz, which has NO DNS A RECORD — so every verification curl came
# back empty and `--clear` failed its `live:false` assertion and exited FATAL *after* rewriting
# .env and restarting the service. The change lands, the script says it did not. That is the
# worst shape a deploy script can have.
#
# Defaults to huntgrails.xyz because that host is load-bearing for a reason unrelated to
# branding: every minted card's tokenURI names it, so it is the one origin that cannot be
# allowed to stop answering. If this check works, the API is genuinely reachable.
API="${API:-https://huntgrails.xyz/api}"
RPC=https://rpc.mainnet.chain.robinhood.com

FACTORY=0xA5aAb3F0c6EeadF30Ef1D3Eb997108E976351feB
LOCKER=0x736D76699C26D0d966744cAe304C000d471f7F35
# V2. ⚠ Pons has moved this factory before, and the retired one still answers reads — it simply
# has no record of a recent launch, which is indistinguishable from "not a Pons token".
V2_FACTORY=0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e
ESCROW=0xd3AFEB2a57f70eF218Aa82451c51B2fb0416Ac9e
V3_FACTORY=0x1f7d7550B1b028f7571E69A784071F0205FD2EfA
WETH=0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73
ZERO=0x0000000000000000000000000000000000000000

DRY=false
CLEAR=false
PENDING=false
CA=""
EXPECT_FEE_WALLET=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY=true; shift ;;
    --clear) CLEAR=true; shift ;;
    # Load a CA that does not exist yet. See the block below for why this is safe.
    --pending) PENDING=true; shift ;;
    --expect-fee-wallet) EXPECT_FEE_WALLET="${2:?--expect-fee-wallet needs an address}"; shift 2 ;;
    *) CA="$1"; shift ;;
  esac
done

command -v cast >/dev/null || { echo "FATAL: cast not found — add foundry to PATH" >&2; exit 1; }

if [[ "$PENDING" == true ]]; then
  #
  # PRE-LOAD A CA THAT HAS NOT LAUNCHED YET.
  #
  # The operator generates the address before deploying and wants the site to pick the token up
  # the INSTANT it exists, with no command to remember at launch. That works because the reader
  # fails closed: ponsV1.ts asks the V1 factory for a launch record, gets nothing, and
  # /token/stats answers `live:false`, so the page keeps showing `CA: TBA` and no wrong number
  # is ever displayed. The moment a real V1 launch lands at this address, the next poll (30s
  # cache) lights the page up on its own.
  #
  # ⚠ The launch-record and pool checks CANNOT run here — that is the entire point of the mode —
  # so this is the one path that ships a CA nothing has verified. The checksum is verified,
  # because a mistyped address re-checksums silently and would sit here looking correct forever.
  # ➤ Re-run WITHOUT --pending after launching, to actually verify the fee wallet and the pool.
  #
  [[ -n "$CA" ]] || { echo "usage: $0 --pending <tokenAddress>" >&2; exit 1; }
  [[ "$CA" =~ ^0x[0-9a-fA-F]{40}$ ]] || { echo "FATAL: '$CA' is not a 20-byte address" >&2; exit 1; }
  SUM=$(cast to-check-sum-address "$CA")
  if [[ "$CA" != "$SUM" && "$CA" != "$(echo "$CA" | tr 'A-Z' 'a-z')" ]]; then
    echo "FATAL: '$CA' has a BAD CHECKSUM. Its correct form is $SUM." >&2
    echo "       A mistyped address still looks like an address. Nothing was changed." >&2
    exit 1
  fi
  echo "==> pre-loading $CA (not launched yet)"
  CODE=$(cast code --rpc-url "$RPC" "$CA"); if [[ ${#CODE} -gt 4 ]]; then
    echo "    note: this address ALREADY has code — re-run without --pending to verify it fully."
  else
    echo "    confirmed: nothing deployed there yet, which is expected"
  fi
  echo "    the page stays on CA: TBA until a real Pons V1 launch lands at this address"

elif [[ "$CLEAR" == false ]]; then
  [[ -n "$CA" ]] || { echo "usage: $0 [--dry-run] <tokenAddress> | --pending <addr> | --clear" >&2; exit 1; }
  [[ "$CA" =~ ^0x[0-9a-fA-F]{40}$ ]] || { echo "FATAL: '$CA' is not a 20-byte address" >&2; exit 1; }

  echo "==> 1/5 code on Robinhood Chain"
  CODE=$(cast code --rpc-url "$RPC" "$CA")
  if [[ ${#CODE} -le 4 ]]; then
    echo "FATAL: $CA has NO CODE on Robinhood Chain." >&2
    echo "       Wrong chain, or the launch has not landed. Nothing was changed." >&2
    exit 1
  fi
  echo "    ok, ${#CODE} bytes"

  trim() { echo "$1" | sed -E 's/^ +//; s/ +$//; s/ \[.*\]$//'; }
  lc() { echo "$1" | tr '[:upper:]' '[:lower:]'; }

  #
  # WHICH GENERATION LAUNCHED THIS TOKEN.
  #
  # ⛔ V1 stopped accepting launches — `launchEnabled()` on the V1 factory reads false since
  # 12 Aug 2026 — so every new token is V2 and V2 is asked first. A token cannot exist in both
  # factories, so the order only changes latency.
  #
  # This is DETECTED, never passed in. The generation is a fact about the token written in the
  # factory that made it, and a flag would let a typo assert something false. Same reasoning as
  # backend/src/ponsReader.ts, which does exactly this at runtime.
  #
  echo "==> 2/5 which Pons generation launched it"
  V2REC=$(cast call --rpc-url "$RPC" "$V2_FACTORY" \
    'getLaunchedToken(address)((address,address,address,address,address,uint256,uint24,int24,uint16,bool,uint8,uint256,uint256,uint256,bool))' \
    "$CA" 2>/dev/null || true)
  V2REC=${V2REC#(}; V2REC=${V2REC%)}
  IFS=',' read -r -a G <<< "$V2REC"
  V2_EXISTS=$(trim "${G[14]:-false}")

  if [[ "$V2_EXISTS" == "true" ]]; then
    GEN=v2
    CURVE=$(trim "${G[1]}")
    DEPLOYER=$(trim "${G[2]}")
    FEE_WALLET=$(trim "${G[3]}")
    PAIR_TOKEN=$(trim "${G[4]}")
    echo "    Pons V2 — curve $CURVE, deployer $DEPLOYER"
  else
    GEN=v1
    # The V1 record is a different struct; `exists` is the twelfth field and `poolFee` the eleventh.
    REC=$(cast call --rpc-url "$RPC" "$FACTORY" \
      'getLaunchedToken(address)((address,address,address,address,uint256,uint256,uint256,uint256,uint256,bool,uint24,bool,uint256))' \
      "$CA")
    REC=${REC#(}; REC=${REC%)}
    IFS=',' read -r -a F <<< "$REC"
    DEPLOYER=$(trim "${F[1]}")
    IS_TOKEN0=$(trim "${F[9]}")
    POOL_FEE=$(trim "${F[10]}")
    EXISTS=$(trim "${F[11]}")

    if [[ "$EXISTS" != "true" ]]; then
      echo "FATAL: NEITHER Pons factory has a launch record for $CA." >&2
      echo "       V2 $V2_FACTORY" >&2
      echo "       V1 $FACTORY" >&2
      echo "       That means this token did not come from Pons at all — a flap.sh or" >&2
      echo "       pools.trade launch has no record here. Nothing was changed." >&2
      exit 1
    fi
    echo "    Pons V1 — deployer $DEPLOYER, poolFee $POOL_FEE, isToken0 $IS_TOKEN0"
  fi

  if [[ "$GEN" == v1 ]]; then
    echo "==> 3/5 the pool exists"
    POOL=$(cast call --rpc-url "$RPC" "$V3_FACTORY" 'getPool(address,address,uint24)(address)' "$CA" "$WETH" "$POOL_FEE")
    if [[ "$(lc "$POOL")" == "$(lc "$ZERO")" ]]; then
      echo "FATAL: no Uniswap pool for $CA/WETH at fee $POOL_FEE. Nothing was changed." >&2
      exit 1
    fi
    echo "    ok, $POOL"

    echo "==> 4/5 who the locker pays"
    # feeRedirects is an OVERRIDE and reads zero for most tokens; the default recipient is the
    # deployer. Reporting "no fee wallet" on a zero would be wrong for the ordinary case.
    REDIRECT=$(cast call --rpc-url "$RPC" "$LOCKER" 'feeRedirects(address)(address)' "$CA")
    if [[ "$(lc "$REDIRECT")" == "$(lc "$ZERO")" ]]; then
      FEE_WALLET="$DEPLOYER"
      echo "    $FEE_WALLET  (no redirect set, so the locker pays the deployer)"
    else
      FEE_WALLET="$REDIRECT"
      echo "    $FEE_WALLET  (redirected)"
    fi
  else
    #
    # ⚠⚠ A V2 launch is NOT tradeable the moment it exists, and it is not tradeable the moment
    # the curve fills either. It lives on a bonding curve, and graduating into a pool is a
    # SEPARATE permissionless call. Reporting the curve's state is the honest answer; inferring
    # "pool" from a full curve would describe a market that does not exist.
    #
    echo "==> 3/5 the curve"
    GRADUATED=$(cast call --rpc-url "$RPC" "$CURVE" 'graduated()(bool)' 2>/dev/null || echo unknown)
    RESERVES=$(cast call --rpc-url "$RPC" "$CURVE" 'getReserves()(uint256,uint256)' 2>/dev/null | tr '\n' ' ' || true)
    if [[ "$GRADUATED" == "true" ]]; then
      echo "    graduated — trading in a Uniswap v4 pool"
    else
      echo "    on the curve (graduated=false), reserves: $RESERVES"
    fi

    echo "==> 4/5 who the escrow pays"
    # ⭐ Named outright in the launch record on V2. No redirect to resolve, no deployer fallback.
    if [[ "$(lc "$FEE_WALLET")" == "$(lc "$ZERO")" ]]; then
      echo "FATAL: the launch names no creatorFeeRecipient. Fees would be unclaimable." >&2
      exit 1
    fi
    echo "    $FEE_WALLET  (creatorFeeRecipient, fixed at launch)"
  fi

  if [[ -n "$EXPECT_FEE_WALLET" && "$(lc "$FEE_WALLET")" != "$(lc "$EXPECT_FEE_WALLET")" ]]; then
    echo "FATAL: fees go to $FEE_WALLET, not $EXPECT_FEE_WALLET." >&2
    echo "       The fee wallet is fixed in the launch transaction. Nothing was changed." >&2
    exit 1
  fi

  echo "==> 5/5 what is owed today"
  if [[ "$GEN" == v1 ]]; then
    # collectFees is nonpayable, so this is a simulation. NoFeesToCollect is the normal answer
    # for a token that has not traded yet and is NOT a failure.
    PENDING=$(cast call --rpc-url "$RPC" --from "$FEE_WALLET" "$LOCKER" \
      'collectFees(address)(uint256,uint256)' "$CA" 2>&1 | tr '\n' ' ' || true)
    case "$PENDING" in
      *6a4ea9e4*) echo "    nothing accrued yet (NoFeesToCollect). Normal for a fresh launch." ;;
      *ea8e4eb5*) echo "FATAL: the locker refuses $FEE_WALLET (NotAuthorized). Fee routing is wrong." >&2; exit 1 ;;
      *) echo "    pending (pool ordering): $PENDING" ;;
    esac
  else
    #
    # 🔴 The escrow keys balances by recipient AND by asset, and native ether has its own
    # function. Asking `balanceOf` about a launch priced in a stock is not an error: it answers
    # zero, which reads as "earned nothing" while the money sits there.
    #
    if [[ "$(lc "$PAIR_TOKEN")" == "$(lc "$ZERO")" ]]; then
      OWED=$(cast call --rpc-url "$RPC" "$ESCROW" 'balanceOf(address)(uint256)' "$FEE_WALLET" 2>/dev/null || echo "?")
      echo "    $OWED wei of ether, claimable by $FEE_WALLET"
    else
      OWED=$(cast call --rpc-url "$RPC" "$ESCROW" 'balanceOfToken(address,address)(uint256)' "$FEE_WALLET" "$PAIR_TOKEN" 2>/dev/null || echo "?")
      echo "    $OWED base units of $PAIR_TOKEN, claimable by $FEE_WALLET"
      echo "    ⚠ priced in a token, not ether — the site reports its fees as an em dash"
    fi
    echo "    ⭐ claim() pays msg.sender, so $FEE_WALLET must sign it and needs gas."
  fi
fi

if [[ "$DRY" == true ]]; then
  echo
  echo "==> dry run. Every check passed and nothing was changed."
  exit 0
fi

# ---------------------------------------------------------------- the fee baseline
#
# ⭐⭐ What the fee recipient was ALREADY owed the instant this token went live.
#
# The Pons V2 escrow pools by RECIPIENT and never by launch, so reusing a fee address hands the
# previous token's unclaimed earnings to the new one's dashboard. That is not hypothetical: the
# 15 Aug launch was cleared for a relaunch on the same recipient with 0.00129 ETH still sitting
# in escrow, which would have opened the next token at roughly $5 it never earned.
#
# Captured HERE, at the moment of go-live, rather than by hand — the old token stays tradeable
# until the new one replaces it, so any figure written down earlier is stale by the time it is
# used. Cleared on --clear and on --pending, because neither is a live launch.
BASELINE=0
if [[ "$CLEAR" != true && "$PENDING" != true && -n "${FEE_WALLET:-}" ]]; then
  BASELINE=$(cast call 0xd3AFEB2a57f70eF218Aa82451c51B2fb0416Ac9e \
    "balanceOf(address)(uint256)" "$FEE_WALLET" --rpc-url "$RPC" 2>/dev/null | awk '{print $1}')
  [[ "$BASELINE" =~ ^[0-9]+$ ]] || BASELINE=0
  if [[ "$BASELINE" != "0" ]]; then
    echo "==> fee baseline: $BASELINE wei already owed to $FEE_WALLET before this launch"
    echo "    subtracted from the lifetime figure, so the page reports THIS token's fees."
  fi
fi

# ---------------------------------------------------------------- the claim accumulator
#
# ⛔⛔ THE BASELINE IS ONLY HALF THE RESET. The other half lives in the DATABASE.
#
# `settledFees` computes `gross = pending + settled`, and `settled` is NOT read from chain — the
# escrow is unverified and emits no FeesClaimed event, so claims are counted by watching the
# escrow FALL and accumulating the drops into two `meta` rows:
#
#   pons_v2_claimed_wei        running total of every claim ever seen
#   pons_v2_last_pending_wei   the previous reading, to spot the next fall
#
# Those rows survive a restart on purpose — that is the whole point of persisting them — which
# means they also survive a RELAUNCH unless something clears them. Clearing the CA and capturing
# a fresh baseline does nothing to them.
#
# The failure this prevents: 17 Aug 2026, the 15 Aug token was cleared for a relaunch on the
# same fee recipient with pons_v2_claimed_wei = 1294265796325463 (0.00129 ETH). The baseline
# covers what is sitting in ESCROW at launch; it cannot subtract claims that were already swept
# OUT of escrow and booked here. The new token's page would have opened at ~$2.40 of fees it
# never earned — and because the high-water mark exists so the figure cannot collapse during a
# claim, that overstatement would have been permanent.
#
# Wiped on --clear and on --pending, alongside the baseline, for exactly the same reason: a
# token that is not live has no claim history to carry.
#
# ⚠⚠ WIPED AFTER THE RESTART, NEVER BEFORE, and the order is load-bearing.
#
# Before the restart the service is still serving the OLD, LIVE CA, and any visitor hitting
# /token/stats inside the 30s cache window makes `settledFees` write the old token's pending
# straight back into pons_v2_last_pending_wei. Deleting the rows and then letting one request
# repopulate that one leaves `claimed` absent but `last` high — and the very first reading of
# the NEXT token then looks like a fall of the whole amount and books it as a claim. Wiping
# before the restart would therefore FABRICATE the exact figure it exists to remove.
#
# After the restart the CA is gone, so `settledFees` returns 0 at the `launchRecord()` guard
# before it can touch the store. Nothing can repopulate the rows and the delete is final.
echo "==> updating $APP_DIR/.env on $VPS"
# POOLS_ is deleted, not just overwritten: it is what decides the reader.
ssh "$VPS" "cd $APP_DIR && cp .env .env.bak-token-\$(date +%Y%m%d-%H%M%S) && \
  sed -i '/^POOLS_TOKEN_ADDRESS=/d;/^POOLS_FEE_TOKEN_ID=/d;/^PONS_TOKEN_ADDRESS=/d;/^PONS_FEE_WALLET=/d;/^PONS_FEE_BASELINE_WEI=/d' .env && \
  printf 'PONS_TOKEN_ADDRESS=%s\n' '$( [[ $CLEAR == true ]] && echo '' || echo "$CA" )' >> .env && \
  printf 'PONS_FEE_BASELINE_WEI=%s\n' '$BASELINE' >> .env && \
  systemctl restart pwa-api"

if [[ "$CLEAR" == true || "$PENDING" == true ]]; then
  echo "==> clearing the persisted claim accumulator"
  ssh "$VPS" "sqlite3 '$DB_PATH' \"delete from meta where key in ('pons_v2_claimed_wei','pons_v2_last_pending_wei');\"" \
    || { echo "FATAL: could not clear the claim accumulator — the next launch would inherit this token's claims" >&2; exit 1; }
  LEFT=$(ssh "$VPS" "sqlite3 '$DB_PATH' \"select count(*) from meta where key like 'pons_v2_%';\"" | tr -d '[:space:]')
  [[ "$LEFT" == "0" ]] \
    && echo "    accumulator empty. The next launch starts its fee history at zero." \
    || { echo "FATAL: $LEFT pons_v2_ rows still present after the delete" >&2; exit 1; }
fi

for _ in $(seq 1 20); do
  sleep 1
  BODY=$(curl -s -m 5 "$API/token/stats" || true)
  [[ -n "$BODY" ]] && break
done

echo "==> /token/stats now says:"
echo "    $BODY"

if [[ "$CLEAR" == true ]]; then
  echo "$BODY" | grep -q '"live":false' \
    && echo "==> back to pre-launch." \
    || { echo "FATAL: expected live:false" >&2; exit 1; }
elif [[ "$PENDING" == true ]]; then
  # live:false is the CORRECT answer here, and the proof that nothing false is on the page.
  echo "$BODY" | grep -q '"live":false' \
    && echo "==> pre-loaded. The page shows CA: TBA and will light up by itself at launch." \
    || { echo "WARN: expected live:false for an unlaunched CA — check what is at that address" >&2; }
else
  echo "$BODY" | grep -qi "${CA#0x}" \
    && echo "==> LIVE. The CA is on the site." \
    || { echo "FATAL: the API is not serving that address — check $APP_DIR/.env" >&2; exit 1; }
  echo
  echo "    Fees read as pending plus already-claimed, valued across BOTH legs — V1 pays in"
  echo "    WETH and in the token, and a selling stretch pays only the token."
fi
