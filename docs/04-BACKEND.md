# DOC 04 — BACKEND WORKER (TypeScript / Node 20)

One deployable service: `worker/` (queue processors + chain listeners) and `api/` (HTTP,
read-only + quotes) sharing one SQLite DB. Everything idempotent and crash-recoverable.

## 1. Module layout

```
src/
  config.ts            // typed env + config schema (doc 02 §7)
  db/                  // schema, migrations, repositories (orders, cards, buybacks, ...)
  chains/rh.ts         // viem clients: event subscription, tx send, PackSale/Mirror ABIs
  chains/solana.ts     // connection, operator keypair, tx helpers w/ priority fees
  bridge/across.ts     // quote(), deposit(), waitForFill(), status(); route health
  bridge/fallback.ts   // interface stub: USDG0+Jupiter route, manual-mode flag
  cc/client.ts         // FROM T1/T2/T3: openPack(), readReveal(), getBuybackQuote(),
                       // executeBuyback(), machineStatus(), fetchCardMeta()
  pipeline/fulfill.ts  // order state machine (Flow A)
  pipeline/buyback.ts  // Flow B
  pipeline/unwrap.ts   // Flow C relayer
  treasury/ledger.ts   // treasury_events writes; profit computation; sweep job
  ops/health.ts        // health gating + guardian pause; metrics
  ops/force-refund.ts  // human-only CLI escape hatch (owner key, never the worker's)
  api/server.ts        // endpoints (§5)
```

## 2. Fulfillment pipeline (Flow A) — implementation notes

- RH event listener (websocket w/ polling fallback) writes orders idempotently by orderId.
- Each state transition is a DB transaction storing the external tx reference BEFORE
  awaiting confirmation, so recovery can resume (e.g. status=BRIDGING with deposit tx
  stored → on restart, poll fill status rather than re-depositing).
- Retries: per-step exponential backoff; bounded attempts; distinct alert per step.
- Deadline monitor: separate loop; refunds via contract call when eligible AND
  cc_open_tx IS NULL. If cc_open_tx exists, fulfillment is must-complete (invariant:
  never refund an opened pack; alert if blocked >15 min).
- The worker has NO code path that calls `forceRefund`. The owner key is not loaded into
  the worker process at all (worker holds the operator key only — doc 06 §4), so the hatch
  is unreachable from automation by construction, not just by convention. It is invoked
  by a human via a separate `ops/force-refund.ts` CLI that prompts for the reason string
  and refuses to run without an explicit `--confirm` plus the order's current state
  printed back. After the tx confirms, the CLI writes the FORCE_REFUND treasury event and
  flips the card row to SALVAGE.
- Solana sends: compute-budget priority fees from a fee oracle (recent fees percentile),
  confirmation at `confirmed` for flow, `finalized` recorded before mint.

## 3. Order binding (integrity guarantee)

Goal: prove to any user that their order was bound to one specific CC pack-open BEFORE we
could see the result — we cannot cherry-pick or reassign reveals.

- At OPENING: build the CC open tx and prepend a Memo-program instruction (same tx):
  `bind:v1:{orderId}:{keccak(orderId ∥ buyer ∥ rhPayTxHash)}`.
  (If T1 shows CC's instruction set tolerates no extra instruction in the same tx, fall
  back to: send memo-commitment tx first, then the open tx referencing it, both recorded;
  same-tx is strongly preferred.)
- Store the Solana signature as cc_open_tx; put it (and explorer link) in mirror tokenURI
  and the reveal UI ("verify this rip").
- Assignment discipline: strictly one open per order, processed FIFO per machine; the
  reveal from tx X belongs to the order in tx X's memo, no exceptions in code.
- Publish `/proof/:orderId` returning the full chain: RH pay tx → bridge txs → CC open tx
  (with memo) → solana mint → mirror token.

## 4. CC client + metadata cache

- Built entirely from T1–T3 findings; treat as the most fragile module. Version it,
  integration-test against mainnet with tiny amounts behind a `LIVE_TEST` flag.
