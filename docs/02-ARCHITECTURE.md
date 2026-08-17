# DOC 02 — SYSTEM ARCHITECTURE

## 1. Components

```
[User browser]
   │  wallet connect (RH Chain), USDG payment, reveal UI
   ▼
[Frontend]  (existing hosted website; doc 05)
   │  reads: HTTP API (order status, quotes, collection, proofs)
   │  writes: on-chain txs only (PackSale.buy, Mirror.burnFor*)
   ▼
[PackSale contract]──[MirrorNFT contract]        (Robinhood Chain; doc 03)
   │ events                       ▲ mint/burn (operator-gated)
   ▼                              │
[Backend worker]──────────────────┘              (doc 04)
   ├─ Order fulfillment queue (JIT pipeline)
   ├─ Across bridge client (USDG↔USDC)
   ├─ CC client (pack open / buyback / metadata)   ← interfaces from doc 01
   ├─ Buyback engine (quote, execute, payout)
   ├─ Unwrap relayer (burn event → Solana NFT transfer)
   ├─ Treasury ledger + profit sweep
   └─ HTTP API for frontend (read-only + quote endpoints)
   ▼
[Solana operator wallet]  = custody of underlying CC NFTs + working USDC/SOL
```

Single backend process at launch (queue + API in one Node service, SQLite). Every
sub-system behind an interface so floats/multi-worker can be added later without rewrites.

## 2. Canonical data model (SQLite)

```
orders(
  id INTEGER PK,                    -- also the on-chain orderId
  buyer TEXT,                       -- RH Chain address
  machine_id TEXT,                  -- CC machine identifier
  price_usdg TEXT,                  -- exact amount paid
  status TEXT,                      -- CREATED|BRIDGING|OPENING|REVEALED|MINTED|REFUNDED|FAILED
  rh_pay_tx TEXT, bridge_deposit_tx TEXT, bridge_fill_tx TEXT,
  cc_open_tx TEXT,                  -- Solana signature (order-binding proof)
  solana_mint TEXT,                 -- revealed NFT mint address
  mirror_token_id TEXT,
  created_at, updated_at, deadline_at
)

cards(
  solana_mint TEXT PK,
  cert_number TEXT, grade TEXT, name TEXT, image_url TEXT,
  insured_value_usd TEXT, insured_value_fetched_at,
  reveal_at,                        -- starts the windows
  cc_window_ends_at,                -- reveal + 72h
  user_window_ends_at,              -- reveal + 66h
  state TEXT,                       -- CUSTODY|SOLD_TO_CC|UNWRAPPED|BURNED|SALVAGE
                                    -- SALVAGE: order was force-refunded, so we hold a real
                                    -- card with no mirror and no user claim. Liquidate per
                                    -- doc 06 runbook 3. Never mintable, never sellable to
                                    -- a user; excluded from proof-of-reserves mirror
                                    -- matching but listed separately as operator-owned.
  owner_mirror_token_id TEXT
)

buybacks(
  id PK, mirror_token_id, quoted_user_rate_bps, quoted_usdg, cc_quote_bps,
  status TEXT,                      -- QUOTED|USER_CONFIRMED|CC_SOLD|BRIDGED|PAID|FAILED
  cc_sell_tx TEXT, bridge_txs TEXT, payout_tx TEXT, timestamps...
)

unwraps(id PK, mirror_token_id, dest_solana_address, fee_usdg, status, transfer_tx, ...)

treasury_events(id PK, kind TEXT, amount TEXT, token TEXT, chain TEXT, tx TEXT, note, at)
  -- kinds: PACK_REVENUE, SPREAD_REVENUE, UNWRAP_FEE, BRIDGE_FEE, GAS, REFUND,
  --        FORCE_REFUND, PROFIT_SWEEP
  -- FORCE_REFUND is a loss event: we paid CC for a pack, refunded the user in full, and
  -- hold an unsold card. Ledger records the refund amount as cost and the salvage card's
  -- insured value as a memo (not revenue until actually liquidated).
```

State machines are strict: transitions only via the worker; every transition logged with tx
references. Crash recovery = replay from last consistent state (doc 04 §8).

## 3. Flow A — pack open (JIT)

