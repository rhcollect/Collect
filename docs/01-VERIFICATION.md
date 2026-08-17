# DOC 01 — PHASE 0 VERIFICATION (blocks everything)

Several load-bearing facts about external systems are currently UNVERIFIED. Each test below
produces a written result committed to `/docs/verification-results.md` in the repo. Some
tests change design decisions (marked DECISION GATE). Budget: ~$100–150 of test money
(recoverable minus fees), one to two days.

## T1 — Collector Crypt gacha purchase interface (CRITICAL)

**Question:** Is CC's gacha pack purchase a permissionless on-chain program call that our
operator wallet can execute programmatically, or is it gated behind their web app/API?

**Method:**
1. Manually buy 1 pack of the cheapest machine on collectorcrypt.com with a fresh burner
   wallet funded with USDC.
2. Capture the transaction on Solscan. Identify: program ID(s) invoked, instruction data
   layout, accounts list, whether any signature other than the buyer's is required, whether
   any off-chain session token appears necessary.
3. Attempt to replay an equivalent purchase from a script (@solana/web3.js) with a second
   burner wallet, WITHOUT touching their web UI.

**Outcomes:**
- Pure on-chain program call reproducible from script → proceed as designed.
- Requires their API/session → DECISION GATE: assess their API terms; automation may need
  an authenticated client (fragile, higher ToS risk). Document exactly what's needed.
- Also record: how the reveal works (same tx? separate reveal tx? VRF delay?), where the
  revealed NFT lands, and how machine sold-out states present on-chain.

## T2 — Reading the revealed card's metadata

**Question:** Where do we read cert number, grade, card name, image, and **insured value**?

**Method:** For the NFT pulled in T1, inspect on-chain metadata (Metaplex), any off-chain
JSON URI, and CC's site. Identify a programmatic source for insured value (this number
drives all buyback math). Check whether insured value updates over time.

**Output:** documented metadata schema + fetch code snippet. If insured value is only
available via CC's web endpoints, document the endpoint and its stability; build our
metadata cache accordingly (doc 04 §4).

## T3 — Buyback mechanics + transferability (DECISION GATE — pricing model integrity)

**Question A:** Is CC's standing buyback quote executable programmatically? Capture the
sell-back transaction from a manual sell (program ID, instructions), then replay from script
with a second card.

**Question B (the bypass test):** Does the buyback right travel with the NFT, or is it bound
to the pulling wallet/pull event?
1. Pull a card with wallet A. Transfer the NFT to wallet B.
2. Attempt the buyback from wallet B within the 72h window.

**Outcomes:**
- Wallet B CANNOT execute buyback → bypass closed → set unwrap fee during window to $0
  (free unwraps always). Better product.
- Wallet B CAN execute → bypass open → keep the 5%-of-insured-value unwrap fee during the
  72h window (brief §2). Also note: our custody then carries the quote, confirming
  pass-through works from our custody wallet regardless of which wallet pulled.
- Also record: exact quote percentage(s) observed, how the quote is priced on-chain,
  whether quotes can change mid-window, precise window expiry semantics.

## T4 — Across loop, both directions, with real money

**Question:** Real latency, fees, and size limits on USDG(RH Chain) ↔ USDC(Solana).

**Method:** Using the Across app first, then the Swap API from script:
1. Bridge $50 USDG → Solana USDC. Record: quote, fee, time-to-fill (repeat ×3 at different
   hours).
2. Bridge $50 USDC → RH Chain USDG. Same recordings.
3. Query the API for max fill size on this route; attempt a $250 transfer if budget allows.
4. Simulate failure handling: what does an unfilled/slow intent look like via API status?

**Output:** measured p50/p95 fill times, fee in bps, max reliable size, API integration
notes. These numbers set TIMEOUT values and the pack-size ceiling in config.

## T5 — Robinhood Chain basics

1. Confirm USDG contract address on RH Chain from official docs (docs.robinhood.com/chain);
   record decimals, any transfer quirks (fee-on-transfer? pausable? — read the token
   contract).
2. Deploy a trivial contract to RH Chain testnet via faucet funds; confirm Foundry + Alchemy
   RPC pipeline works; record gas prices.
3. Confirm event-subscription latency (websocket) on Alchemy free tier.

## T6 — CC machine menu + terms snapshot

1. Snapshot the current live machine tiers, prices, and published odds (if any).
2. Save a dated copy of Collector Crypt's Terms of Service. Flag any clauses on automated
   access, resale/proxy activity, or account restrictions for the operator's legal review.
   (This does not block build; it informs the risk register, doc 06 §7.)

## T7 — Insured-value vs quote consistency

For 3–5 cards across a few price points, compare: CC insured value, CC live buyback quote,
and open-market comparables (their marketplace listing prices). Confirms our user-facing
"X% of insured value" language matches what pass-through actually returns.

## Exit criteria for Phase 0

- [ ] T1 reproducible-from-script confirmed (or gated alternative documented)
- [ ] T2 metadata schema documented incl. insured value source
- [ ] T3 both questions answered; unwrap-fee decision recorded in config defaults
- [ ] T4 latency/fee table recorded; TIMEOUT + max pack price set in config
- [ ] T5 USDG address + testnet pipeline confirmed
- [ ] T6 menu snapshot + ToS flags filed
- [ ] T7 quote consistency confirmed
- [ ] verification-results.md committed; 00-PROJECT-BRIEF assumptions updated if contradicted
