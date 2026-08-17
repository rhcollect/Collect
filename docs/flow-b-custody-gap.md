# Flow B has a custody gap — read before building the buyback pipeline

Found 19 July 2026 while starting the buyback build. **Flow B as specified in
`02-ARCHITECTURE.md` §4 is exploitable. Do not implement it as written.**

> **STATUS: option A is built and wired** — `pipeline/buyback.ts`, `pipeline/escrow.ts`,
> `POST /sell/:tokenId`, 30 tests. The pipeline holds the mirror in escrow and re-asserts
> ownership before the burn (option C).
>
> **It is switched OFF** (`SELL_BACK_ENABLED=false`) until the inbound bridge is proven. See
> "The master switch" below.
>
> No contract changed and nothing is deployed, so **option B is still available** until the
> first mint. If you prefer B, the escrow step is the only piece to swap out.

---

## The master switch

`SELL_BACK_ENABLED` defaults to **false** and must stay false until the inbound bridge
(Solana USDC to RH USDG) has run against the real network.

The reason is ordering: `sellToCc` runs **before** the bridge leg. A half-wired sell-back
would sell somebody's physical card and then discover it cannot deliver the proceeds — the
exact state the pipeline exists to prevent. Failing at the bridge is not good enough, because
by then the card is gone.

With the switch off:

- `POST /sell/:tokenId` returns 503, so no quote is ever issued.
- The escrow watcher never confirms a deposit into a sale; any mirror that arrives falls
  through to the sweeper and goes straight back.

The stubbed bridge that throws is the second line of defence, not the first.

## The user's flow, as built

One wallet prompt. The transfer IS the confirmation, so there is no second step to abandon.

```
1. POST /sell/:tokenId    records the quote (free, no wallet)
2. user transfers mirror  ONE prompt — this commits the sale
3. escrow watcher         matches the deposit to the quote and runs the pipeline
```

Every way it can go wrong has an answer, and each is covered by a test:

| Situation | What happens |
|---|---|
| Quoted, never transferred | Quote expires. Nothing moved, nothing owed, no gas spent. |
| Transferred with no quote | Sweeper returns it. |
| Transferred, quote went stale | Pipeline re-quotes; aborts and returns if it moved >25bps against the seller. |
| Quote requester ≠ depositor | We pay the on-chain depositor. A quote cannot nominate a recipient. |
| Return fails | Deposit is unlinked and retried every tick; alerts after 10 minutes. |
| Buyback fails after the sale | Must-complete: retries the payout, never abandons the seller. |
| Token leaves custody before the burn | Refuses to burn, alerts. It could be someone else's token. |

Nothing is minted yet (`MirrorNFT.nextTokenId == 1`), so every fix below is still cheap,
including the ones that need a contract change. **That window closes with the first mint.**

---

## The gap

`02-ARCHITECTURE.md` §4 step 3 orders the legs like this:

```
execute CC buyback on Solana -> receive USDC -> bridge USDC->USDG
  -> transfer USDG to user -> burn mirror
```

The burn is **last**, and it is justified with:

> contract escrow not needed because settle-then-pay means we control the asset and pay after

That reasoning holds for the **Solana** card, which sits in operator custody. It does not hold
for the **mirror**. Between "CC buyback executed" and "burnForSell", the user still owns a
freely transferable ERC-721, and `MirrorNFT` has **no transfer restriction of any kind** — no
`_update` override, no pause, no pending-sale flag. Verified by inspection.

That window is as long as a deBridge fill, so minutes, not seconds.

## The exploit

1. Alice signs an EIP-712 sell intent for token X. No gas, nothing locked.
2. The worker validates and executes the CC buyback. **The physical card is now sold.**
3. While the bridge is in flight, Alice still holds X. She accepts a standing offer on it, or
   lists it, or just transfers it to a second wallet. Offers make this fastest: any card can
   carry a standing offer, and `acceptOffer` only requires `ownerOf == msg.sender`.
4. The worker pays Alice the buyback USDG.
5. The worker calls `burnForSell(X)`. That function takes the **current** holder from
   `_requireOwned` and never checks it is still the seller, so it destroys Bob's token.

Two victims, one bug:

- **Alice is paid twice** — buyback proceeds plus the marketplace sale.
- **Bob loses everything** — he bought a mirror whose underlying card was already sold, and
  then the worker burns it out of his wallet.

Bob's loss is the serious one. He did nothing wrong and had no way to see it coming.

## Why it is not caught anywhere

- `burnForSell` is `onlyOperator` and checks nothing about who the seller was.
- The Marketplace shares no state with the buyback flow; it cannot know a sale is in flight.
- Nothing in the DB is consulted at burn time in the specified design.
- The quote route (`GET /quote/sell/:tokenId`) guards `state == CUSTODY` and the 66h window
  correctly, but those are checked at **quote** time, not across the execution window.

## Options

Ranked by my read. All are cheap today; only the first stays cheap after the first mint.

**A. Escrow the mirror at confirm time. No contract change.**
The user transfers the mirror to the operator when confirming the sell. The worker holds it,
sells the card, pays, then burns what it already owns. Any leg fails, transfer it back.
Closes the gap completely, because a token we hold cannot be listed or transferred.
Cost: the sell stops being gasless — one extra user transaction. That contradicts the
"choose EIP-712 at launch (cheaper, simpler)" note in §4, which is why this needs a decision
rather than a patch.

**B. Add a pending-sale lock to MirrorNFT. Needs a redeploy — only cheap before the first mint.**
Operator marks a token pending; an `_update` override reverts transfers while marked. Keeps
the gasless EIP-712 UX. Costs: a redeploy, and it hands the operator power to freeze any
holder's token, which is a real centralisation increase on a system where one key already
does everything.

**C. Re-check ownership immediately before the burn, and treat a change as failure.**
Cheap and worth doing regardless, but it is **not a fix**: by the time it fires, the card is
already sold and possibly paid for. It converts silent theft into a stuck, alerting buyback.
Defence in depth, not the answer.

**D. Burn first, then sell.**
Closes the gap but breaks the stated guarantee "any leg fails -> user keeps mirror, nothing
paid, nothing owed". A failed CC sale would leave the user with neither card nor money.

**Recommendation: A, plus C as a backstop.** A needs no redeploy and no new operator power,
and the extra transaction is a modest price for removing a path that costs an innocent buyer
their card. B is defensible if the gasless flow is considered essential, but it must be
decided before the first mint.

## Also worth fixing whichever option wins

`burnForSell` should assert the token is still held by the address recorded on the buyback,
so a mismatch reverts on chain rather than relying on the worker to notice.
