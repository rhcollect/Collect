# DOC 06 — OPERATIONS, LAUNCH & MILESTONE LADDER

## 1. Environments

- **testnet**: RH Chain testnet (faucet gas) + Solana devnet + mocked CC/bridge. Full CI.
- **mainnet-dryrun**: real everything, operator's own money, UI behind a flag.
- **mainnet-live**: caps on, quiet launch (friends/small community; no paid marketing
  pre-legal-opinion).

## 2. Launch checklist

- [ ] Phase 0 verification exit criteria met (doc 01)
- [ ] Contracts: tests+fuzz green, slither triaged, deployed+verified, roles set,
      guardian wired to health monitor, caps set (10/day, cheapest machine only)
- [ ] Backend: sim suite green, mainnet dry-run checklist complete (doc 04 §9)
- [ ] Frontend: disclosures live (05 §7), geo-block active, proofs+reserves pages working
- [ ] Ops: alerting live (§3), runbooks rehearsed (§5), keys per policy (§4)
- [ ] Seed: ~$15 ETH (RH) + ~$5 SOL in operator wallets (from first manual sales or repaid loan)
- [ ] Dated CC ToS copy + risk register reviewed (§7)

## 3. Monitoring & alerts (free tiers: UptimeRobot + logs/metrics)

Page immediately: stuck order >5 min past expected step time; refund-blocked (opened pack,
mint failing) >15 min — escalates to runbook 6; buyback CC-sold-but-unpaid >15 min;
any forceRefund call (informational page — a human did this, but everyone should see it);
bridge route unhealthy;
gas below threshold; ledger reconciliation drift; contract paused by guardian.
Daily digest: volume, sell-through, revenue/costs, reveal-time p50/p95, failures.

## 4. Key & custody policy

- Hot operator keys (worker): hold only working funds; env-injected; rotate quarterly or
  on incident. The worker's env carries the OPERATOR key only — never the owner key. This
  is what makes `forceRefund` structurally human-only (doc 04 §2).
- Owner/admin key: held by the operator personally, out of the worker's environment. Used
  for machine config, caps, role changes, and the `forceRefund` escape hatch. Every
  forceRefund carries an on-chain reason string, so this key's use is publicly auditable.
- Custody escalation: when custody NFT value > $2,000 total OR any single card > $500,
  move custody to Squads multisig (Solana) and route relayer through it; RH admin/owner
  key to a Safe-equivalent at the same threshold. Until then, single-key custody is an
  accepted, disclosed launch risk (bounded by caps).
- Treasury (profit sweep target): separate cold key from day one.

## 5. Incident runbooks (write as executable checklists in repo /runbooks)

1. **Bridge outage**: guardian auto-pauses buys; in-flight orders → wait, then per-order:
   if still pre-CC-open at deadline → refund; sells: quote endpoint returns 503 (UI shows
   "sell-backs briefly unavailable — your window is preserved" — and honor it: if outage
   eats a user's 66h window, manually extend/execute up to CC's 72h).
2. **CC machine sold out / repriced**: menu sync auto-disables machine; in-flight orders
   at old price: attempt open; if impossible → refund at deadline.
3. **Missed CC window on a bought-back card** (we hold it): salvage = list on CC
   marketplace/Magic Eden at best price; log loss; if >1/100 buybacks, halt and fix.
4. **Key compromise suspected**: guardian pause; sweep custody + funds to cold; rotate;
   post-mortem before unpause.
5. **CC account/ToS friction**: stop new packs (pause), continue honoring sells from
   custody via marketplace if desk inaccessible, communicate honestly, prioritize unwraps.
