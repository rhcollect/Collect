import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Db } from "./index.ts";

/**
 * A mirror token id is only meaningful WITH its collection.
 *
 * Every MirrorNFT numbers its tokens from 1, so the moment a second collection exists, token 1
 * exists twice. On 31 Jul 2026 a sell-back quote for a freshly minted BNB token 1 returned a
 * RETIRED Robinhood card that was already SOLD_TO_CC — three rows matched and the query took
 * whichever came first.
 *
 * That lookup is not cosmetic. It drives the escrow watcher, which decides which card to SELL
 * to Collector Crypt, and the withdraw path, which decides which card to RELEASE. A wrong
 * answer there acts on somebody else's card.
 */
const NEW = "0xf3D8c90754cEB03c1925388b8311D724E93e0c1E"; // BNB GRAILS
const OLD = "0xB48f7440f07fD7a2AC2635a9F2564C54a8fB9008"; // retired Robinhood

function card(db: Db, mint: string, orderId: number, tokenId: string, mirror: string, state: string) {
  const now = Date.now();
  db.insertOrder({
    id: orderId, buyer: "0xb", machineId: "pokemon_50", priceUsdg: "50000000",
    rhPayTx: null, deadlineAt: now + 600_000,
  });
  db.insertCard({
    solanaMint: mint, orderId, certNumber: null, grade: null, name: `card-${tokenId}-${mirror.slice(0, 6)}`,
    imageUrl: null, imageBackUrl: null, tier: null, insuredValueUsd: "52000000",
    revealAt: now, ccWindowEndsAt: now + 1000, userWindowEndsAt: now + 900,
    ownerMirrorTokenId: tokenId,
  });
  db.raw.prepare(`UPDATE cards SET mirror_address = ?, state = ? WHERE solana_mint = ?`).run(mirror, state, mint);
}

describe("card lookup by mirror token id", () => {
  test("returns the card on the CURRENT collection, not a retired one", () => {
    const db = new Db(":memory:", NEW);
    // Deliberately insert the retired one first, so a naive query would return it.
    card(db, "OLDMINT", 900003, "1", OLD, "SOLD_TO_CC");
    card(db, "NEWMINT", 3, "1", NEW, "CUSTODY");

    const hit = db.cardByMirrorTokenId("1");
    assert.ok(hit, "token 1 must resolve on the current collection");
    assert.equal(hit!.solana_mint, "NEWMINT", "must not return the retired collection's card");
    assert.equal(hit!.state, "CUSTODY");
  });

  test("a token that exists ONLY on a retired collection does not resolve", () => {
    const db = new Db(":memory:", NEW);
    card(db, "OLDMINT", 900004, "7", OLD, "CUSTODY");

    assert.equal(
      db.cardByMirrorTokenId("7"),
      undefined,
      "a retired collection's token must not answer a lookup for this deployment — the escrow " +
        "and withdraw paths would act on a card this contract does not govern",
    );
  });

  test("without a configured collection it behaves as before", () => {
    // Tests and one-off scripts open the database without a collection; unchanged behaviour.
    const db = new Db(":memory:");
    card(db, "ONLYMINT", 3, "1", NEW, "CUSTODY");
    assert.equal(db.cardByMirrorTokenId("1")?.solana_mint, "ONLYMINT");
  });
});
