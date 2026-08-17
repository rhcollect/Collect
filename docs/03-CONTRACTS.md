# DOC 03 — SMART CONTRACTS (Robinhood Chain, Solidity ^0.8.24, Foundry)

Design principle: **thin, boring, capped.** The contracts hold funds only transiently
(pending orders) and decide almost nothing. All intelligence lives off-chain; all promises
users rely on are enforced here. OpenZeppelin primitives everywhere. No upgradeability at
launch (redeploy + migrate is acceptable at this scale; simpler audit surface).

## 1. PackSale.sol

Responsibilities: accept USDG for a configured machine, hold funds until fulfillment or
refund, enforce caps, expose pause.

```solidity
interface IPackSale {
    // ---- user ----
    function buy(bytes32 machineId) external returns (uint256 orderId);
    //  requires: !paused, machine enabled, price ≤ MAX_PACK_PRICE,
    //  dailyCount[today] < DAILY_PACK_CAP, USDG transferFrom succeeds.
    //  effects: stores Order{buyer, machineId, price, deadline=block.timestamp+timeout},
    //  emits OrderCreated(orderId, buyer, machineId, price, deadline).

    function refund(uint256 orderId) external;
    //  callable by ANYONE after deadline if order not fulfilled and not refunded.
    //  Full price returned to buyer. Emits OrderRefunded.

    // ---- operator (onlyOperator) ----
    function markFulfilled(uint256 orderId, uint256 mirrorTokenId, bytes32 ccTxSigHash)
        external;
    //  requires order pending & not past-refunded; releases funds to revenueRecipient;
    //  emits OrderFulfilled(orderId, mirrorTokenId, ccTxSigHash).
    //  NOTE: worker calls this atomically alongside MirrorNFT.mint via a small
    //  Fulfiller helper or multicall so mint+fulfill can't diverge.

    // ---- admin (onlyOwner, timelocked later) ----
    function forceRefund(uint256 orderId, string calldata reason) external;
    //  HUMAN-TRIGGERED ESCAPE HATCH. Covers the one case the base invariant strands:
    //  the CC pack opened successfully but the mirror mint is permanently unrecoverable.
    //  The worker NEVER calls this; it is an owner-key operation with a written reason.
    //  requires: onlyOwner
    //           order exists, not refunded, not fulfilled
    //           MirrorNFT.mintedForOrder(orderId) == 0   (mint never landed on-chain —
    //             checked directly against the NFT contract, NOT against markFulfilled
    //             bookkeeping, so a mint that succeeded while the worker lost track
    //             still blocks the refund)
    //           block.timestamp >= order.createdAt + FORCE_REFUND_MIN_AGE (2 hours)
    //  effects: full price returned to order.buyer and to no one else; order enters the
    //           REFUNDED terminal state, so markFulfilled can never execute afterwards.
    //  emits ForceRefunded(orderId, buyer, price, reason).

    function setMachine(bytes32 id, uint256 priceUsdg, bool enabled) external;
    function setCaps(uint256 dailyCap, uint256 maxPrice) external;
    function setTimeout(uint256 seconds_) external;
    function pause() external; function unpause() external;   // guardian may also pause
    function setOperator(address) external; function setGuardian(address) external;
    function setRevenueRecipient(address) external;            // treasury wallet
}
```

