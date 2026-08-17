# PROJECT BRIEF — Cross-Chain TCG Gacha (Robinhood Chain → Collector Crypt)

> **Read this file first.** It contains every locked business decision. The numbered docs
> (01–06) are component specs. Do not contradict this file; if a spec conflicts, this file wins.
> Doc 01 (VERIFICATION) must be completed before any mainnet code is considered final —
> several technical facts are marked UNVERIFIED and must be empirically confirmed.

## 1. What we are building

A gacha (randomized pack-opening) web app on **Robinhood Chain** (EVM L2, Arbitrum stack,
chain ID 4663, ~100ms blocks, native gas ETH) that acts as a **just-in-time proxy layer**
on top of **Collector Crypt** ("CC"), a Solana platform that sells gacha packs containing
NFTs 1:1 backed by physical graded trading cards (PSA/CGC) held in insured vaults: Pokemon,
One Piece, sports, anime and sealed product, following Collector Crypt's public range.

The user experience: a user on our website pays in **USDG** (Robinhood Chain's native
stablecoin, issued by Paxos) and rips a pack. Behind the scenes, our backend bridges value
to Solana, opens a real CC pack with USDC, and mints the user a **mirror ERC-721** on
Robinhood Chain representing the revealed card. The underlying Solana NFT is held in our
custody wallet, 1:1 mapped to the mirror.

~~We do NOT partner with Collector Crypt. We interact with their public on-chain programs
and marketplace permissionlessly.~~

**⚠ REVISED — measured 2026-07-18. See `docs/verification/verification-results.md` T1.**

Half right, and the wrong half matters.

- **"Public on-chain programs" is false.** There is no CC program to call. `/api/generatePack`
  returns a transaction **pre-signed by CC's gacha authority**
  (`GachaNgyXTU3zFogQ8Z5jR2BLXs8215X2AtEH18VxJq3`); the payment leg is a plain SPL
  `TransferChecked`. That signature is structurally required, so a pack transaction cannot be
  built locally. **CC's API is an unavoidable runtime dependency of every pack open.**
- **"Permissionlessly" is true today, but only because a documented gate is not enforced.**
  The docs say `x-api-key` restricts the machine to authorized partners; the endpoint
  currently returns 200 with no key and with an invalid one. Without a key our traffic is
  unattributed under the default `cc-` memo prefix.

So we can build and test now, but launch rests on a dependency that CC can close with one
middleware change, no notice, mid-order. Getting a partner key is therefore a **stability**
requirement rather than a permission one — see `docs/cc-partnership-enquiry.md`. Doc 06 §7's
"CC ToS action vs proxy activity" risk stays, and is now the top risk in the project.

## 2. Locked business decisions

