#!/usr/bin/env bash
#
# Point the worker at the new Fulfiller, immediately after the operator role is rotated.
#
# TIMING. From the moment MirrorNFT.setOperator lands, the OLD Fulfiller can no longer mint —
# and the worker is still calling it. Pack fulfilment is broken until this runs. The pipeline
# retries, so an order caught in the window recovers rather than failing, but the window should
# be seconds, not minutes. Run this the instant both rotation transactions confirm.
set -euo pipefail

NEW="${1:?usage: ./scripts/repoint-fulfiller.sh <newFulfillerAddress>}"
VPS="${VPS:?set VPS, e.g. export VPS=$VPS}"
RPC="https://rpc.mainnet.chain.robinhood.com"
MIRROR="0x24eb4103eA447aE25a333ce6c0099E53Fd09E048"

[[ "$NEW" =~ ^0x[0-9a-fA-F]{40}$ ]] || { echo "FATAL: '$NEW' is not an address"; exit 1; }

echo "==> refusing to repoint unless the rotation actually landed"
OP=$(cast call "$MIRROR" "operator()(address)" --rpc-url "$RPC")
if [[ "$(printf %s "$OP" | tr A-Z a-z)" != "$(printf %s "$NEW" | tr A-Z a-z)" ]]; then
  echo "FATAL: MirrorNFT.operator is $OP, not $NEW."
  echo "       Send MirrorNFT.setOperator first — repointing now would break fulfilment"
  echo "       instead of fixing it."
  exit 1
fi
echo "    operator is $OP"

echo "==> repointing the worker and restarting"
ssh "$VPS" "cd /root/pwa-api && \
  sed -i 's|^FULFILLER_ADDRESS=.*|FULFILLER_ADDRESS=$NEW|' .env && \
  grep '^FULFILLER_ADDRESS=' .env && \
  systemctl restart pwa-api && sleep 4 && systemctl is-active pwa-api"

echo "==> deposits should now report enabled"
for i in $(seq 1 10); do
  if curl -s --max-time 10 https://rhcards.xyz/api/health | grep -q '"depositsEnabled":true'; then
    echo "    depositsEnabled: true"; exit 0
  fi
  sleep 2
done
echo "    WARNING: still false. Check that PackSale.setOperator also landed."