- Card metadata cached in `cards`; insured value refreshed: on reveal, on every quote,
  and max-age 10 min during an active buyback window.
- Machine menu sync job (hourly): update prices/enabled; if CC price for a machine
  changed, auto-disable machine on-chain until operator confirms new price (never sell at
  a stale price below cost).

## 5. HTTP API (frontend contract)

```
GET  /machines                      → enabled machines, prices, availability, caps left today
GET  /order/:id                     → status + txs (poll target for reveal screen)
GET  /collection/:address           → mirrors owned + card meta + window countdowns + options
GET  /quote/sell/:tokenId           → {userRateBps, usdg, ccRateBps, expiresAt}   (TTL 60s)
POST /sell/:tokenId                 → body: EIP-712 signature of quote → triggers Flow B
GET  /quote/unwrapfee/:tokenId      → fee (0 after window / per config during)
GET  /proof/:orderId                → order-binding proof chain
GET  /reserves                      → proof-of-reserves dataset (doc 05 §6)
GET  /health                        → public subset (machine up/paused)
```
Rate-limit by IP; geo-block per config (CDN header or IP lookup) on /machines and purchase
paths; CORS locked to the site's origin.

## 6. Treasury ledger + profit sweep

- Every value movement writes a treasury_event (kind, amount, token, chain, tx).
- Derived views: gross revenue (spread + unwrap fees), costs (bridge fees, gas, refund gas,
  FORCE_REFUND principal), net. Reconciliation job daily: on-chain balances vs ledger
  expectation; alert on drift. Reconciliation must account for SALVAGE cards: they are
  custodied NFTs with no matching mirror, so a naive mirrors==custody check will flag
  drift — compare against (mirrors outstanding + salvage count) instead.
- FORCE_REFUND frequency is a health signal, not just an accounting line. Two rules,
  whichever fires first; both auto-pause new packs (guardian key) and page:
  - **Count rule (always active):** 2 force-refunds within a rolling 7 days.
  - **Rate rule (active only once ≥500 cumulative orders):** >1% across the trailing 200
    orders.
  At launch volumes the count rule is the one that fires — 10 packs/day makes any
  percentage threshold a disguised count, so it is written as a count. The rate rule takes
  over when the denominator is large enough for a percentage to carry information.
  A single force-refund does NOT auto-pause, but requires the runbook 6 post-mortem before
  the next launch day; a second one inside a week means the pipeline is unreliable in a way
  one incident could not establish, and packs stop until it's understood.
  Surface both counters in the daily digest even when neither is close to firing.
- Profit sweep: manual-trigger job (later cron) moving net USDG above a working threshold
  from revenueRecipient to the cold treasury address; logged as PROFIT_SWEEP.

## 7. Float-upgrade abstraction (build now, enable later)

`bridge/` and pipelines consume a `LiquiditySource` interface:
- `JitSource` (launch): bridge per order / per buyback.
- `FloatSource` (later): draw from local float, enqueue batched rebalance when thresholds
  hit. Implement the interface + config flag now; implement FloatSource after milestone M2
  (doc 06). No schema changes should be needed — design tables accordingly.

## 8. Recovery & idempotency rules

- Process start: scan non-terminal orders/buybacks/unwraps; resume each from stored txs.
- All external sends carry a client-side idempotency guard (stored intent row before
  send; on restart, check chain for the stored tx before re-sending).
- Clock discipline: windows computed from reveal block/tx time, not local clock.

## 9. Testing

- Unit: state machines with mocked chain/bridge/cc clients (happy + every failure leg).
- Simulation: `cc/mock.ts` + `bridge/mock.ts` for full end-to-end runs incl. induced
  failures (bridge stall, cc sold-out, quote drift, crash mid-step → restart recovery).
- Mainnet dry-run checklist (operator's own money, $50–100): full Flow A ×3, Flow B ×2,
  Flow C ×1, forced-timeout refund ×1 (point CC client at an invalid machine).
```
