# The next pack open — runbook

One open unblocks three verifications that have no other route: **Flow B end to end**, the
**marketplace's first real listing**, and the **first live withdraw event**. Doing them ad hoc
would waste the opportunity, so this is the order, with the command for each step.

The first open produced evidence rather than impressions, and that is why we still know exactly
what it proved. Do the same here.

Every command writes to `backend/captures/<timestamp>-<mode>.json` as well as the console.

---

## Before you buy

```
cd backend
node --experimental-strip-types scripts/readiness.mjs      # what blocks an open
node --experimental-strip-types scripts/capture-open.mjs snapshot
```

`readiness.mjs` must report zero blockers. The snapshot is the before-state every later
comparison is made against — balances, block height, CC stock, DB counts.

## During

```
node --experimental-strip-types scripts/capture-open.mjs watch
```

Leave it running through the buy. Every state change is timestamped. Ctrl-C at MINTED.

## After the mint

```
node --experimental-strip-types scripts/capture-open.mjs verify <orderId>
```

Checks the card row, the artwork, and the **immutable** on-chain `cardMeta` — the windows and
`tokenURI` are frozen at mint, so this is the only chance to check them for this token.

⚠ The `grade` and `name` fix was proven on 20 Jul against card #1's memo, so this run should
show a real card name (not a truncated set title) and a real grade. If it does not, the fix
regressed — check `toCardMetadata` in `cc/client.ts`.

---

## Then the three that need a mirror

Do them in this order. Each consumes the card in a way the next cannot undo, so **once you sell
back or withdraw, that card is gone from the other paths.**

### 1. Marketplace — non-destructive, do it first

List the card from the UI, then:

```
node --experimental-strip-types scripts/capture-open.mjs market <tokenId>
```

This is the first time the book has ever rendered a real listing. It checks the fields that
used to be placeholders: a real name rather than `Card #7`, a real tier rather than grey, a
non-zero insured value (the tile divides the ask by it), artwork, `listedAt` from the block
rather than `Date.now()`, and `isFillable` read from chain rather than hardcoded true.

Cancel the listing afterwards if you want to use the card for step 2 or 3.

### 2. Sell-back (Flow B) — destructive, the card goes to Collector Crypt

⚠ Below about **$41 insured a sell-back loses money** (settled: absorbed deliberately). Also
note the card must be within the value ceiling (`SELL_BACK_MAX_VALUE_USD` in the operator env —
an operational detail kept out of this repo; check the server value).

Start the sell-back from the UI, then:

```
node --experimental-strip-types scripts/capture-open.mjs sellback <tokenId>
```

Watches the buyback through its states and checks what can only be checked while it happens:
the payout the seller actually receives, whether the **reprice** fired (a stale quote must
never underpay), the card moving to `SOLD_TO_CC` so `/reserves` stops counting it, and the
mirror being burned.

### 3. Withdraw (Flow C) — destructive, the card leaves custody for good

Withdraw from the UI, then:

```
node --experimental-strip-types scripts/capture-open.mjs withdraw <tokenId>
```

⚠⚠ **The one thing to check by eye: the decoded destination.** `UnwrapRequested` carries 32 raw
bytes and the decode FAILS OPEN — corrupted bytes are still a valid address roughly half the
time, so "structurally valid" proves nothing. Compare `solana_dest` character by character
against what was actually typed into the UI, BEFORE trusting the relay.

The round trip is pinned by tests and was proven against a real ABI-encoded event on 20 Jul,
but this is the first time it runs against an event the contract actually emitted.

The mode also confirms the asset arrived at the destination and that the card moved to
`UNWRAPPED` so reserves stop counting it.

---

## If something goes wrong

- **Sell-back**: `SELL_BACK_ENABLED=false` in the VPS `.env` and restart. An arriving mirror is
  swept back to the sender rather than sold.
- **Withdraw**: `WITHDRAW_ENABLED=false` and restart. Queued claims survive and relay when it
  is turned back on — off means "do not send", never "do not watch".
- **Everything**: `PackSale.pause()` from the guardian key, which is still the hot worker key
  precisely so a pause does not need the cold key.

Note that a withdraw cannot be undone at all. The mirror is burned before the event fires, so
there is no state to roll back to — only the relayer's queue, which is why it records first and
decides second.