| Decision | Value |
|---|---|
| Pack pricing | **Parity with CC.** Our pack price = CC's live machine price. No markup. |
| Revenue model | **Buyback spread only.** User sell-back rate = CC's live buyback quote − 5 percentage points of insured value. (If CC quotes 90% of insured value, user gets 85%. If CC quotes 85%, user gets 80%.) |
| Buyback quote source | ALWAYS computed live from CC's actual standing quote at sell time. NEVER hardcoded. We must be structurally incapable of paying more than the pass-through returns. |
| User sell-back window | **66 hours** from reveal (CC's window is 72h; the 6h margin is our execution buffer). |
| Unwrap to user's Solana wallet | Free (or flat ~$1 gas fee) AFTER the 72h CC buyback window expires. DURING the window: 5%-of-insured-value fee, pending the bypass test in doc 01 (if CC's buyback quote does NOT travel with the NFT, drop this fee and make all unwraps free). |
| Physical shipping | Self-serve only: user unwraps to own Solana wallet, then redeems directly with CC (their account, their KYC, CC's 2% vault fee + shipping). We provide a step-by-step guide. NO concierge redemption at launch. |
| Startup capital | **~$0.** No inventory, no float. Zero-float JIT architecture (section 4). Only seed: ~$15 ETH gas on RH Chain + ~$5 SOL, recoverable from first sales. |
| Launch scope | Cheapest CC machine tier only (currently ~$50 "Elite"; verify live menu). Hard caps: configurable max packs/day (start 10/day) and max pack price. Caps lift only per the milestone ladder (doc 06). |
| Fairness | We do not control randomness (CC does). Our integrity guarantee is **order binding**: each user order is cryptographically bound to exactly one CC pack-open Solana transaction, committed before we can see the result. See doc 04 §3. |

## 3. Economics summary (for sanity checks in code)

- Revenue per sold-back card ≈ 5% of insured value (~$2.60 on a $50-tier pack with ~$52 insured value).
- Expected revenue per pack at ~55% sell-through ≈ $1.40–1.60.
- ~~Variable cost per full pack cycle ≈ $0.10–0.35. Break-even sell-through ≈ 6–8%.~~
  **SUPERSEDED by measurement (2026-07-18).** deBridge fees are near-FIXED per transfer, not
  proportional: $0.77 out + $0.91 back = **$1.68 per full cycle at the $50 tier**.
  Real numbers: **break-even sell-through ≈ 46%**; net at 55% sell-through ≈ **+$0.16/pack**.
  Per pack: −$0.77 if kept, +$0.92 if sold back. Max bleed at M0 caps ≈ $7.70/day.
- Operator decision (2026-07-18): launch anyway, at the cheapest tier, no float, break-even
  accepted — M0 exists to measure real sell-through. Revisit at M1 with ledger data; if
  sell-through < 46%, the fix is a float funded by retained revenue, not seed capital.
- Note the inversion: fixed bridge fees make the CHEAPEST tier the worst economically. The
  $250 tier breaks even at ~7.8%. Any future cap/tier change should account for this.
- All revenue accrues in USDG on Robinhood Chain. Profit sweep to a separate treasury
  wallet is an explicit, logged operation (doc 04 §6).

## 4. Architecture at a glance (bootstrap = zero-float JIT)

**Pack open (target 8–20s, tail ≤45s):**
1. User pays N USDG to `PackSale` contract on RH Chain → `OrderCreated` event.
2. Backend worker picks up event, bridges that payment via **Across** (USDG on RH Chain →
   USDC on Solana; documented median fill <5s).
3. Worker opens the corresponding CC pack on Solana from the operator wallet, embedding the
   order ID in the transaction memo BEFORE the reveal is knowable (order binding).
4. Worker reads revealed NFT metadata (cert #, grade, card name, insured value), mints
   mirror ERC-721 to the user on RH Chain, stores the Solana tx signature in mirror metadata.
5. Underlying Solana NFT sits in the operator/custody wallet, mapped 1:1 to the mirror.
6. If fulfillment is not confirmed within TIMEOUT (default 10 min), contract auto-refunds.

**Instant sell (target 8–15s):** user clicks sell → backend hits CC's standing buyback
quote on Solana → USDC received → bridged back via Across (USDC→USDG) → user paid
CC-quote-minus-5% in USDG → mirror burned. Settle-then-pay: we never pay before we receive.

**Unwrap:** user burns mirror → relayer transfers underlying Solana NFT to user's address
→ tx signature receipt stored.

**Later upgrade (milestone-gated, NOT launch):** pooled floats on both chains + batched
Across rebalancing, converting pack opens to ~4–8s and sells to ~1–2s. Design for this
now (worker abstractions in doc 04 §7) but do not build floats at launch.

## 5. Key external dependencies

| Dependency | What we use | Status |
|---|---|---|
| Robinhood Chain | EVM L2, USDG payments, contract deployment. Docs: docs.robinhood.com/chain. RPC via Alchemy free tier. | Live mainnet (July 2026) |
| USDG | ERC-20 on RH Chain (natively issued by Paxos). Contract address: look up in official RH Chain docs — do not guess. | Live |
| ~~Across Protocol~~ **deBridge (DLN)** | USDG(RH Chain) ↔ USDC(Solana) both directions. **Across has NO live Solana route — verified 2026-07-18, see `docs/verification/verification-results.md` T4/T4b.** deBridge is the only bridge serving both legs. | Measured live: ~1s out, ~9s back |
| Collector Crypt | Gacha purchase program, buyback program, NFT metadata (insured value, cert). **Interfaces UNVERIFIED — reverse-engineer per doc 01.** | Live |
| Solana | Operator wallet ops. RPC via Helius/free tier. | Live |
| Fallback bridges | USDG0 (LayerZero omnichain USDG) + Jupiter swap USDG→USDC on Solana; manual CEX (Kraken) as last resort. | Design hooks only at launch |

## 6. Hard rules (encode as invariants/tests)

1. Never spend on Solana what wasn't prepaid on RH Chain. Every CC pack open maps to a
   funded, unexpired order.
2. Never quote or pay a buyback above (CC live quote − 5pp). Fetch fresh at quote time AND
   re-validate at execution; if CC's quote moved down, our payout moves down (user re-confirms).
3. Never accept an order the system can't currently fulfill (bridge health check + daily cap
   check + CC machine availability check gate the purchase; otherwise contract is paused →
   UI shows "restocking").
4. Every mirror NFT maps 1:1 to a custodied Solana NFT; the mapping (mirror tokenId ↔ Solana
   mint ↔ cert # ↔ CC pack-open tx sig) is public (proof-of-reserves page, doc 05 §6).
5. Order binding commitment is posted on Solana BEFORE the reveal result is readable.
6. All timeouts refund automatically; no user funds can be stranded in a pending state.
7. Operator keys: hot key holds only working funds; anything above a threshold moves to a
   separate cold/multisig (Squads on Solana, Safe-equivalent on RH Chain) — doc 06 §4.

## 7. Compliance posture (context for build decisions; NOT legal advice)

- Operator is Netherlands-based. Paid randomized rewards with cash-out sit close to
  gambling regulation (Kansspelautoriteit) — a real legal opinion is a pre-marketing
  milestone (doc 06). Build geo-blocking infrastructure from day one (configurable country
  blocklist at the frontend + an on-purchase attestation), keep launch quiet/small.
- ~~No Pokémon branding, logos, or artwork anywhere in our UI/marketing beyond faithful
  images of the specific physical cards (sourced from CC's card metadata/PSA cert images).
  Product name must not include "Pokémon". Do not use Pokémon fonts/trade dress.~~

  **SUPERSEDED — 22 Jul 2026, operator decision.** This guidance is set aside and is no
  longer a constraint on the build. The second product shipped as **PWA (Pokemon World
  Assets)** with a Poké Ball–derived mark, deliberately and with the above understood.
  Recorded here rather than deleted so the decision is legible; do not re-raise it.

  **28 Jul 2026** — the product is now **CARDS** and sells Collector Crypt's whole public
  range rather than Pokemon alone. The mark is a drawn graded slab carrying no franchise,
  and no franchise name appears in the product name. That is a consequence of the
  repositioning, not a return to the constraint above.
  Everything else in this section (geo-blocking, CC/KYC disclosure, published odds) still
  stands.
- Physical redemption is fulfilled by Collector Crypt and requires the user's own CC
  account + KYC. This dependency must be disclosed plainly in the UI (doc 05 §7).
- Publish odds/terms transparently: our pack odds = CC's machine odds (link/mirror them);
  our fee model stated openly ("packs at CC price; sell-backs at CC's rate minus 5%").

## 8. Build order (maps to docs)

- **Phase 0 — Verification (doc 01).** Empirical tests. Blocks everything.
- **Phase 1 — Contracts on testnet (doc 03).** PackSale + MirrorNFT, Foundry, full test suite.
- **Phase 2 — Backend worker (doc 04).** Fulfillment queue, Across integration, CC client,
  buyback engine, relayer, treasury logging. Run against testnet contracts + Solana devnet
  mocks, then mainnet dry-runs with operator's own money.
- **Phase 3 — Frontend (doc 05).** Integrates into the operator's existing hosted website.
- **Phase 4 — Launch ops (doc 06).** Caps, monitoring, runbooks, milestone ladder.

## 9. Tech stack (locked)

- Contracts: Solidity ^0.8.24, Foundry, OpenZeppelin. Deploy scripts in Foundry.
- Backend: TypeScript (Node 20+), viem (RH Chain), @solana/web3.js + @solana/spl-token
  (Solana), Across Swap API via HTTP, SQLite (upgrade path Postgres) for order state,
  single long-running worker process + small HTTP API for the frontend.
- Frontend: integrates with existing hosted site; framework per doc 05 (default: React +
  viem/wagmi + RainbowKit-style wallet connect; static-exportable if host is static).
- Secrets: .env, never committed. Operator keys via env at launch; document HSM/multisig
  upgrade path.