Rules:
- USDG address immutable constructor param (from T5; check for fee-on-transfer — if the
  token takes fees, account by balance-diff, but Paxos tokens normally don't).
- `refund` must be impossible once `markFulfilled` executed, and vice versa (mutually
  exclusive terminal states; test exhaustively).
- `forceRefund` shares the same terminal state as `refund`: one order is fulfilled XOR
  refunded, forever, by whichever path got there. Both directions of the exclusion are
  tested (§4.2).
- `FORCE_REFUND_MIN_AGE = 2 hours`, immutable. This is deliberately far longer than
  ORDER_TIMEOUT_MIN (10 min) so the hatch can never race a fulfillment that is merely
  slow — by 2 hours the pipeline has exhausted every retry and paged an operator.
- PackSale holds an immutable reference to MirrorNFT for the `mintedForOrder` check.
  Deploy order: MirrorNFT first, then PackSale, then grant roles.
- Reentrancy guards on all fund-moving functions; CEI pattern; SafeERC20.
- Daily cap uses UTC day bucket; also a global `totalOpenOrders` limit (default 5) so the
  worker can't be flooded.
- Guardian role: can ONLY pause (automated health monitor holds this key).

## 2. MirrorNFT.sol (ERC-721)

```solidity
interface IMirrorNFT /* is IERC721 */ {
    struct CardMeta {
        bytes32 solanaMintHash;    // keccak of base58 mint (full string in tokenURI)
        bytes32 ccOpenTxHash;      // keccak of the pack-open Solana signature
        uint64  revealAt;
        uint64  userWindowEndsAt;  // sells allowed until here (enforced off-chain,
                                   // recorded here for transparency)
    }

    function mint(address to, uint256 orderId, CardMeta calldata m, string calldata uri)
        external returns (uint256 tokenId);          // onlyOperator; one per orderId

    function burnForSell(uint256 tokenId) external;  // onlyOperator, after payout sent
    function burnForUnwrap(uint256 tokenId, bytes calldata solanaAddress) external payable;
    //  callable by token owner; if block.timestamp < window end AND unwrapFeeBps > 0,
    //  requires USDG fee = insuredValue*feeBps/1e4 — insured value passed via a signed
    //  operator quote (EIP-712) to avoid trusting on-chain storage of a moving number.
    //  Emits UnwrapRequested(tokenId, owner, solanaAddress).

    function mintedForOrder(uint256 orderId) external view returns (uint256 tokenId);
    //  0 if this order has never been minted. Backs the one-mint-per-order rule AND
    //  PackSale.forceRefund's "mint never landed" precondition.

    function tokenURI(uint256) external view returns (string memory);
    //  off-chain metadata URL on our API: name, image (card photo), cert, grade,
    //  insured value snapshot, solana mint, cc open tx (clickable proof), attributes.
}
```

Rules:
- Transfers: ENABLED (standard ERC-721) — users may trade mirrors peer-to-peer. Buyback
  rights follow current owner. Document that windows don't reset on transfer.
- `burnForUnwrap` when fee configured to 0 → no signature needed, just burn+event.
- Royalties: none at launch.

## 3. Shared / deployment

- `Roles`: owner (operator's admin key), operator (worker hot key), guardian (monitor),
  revenueRecipient (treasury). Document rotation procedure.
- Foundry deploy script reading a chain config json (RH testnet + mainnet).
- Verify contracts on the RH Chain explorer; publish repo link in UI footer.

## 4. Test plan (Foundry — must all pass before mainnet)

1. Happy path buy→fulfill; buy→timeout→refund (by stranger, by buyer).
2. refund/fulfill mutual exclusion race (fulfill after deadline but before refund is
   ALLOWED — worker slow-but-successful case; refund then fulfill must revert).
2b. forceRefund mutual exclusion, BOTH directions:
   - markFulfilled → forceRefund must revert
   - forceRefund → markFulfilled must revert
   - forceRefund → refund and refund → forceRefund must both revert
   - forceRefund → forceRefund (double-spend of the hatch) must revert
   plus preconditions: non-owner caller reverts; operator key reverts (owner ≠ operator);
   call at age 2h−1s reverts and at exactly 2h succeeds; a minted-but-not-marked order
   (mint landed, markFulfilled never ran) reverts on the mintedForOrder check; payout
   goes to order.buyer for the full price even when the caller is the owner.
3. Cap enforcement: daily cap, max price, open-order limit, day rollover.
4. Pause semantics: buy blocked, refund ALWAYS allowed even when paused.
5. Mirror: one-mint-per-order, burn paths, unwrap fee math incl. EIP-712 quote
   verification, expired-quote rejection, wrong-signer rejection.
6. USDG edge cases: zero-approval, insufficient balance, (if applicable) fee-on-transfer
   balance-diff accounting.
7. Fuzz: order lifecycle with random timing; invariant tests: contract USDG balance ==
   Σ pending order prices at all times; no order both refunded and fulfilled (where
   "refunded" covers refund and forceRefund alike); every order reaches at most one
   terminal state.
8. Gas snapshot committed; static analysis (slither) clean or findings triaged in repo.

## 5. Security posture at launch

Unaudited but: tiny surface, hard caps bound worst-case loss to one day's capped volume,
funds transient, public source. UI shows "unaudited — capped — code" disclosure (doc 05).
Formal audit is a milestone gate (doc 06 §6) before caps lift.
