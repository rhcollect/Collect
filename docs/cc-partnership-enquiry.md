# Collector Crypt — API partnership enquiry

**Status:** draft, not sent.
**Blocks:** the entire pack-open flow (verification-results T1).
**Send to:** info@collectorcrypt.com — and post the short version in
discord.gg/CollectorCrypt, since crypto BD usually moves faster there than over email.

Two drafts below: a full email, and a short Discord/X version. Send the short one first if
you want a fast read on whether they're open to it at all.

---

## Draft A — email

> **Subject:** Gacha API partnership — bringing CC packs to Robinhood Chain (USDG)

Hi Collector Crypt team,

I'm building a gacha front-end that would open real Collector Crypt packs on behalf of users
paying in USDG on Robinhood Chain, and I'd like to talk about API access.

**What it is.** Users on Robinhood Chain (Arbitrum-stack L2, chain 4663) pay in USDG. My
backend bridges to Solana USDC, opens a real CC pack through your Gacha API, and mints the
user a mirror ERC-721 on Robinhood Chain representing the revealed card. The underlying
Solana NFT stays in a custody wallet I control, mapped 1:1 to the mirror, with a public
proof-of-reserves page. Users can burn the mirror at any time to have the real Solana NFT
transferred to their own wallet, after which they deal with you directly for physical
redemption under their own account and KYC.

**How I make money — stated plainly, because it affects whether you want this.** Packs are
sold at exact parity with your machine price. I add no markup. My only revenue is the
sell-back spread: when a user sells a card back inside the window, I execute your buyback
and pay them your live rate minus 5 percentage points of insured value. I have no interest
in a model you'd object to, so if that conflicts with your partner terms I'd rather hear it
now and adjust than find out later.

**Why it's additive for you.** It's incremental pack volume from an audience that isn't on
Solana and in most cases doesn't have a Solana wallet — the mirror NFT means they never need
one until they choose to withdraw. Every pack is a normal API-attributed purchase at your
full price, tagged to my key. Launch would be deliberately small: a hard cap of 10 packs/day
on the `pokemon_50` machine, lifted only against a milestone ladder.

**What I'm asking for.** An API key for the Gacha Machine API, and a read on the terms that
come with it — particularly anything about resale, white-labelling, or fee models.

**Technical questions I'd want to settle before building.**

1. **Buyback and transfers.** Does buyback eligibility travel with the NFT, or is it bound
   to the wallet that opened the pack? My custody wallet would open every pack, so I need to
   know whether it can also execute the buyback, and whether a card that's been transferred
   out to a user's own wallet remains eligible from that wallet.
2. **Insured value.** What's the authoritative programmatic source? It's the base for all
   my buyback maths, so I need to read it reliably and know whether it changes over time.
3. **Recipient addresses.** `generatePack` mentions alternate recipient addresses — can the
   NFT be delivered to a custody wallet that differs from the signing wallet, and does that
   affect buyback eligibility?
4. **Rate limits and caps** on `generatePack` / `openPack` / `buyback`, and how a sold-out
   machine surfaces so I can gate purchases before taking a user's money.
5. **Availability expectations** — is there a status channel or SLA for partners?

Happy to walk through the architecture in a call, or share the contract source; it's
deliberately thin and capped.

Best,
[name] — [entity, if incorporated] — [contact]

---

## Draft B — Discord / X, short version

> Hi — I'm building a gacha front-end on Robinhood Chain (EVM L2, USDG) that would open real
> CC packs via your Gacha API and mint users a 1:1 mirror NFT on that chain, with the Solana
> NFT held in custody and withdrawable to their own wallet any time.
>
> Packs sold at parity with your price, no markup — I earn only a 5pp spread on sell-backs.
> Small launch, capped at 10 packs/day on `pokemon_50`.
>
> Two questions: (1) is an API key available for something like this, and what terms come
> with it? (2) does buyback eligibility travel with the NFT, or is it bound to the wallet
> that opened the pack? The second one decides my architecture.
>
> Happy to share detail — contracts are written and the integration is the last piece.

---

## Notes for whoever sends this

- **Question 1 is the one that matters most.** It is doc 01 T3's bypass test, and their
  answer decides whether the EIP-712 unwrap-fee path in `MirrorNFT.sol` ships or gets
  deleted. Free to ask; costs two cards to test empirically.
- **Being upfront about the 5pp spread is deliberate.** They can see the model anyway once
  packs are attributed to your key, and discovering it later reads as concealment. Better
  terms come from asking first.
- **Do not over-promise volume.** 10 packs/day is genuinely small; framing it as a careful
  pilot is more credible than implying scale you don't have yet.
- **Don't mention the Robinhood Chain economics problem.** The $1.68 round-trip bridge cost
  is your business to solve, not theirs, and it isn't relevant to whether they issue a key.
- If they ask about jurisdiction and regulatory posture, answer honestly — NL-based, geo-
  blocking built in, legal opinion planned before any marketing (doc 06 M3). A partner who
  finds out later is a partner who terminates.