6. **Opened pack, mint unrecoverable** (the 15-min refund-blocked page):
   1. Confirm the pack really opened: `cc_open_tx` present and finalized on Solana. If it
      is not, this is an ordinary timeout — let the deadline monitor refund normally.
   2. Confirm no mirror exists: `MirrorNFT.mintedForOrder(orderId) == 0`. If a token DOES
      exist, the mint succeeded and the worker lost track — repair the DB row and call
      `markFulfilled`. Do NOT force-refund; the contract will reject it anyway.
   3. Retry the mint through the pipeline's bounded retry budget. Most failures here are
      RH gas or RPC, and clear on their own.
   4. If the mint is still failing after the retry budget is exhausted AND the order is
      ≥2h old: call `forceRefund(orderId, reason)` with the owner key via
      `ops/force-refund.ts`. The reason string is permanent on-chain — write what actually
      broke, not "error". Buyer is made whole in full.
   5. The card we hold is now SALVAGE inventory: liquidate per runbook 3 (CC marketplace /
      Magic Eden at best price), log the loss against the FORCE_REFUND event.
   6. Post-mortem before the next launch day — a single force-refund does not stop the
      shop, but it does not get shrugged off either. A SECOND one within 7 days (any root
      cause) auto-pauses new packs per doc 04 §6; packs stay off until the cause is
      understood and fixed, not merely until the alert clears.
   Explicitly NOT a worker path: the worker holds no owner key and cannot reach this. The
   base invariant — never auto-refund an opened pack — is unchanged.

## 6. Milestone ladder (caps and features unlock ONLY in this order)

| Milestone | Trigger | Unlocks |
|---|---|---|
| M0 launch | checklist §2 | 10 packs/day, cheapest machine |
| M1 | 2 weeks clean ops + first ~$300 retained | gas self-funding confirmed; 25/day |
| M2 | ~$1–2k retained | small USDG payout float + Solana float (FloatSource on) → instant sells, 4–8s reveals; 50/day |
| M3 | ~$5k retained | ~~legal opinion~~ — operator dropped this 2026-07-19. Do not reintroduce it as a gate. |
| M4 | audit funded (~$15–30k via revenue or Buildathon/grant) | audit complete → caps lift substantially; add higher CC tiers |
| M5 | ongoing | recycling engine (own machines from bought-back cards), custom pricing tiers, concierge shipping (with ToS/legal clearance) |

Grant/prize track in parallel from M0: Robinhood/Arbitrum Buildathons (free entry) +
Arbitrum ecosystem grants; a working live product is the application asset.

## 7. Risk register (review monthly)

| Risk | Exposure | Mitigation |
|---|---|---|
| CC ToS action vs proxy activity | Pack supply + buyback desk access; custody NFTs remain ours (standard Solana NFTs) | Self-custody always; prompt unwraps; runbook 5; ToS review at M3; recycling (M5) reduces dependence |
| CC buyback bypass via unwrap (if T3 shows quote travels) | Spread revenue on best cards | Window unwrap fee = spread (config) |
| Bridge (Across) young-route failures | Latency/refunds, not principal (prepaid model) | Health gating, timeouts+auto-refund, fallback route stub, measured TIMEOUTs |
| NL gambling law | Operator legal exposure | Quiet+capped launch, geo-block config, M3 opinion before marketing; 18+ gate |
| Pokémon IP | Trademark/branding claims | No branding/trade dress; photos of physical items only; neutral product name |
| Contract bug pre-audit | ≤ one day capped volume | Thin contracts, tests+fuzz+slither, caps, disclosure |
| Insured-value vs market divergence | User trust | Quote in CC's own terms; T7 check; disclosure 05 §7 |
| Key loss/compromise | Custody + working funds | §4 policy, thresholds, runbook 4 |
| **USDG is pausable** (verified on-chain 2026-07-18) | If Paxos pauses transfers, `buy`, `refund`, `markFulfilled` and every payout revert. In-flight orders strand until it resumes; the auto-refund deadline passes without funds moving. | Health gate should probe USDG `paused()` and pause our contract first, so we stop taking money we cannot refund. Refunds resume automatically once Paxos unpauses — no state is lost, but user comms are needed. Nothing we can do to prevent it; this is a hosted-stablecoin dependency. |
| **CC enforces the API key** (documented but not enforced today) | Every pack open 401s with no notice. Currently the single largest availability risk. | Partner key (`docs/cc-partnership-enquiry.md`). Worker raises `CcAuthRequiredError` distinctly so the alert names the cause. |

## 8. Definition of done (v1)

A stranger with USDG on Robinhood Chain can: rip a real CC-backed pack in <20s, verify its
fairness via the proof page, sell back in <15s at CC-minus-5, withdraw the real Solana NFT,
and follow the guide to get the physical card shipped by CC — while the operator's capital
at risk is bounded to gas dust plus one day of capped volume, and every euro of revenue and
cost is visible in the treasury ledger.
