# COLLECT

Cross-chain gacha over [Collector Crypt](https://collectorcrypt.com)'s vault of graded
trading cards: Pokemon, One Piece, basketball, football, baseball, soccer, anime and sealed
product. A buyer pays USDG on Robinhood Chain; a worker opens a real pack on Solana and
mints an ERC-721 mirror of the card that came out. The physical card stays in Collector
Crypt's vault, and the mirror is the claim on it.

Live at [rhcollect.xyz](https://rhcollect.xyz).

## What the mirror actually means

Every mirror is backed 1:1 by a specific graded card held in custody. A holder can:

- **sell it back** — the card is sold to Collector Crypt, the proceeds are bridged to
  Robinhood Chain, the seller is paid in USDG, and only then is the mirror burned
- **withdraw it** — the mirror is burned and the real Solana NFT is transferred to their wallet
- **trade it** — an on-chain marketplace with listings and offers, custody never leaving the seller

## Names are configuration, and three of them are frozen

This codebase ships more than one product, so the display name is a variable
(`frontend/src/brand.ts`, `backend/src/api/server.ts`) rather than a literal. It has moved four
times — PWA, GACHA, GRAILS, COLLECT — and renaming is a matter of the brand strings only.

Three identifiers deliberately did **not** follow the rename, and changing them breaks things
that cannot be repaired afterwards:

| Identifier | Value | Why it is stuck |
|---|---|---|
| `VITE_SIGNING_NS` | `PWA` | Prefix of every wallet-signed message. The backend re-derives it byte for byte; a mismatch fails signature verification silently, so setting a withdraw address and depositing a card both break with nothing useful in the UI. |
| `VITE_COLLECTION_NAME` | `CARDS` | An ERC-721 constructor argument. The deployed contract reports `CARDS` and has no setter. |
| `PUBLIC_API_URL` | `huntgrails.xyz` | Baked into the `tokenURI` of every card minted before the move. |

For the same reason `huntgrails.xyz` and `rhgrails.xyz` stay alive permanently: they appear in
immutable on-chain metadata, so they serve `/api/*` and `/logos/*` regardless of what the site
is called. Only the human-facing half of the domain ever moves.

## Layout

| | |
|---|---|
| `contracts/` | Solidity: `PackSale`, `MirrorNFT`, `Fulfiller`, `Marketplace` (Foundry) |
| `backend/` | the fulfilment worker and API: order ingestion, pack opening, bridging, buybacks, withdrawals |
| `frontend/` | the site (React + Vite + wagmi) |
| `tools/` | operational watchers and the logo/icon builder |
| `docs/` | architecture, operations, and the verification notes behind the design decisions |

Start with `docs/00-PROJECT-BRIEF.md` for the shape of the system and `docs/02-ARCHITECTURE.md`
for how the two chains meet. `docs/01-VERIFICATION.md` records what was actually proven against
mainnet rather than assumed.

## Running it

```bash
cd backend   && cp .env.example .env && npm install && npm test
cd contracts && forge test
cd frontend  && npm install && npm run dev
```

The backend defaults to `USE_MOCKS=true`, so it runs end-to-end with no keys, no chain and no
Collector Crypt account.

## Branding assets

The mark is a two-tone **C**: a red upper arc over an opaque white lower arc. The palette is
sampled from it rather than chosen alongside it — the accent comes out of the logo.

```bash
python3 tools/mklogo.py assets/logo-source-collect-c.png --icon-bg '#100e0c'
```

`--icon-bg` matters. On a dark ground the mark is correct at every size, but on a light one the
white arc disappears and it reads as a broken red hook — which is exactly what a favicon sits on
in a light-mode browser tab. So the favicon, `.ico` and apple-touch icons are grounded, while
`logo.png` and `mark.png` stay transparent because they only ever sit on the site's own dark
chrome.

A saturated red sits mid-luminance, so no single value is readable both as text on the dark page
and under white ink on a filled button. The theme therefore carries three:

| Token | Value | Role |
|---|---|---|
| `--brand` | `#d62420` | fills and borders; white ink at 5.08:1 |
| `--brand-hot` | `#f81e1d` | the mark's literal red, used for accent text at 4.77:1 |
| `--brand-deep` | `#a81713` | pressed state, and the hover for fills |
| `--on-brand` | `#ffffff` | ink on brand fills |

Hover direction is split on purpose: a **fill darkens**, because brightening a mid red drops its
white label's contrast, while accent **text brightens**, because it sits on the dark page. The
direction depends on what the colour stands on.

## Secrets

Operator keys, wallet maps and the sell-back value ceiling live in the environment and never in
this repo. `.gitignore` carries the reasoning for each exclusion inline; the two rules that are
easy to get wrong:

- Anything named `VITE_*` is **inlined into the shipped bundle** by Vite. A key placed in a
  frontend env file is published twice over — once here and once to every visitor.
- `SELL_BACK_MAX_VALUE_USD` is required from the environment and has no default. The name
  appears in the docs; the value does not appear anywhere in this repository.

The 64-hex string in `backend/src/api/settings-read.test.ts` is the Hardhat default account #1,
published in Hardhat's own documentation and in thousands of repositories. It holds nothing on
any chain, and it is annotated in place so that it is not mistaken for a leaked operator key.