```
1  User: PackSale.buy(machineId) with USDG approve+transferFrom (price read from
   contract's machine config, synced from CC menu by ops job).
2  Contract: locks funds, emits OrderCreated(orderId, buyer, machineId, price),
   sets deadline = now + TIMEOUT (config; from T4 measurements, default 10 min).
3  Worker: sees event → order CREATED→BRIDGING → Across deposit of that exact
   payment (minus nothing; worker gas covers fees at launch, netted in ledger).
4  Fill lands (USDC, Solana) → BRIDGING→OPENING → CC pack-open tx sent with
   ORDER BINDING: memo/instruction containing orderId + a commitment hash
   (doc 04 §3) — posted before reveal is readable.
5  Reveal read → cards row created (metadata via T2 schema; windows computed)
   → OPENING→REVEALED → MirrorNFT.mint(buyer, tokenId, metadata incl. cc_open_tx)
   → REVEALED→MINTED. Frontend polls order status; reveal animation resolves.
6  Failure at any step past payment: retry policy per step; if deadline passes
   without MINTED, anyone can call PackSale.refund(orderId) (also auto-called by
   worker) → REFUNDED. Funds return in full. If the CC open succeeded but a later
   step failed, worker MUST complete mint (never refund after a pack was opened —
   invariant enforced by checking cc_open_tx before refund).
7  ESCAPE HATCH (human only). If the mint is still unrecoverable after the bounded
   retry budget AND the order is ≥2h old, an operator calls PackSale.forceRefund(
   orderId, reason) with the owner key. Buyer made whole; order terminal; the card we
   hold becomes SALVAGE inventory. The worker never triggers this — step 6's invariant
   is unchanged, and this is the documented exception to it, not an automated path.
```

## 4. Flow B — instant sell (settle-then-pay)

```
1  Frontend requests quote: GET /quote/:mirrorId → worker fetches CC live quote for
   the underlying card → userRate = ccRate − 500bps → returns {usdg, expiresIn: 60s}.
2  User signs a sell intent (EIP-712 message, no gas) OR calls Mirror.requestSell —
   choose EIP-712 at launch (cheaper, simpler); contract escrow not needed because
   settle-then-pay means we control the asset and pay after.
3  Worker: re-validates CC quote (if moved >25bps against user, re-quote and require
   re-confirm) → executes CC buyback sale on Solana → receives USDC →
   Across USDC→USDG → transfers quoted USDG to user → burns mirror.
4  Any leg fails → buyback FAILED, user keeps mirror, nothing paid, nothing owed.
   If CC sale succeeded but payout leg fails → retry payout until success (funds are
   in our custody; this is a must-complete, alert if stuck >15 min).
5  Sells disabled automatically when now > user_window_ends_at (66h).
```

## 5. Flow C — unwrap to user's Solana wallet

```
1  User calls Mirror.burnForUnwrap(tokenId, solanaAddressBytes) — during buyback
   window this requires unwrap fee in USDG per config (0 or 5% of insured value,
   set by T3 result); after window, fee = 0 (or flat gas fee).
2  Relayer sees UnwrapRequested event → transfers underlying NFT from custody to
   the address → stores tx sig → card state UNWRAPPED. Receipt shown in UI.
3  Address validation: checksum/format checked in frontend AND worker; transfers
   only after mirror burn is final.
```

## 6. Flow D — physical shipping (self-serve)

No backend machinery beyond Flow C. UI flow: "Ship it home" → explains the two steps
(unwrap → redeem on CC) → runs Flow C → shows the CC redemption guide (doc 05 §7) with
honest cost preview: CC 2% vault fee + shipping/insurance + possible import duties (EU).

## 7. Config (single source of truth, env + on-chain where enforcing)

```
MACHINES=[{ccMachineId, priceUsdg, enabled}]   -- synced from CC menu; on-chain in PackSale
MAX_PACK_PRICE_USDG=55                         -- on-chain enforced
SPREAD_BPS=500
USER_WINDOW_HOURS=66
UNWRAP_FEE_DURING_WINDOW_BPS=500|0             -- from T3
ORDER_TIMEOUT_MIN=10                           -- from T4
QUOTE_TTL_SEC=60
QUOTE_DRIFT_REVALIDATE_BPS=25
GEO_BLOCKLIST=[...]                            -- frontend + API enforced
PAUSED=false                                   -- master switch, on-chain
```

## 8. Health gating (invariant 3)

A `/health` evaluation runs every 30s and before accepting any purchase:
- Across route quote succeeds for current pack size (both directions)
- CC machine available (T1-derived check)
- Operator SOL + RH ETH gas above thresholds
- Worker queue depth below limit; no stuck orders
Any failure → contract paused (ops or automated guardian key) → UI "restocking".
