# PWA — frontend

React + Vite. Builds to a plain static bundle you can drop on any host.

```bash
npm install
npm run dev      # local, with the preview mock
npm run build    # -> dist/  (~375 KB, ~114 KB gzipped)
```

## Two build modes

The same codebase builds either a self-contained preview or the real product, decided by one
environment variable at build time.

| `VITE_API_URL` | Result |
|---|---|
| **unset** | **Preview build.** The whole flow runs in the browser — simulated packs, no server, no wallet. Publish this anywhere and it just works. |
| set | Talks to the worker API over HTTP. This is the real product. |

```bash
npm run build                                   # preview build
VITE_API_URL=https://api.yourdomain.com npm run build   # live build
```

The preview isn't a fake screenshot — it drives the same components, the same stage
sequence and the same asynchronous reveal as the live build. Card values and odds come from
Collector Crypt's real published figures (`instantBuyback` 85/90/93 by tier, and their
`tierRanges`), so the distribution you see is roughly the real one: mostly commons.

## Deploying to your domain

`dist/` is static — no Node, no server-side rendering.

- **Static hosts** (Netlify, Vercel, Cloudflare Pages, S3+CloudFront, GitHub Pages): point
  the build command at `npm run build` and the publish directory at `dist`.
- **Your own nginx/Caddy**: copy `dist/` into the web root. Single-page app, so route
  unknown paths to `index.html`.

### One thing that cannot be static

The **worker API cannot live on a static host.** It holds operator keys, listens for
on-chain events, and runs the fulfilment queue — it needs a long-lived process on a server
(doc 05). So the production shape is:

```
yourdomain.com          -> this dist/ on a static host
api.yourdomain.com      -> the worker on a small VPS
```

Then build with `VITE_API_URL=https://api.yourdomain.com`. Set `CORS_ORIGIN` on the worker
to your site's origin, or the browser will refuse the calls.

## Design notes

Everything visual is original — CSS gradients, shadows and keyframes, no images.

**Referenced, not copied.** collectorcrypt.com and phygitals.com informed the information
architecture — prize-pool grid, machine panel with odds, live rip feed, three-step
explainer — because those are category conventions users already know how to read. The
palette (brand red from the mark), type, layout and every animation are ours.

**Deliberately not copied from Collector Crypt.** Their `/api/machines` response exposes
`videoSrc` and `videoHevc` (their pack-opening videos). Those are their assets and are not
used or hotlinked here, and the layout is not a clone of theirs. The reveal follows the same
*beats* — build-up, tier burst, card turn, details landing last — because that tension is
the product, but the execution is ours. Two reasons this matters practically: the project
depends on CC's goodwill for API access (`docs/cc-partnership-enquiry.md`), and doc 00 §7
already commits to no trade dress copying.

Also per doc 00 §7: no Pokémon branding, logos, fonts or artwork anywhere. Card names are
plain text descriptions of the physical items.

The tier colour on a reveal is derived from the card's actual insured value against CC's
published `tierRanges`, so the burst reflects what you really pulled rather than being
decorative.

`prefers-reduced-motion` is honoured — all animation collapses to near-zero duration.

## Wallet

wagmi + viem with an injected connector (MetaMask, Rabby, …). No WalletConnect, so there is
no projectId to register for; it can be added later without touching anything else.

The purchase is two transactions — USDG `approve`, then `PackSale.buy` — and the UI names
both. An unexplained second wallet prompt is what a drain looks like to a careful user.
Approval only happens when the existing allowance is short, so repeat buyers get one prompt.

Contract addresses come from `VITE_USDG_ADDRESS` / `VITE_PACK_SALE_ADDRESS`. Until those are
set the app stays in preview mode rather than pointing a Buy button at an unconfigured
address.

⚠ `machineIdToBytes32` encodes machine ids as right-padded ASCII (`"pokemon_50"`) so they
are legible in a block explorer. This MUST match how `setMachine` was called at deploy time
— the contract tests currently use `keccak256`. Change both together or every buy reverts
with `MachineDisabled`.

## Still stubbed

- Sell-back and withdraw buttons in the collection are inert — they need the buyback and
  unwrap pipelines, which aren't built yet
- Geo-block interstitial (doc 05 §5) and the proofs/reserves pages (doc 05 §4, §6)
## Prize pool and live feed — real data

Both come from Collector Crypt's own public endpoints, in preview and live builds alike:

```
GET /api/getNfts?code=<machine>&page=1&limit=40   the pool
GET /api/getRecentWinners?packType=<machine>      recent pulls
```

Neither needs an API key and both send `access-control-allow-origin: *`, so the browser
reads them directly. Measured 2026-07-19: `getNfts` returns the pool **already sorted
highest-to-lowest by insured value**, and page 1 of the $50 machine is entirely epic
($2,550–$4,250) — the showcase is genuinely the top of the pool, not a sample. The grid is
4 across then wrapping, matching that ordering; we re-sort defensively rather than trusting
an upstream default.

Card images are photographs of the specific physical slabs, which doc 00 §7 explicitly
permits. We use the arweave `uri` (the NFT's canonical, permanent source) with CC's
CloudFront `cc_cdn` as a per-image `onError` fallback — so the site doesn't lean on their
infrastructure, but a slow arweave gateway never leaves a hole in the grid.

⚠ In live mode these still hit CC directly from the browser. If they ever restrict CORS or
rate-limit by origin, proxy both through the worker.

## Brand

- Mark: `public/logo.png`, also the favicon and the seal on the pack back.
- Brand red `#ee1c25` drives the hero wash, the primary CTA, and the active states.
- Wordmark: "PWA".
