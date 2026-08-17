# DOC 05 — FRONTEND (integrates into the operator's existing hosted website)

Stack default: React + wagmi/viem + a standard wallet-connect kit, styled to match the
existing site. If the host is static-only, build as a static export calling the backend API;
the worker/API runs wherever long-lived processes are available (same server or a small
free-tier host). Read /mnt/skills/public/frontend-design/SKILL.md before building UI if
working inside claude.ai; otherwise apply its spirit: distinctive, not template-default.

## 1. Pages

1. **Machine floor** (`/gacha`) — enabled machines w/ price (USDG), packs-left-today,
   "restocking" state when paused. One CTA per machine: Rip.
2. **Rip flow** (modal/route) — connect wallet → USDG approve+buy (two txs; show clearly)
   → suspense animation while polling /order/:id (design for 8–20s, degrade gracefully to
   45s with staged copy: "bridging… opening… revealing…") → reveal card (image, name,
   grade, cert, insured value) → immediate options: Sell now (live quote), Keep, Rip again.
3. **Collection** (`/collection`) — owned mirrors; per card: image/meta, window countdown
   (66h sell / 72h unwrap-fee boundary if applicable), buttons: Sell now, Withdraw to
   Solana, Ship it home; state badges (sold/unwrapped history).
4. **Proofs** (`/proof/:orderId` + link from every card) — the order-binding chain with
   explorer links; plain-language explainer "how to verify your rip was fair".
5. **Reserves** (`/reserves`) — §6.
6. **How it works / Terms** — §7 disclosures, odds link, fee model statement.

## 2. Sell flow UX

Quote screen shows: CC's current rate, our −5pp, resulting USDG, 60s quote timer. User
signs EIP-712 message (gasless). Progress: "selling → settling → paid" (~8–15s). If quote
drifted >25bps, show re-confirm with new number — never silently pay less than confirmed.

## 3. Unwrap flow UX

Solana address input with validation + "don't have a wallet?" inline 60-second Phantom
guide. Fee display per config (free after window; if fee active during window, show why in
one sentence). Completion screen shows the Solana transfer tx link.

## 4. Ship-home flow UX

Two-step explainer: (1) withdraw to your Solana wallet (runs unwrap), (2) redeem on
Collector Crypt — step-by-step guide with screenshots: create CC account, KYC, burn/redeem,
their 2% vault fee + shipping/insurance, note on EU import duties and US-vault transit
times. Honest cost preview before starting.

## 5. Global states

- Paused/restocking banner (from /health).
- Geo-block interstitial (config country list): clear message, no dark patterns.
- Wallet-network guard: prompt add/switch to Robinhood Chain (chainId 4663) with one click.

## 6. Proof-of-reserves page

Table from /reserves: every live mirror tokenId ↔ Solana mint ↔ cert # ↔ custody wallet
link, plus custody wallet address(es) with explorer links, and counts (mirrors outstanding
== NFTs in custody). Auto-generated, refreshed at least hourly. One paragraph explaining
the custody model honestly (we hold the Solana NFTs; here's how you check).

## 7. Required disclosures (non-negotiable copy, plain language)

- Packs are fulfilled by opening real Collector Crypt packs; odds are CC's machine odds
  (link). We add no markup to pack price; we earn a 5% spread on sell-backs (and unwrap
  fee if configured). State it exactly.
- Sell-back = CC's live buyback rate minus 5 percentage points of insured value; insured
  value is CC's reference value and can differ from open-market price. 66-hour window.
- Physical redemption is performed by Collector Crypt, requires your own CC account + KYC,
  and their fees/shipping apply. We are not affiliated with Collector Crypt or with the
  trademark owners of any depicted cards.
- Unaudited contracts, volume caps in force, source code link. 18+ only. This is a
  randomized-outcome product; play responsibly (+ responsible-play links).
- No Pokémon branding/trade dress anywhere; card images only as photos of the actual
  physical items.

## 8. Analytics (self-hosted/privacy-light)

Track per-machine: rips, sell-through %, hold %, unwrap %, median reveal time, quote-drift
re-confirms, failures. These drive the milestone ladder and pricing review (doc 06).
