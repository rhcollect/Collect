import { test, describe } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { Db } from "../db/index.ts";
import { createApi } from "./server.ts";
import type { ApiDeps } from "./server.ts";

/**
 * Every public surface is scoped to the collection THIS deployment serves.
 *
 * The live database is the reason this exists. All eleven cards on it belong to a RETIRED
 * mirror collection — `0xB48f7440…`, `0xf059E7d7…`, or the BNB-era `0xf3D8c907…` — while the
 * collection in service, `0x6B223Da6…`, has never minted a token. Unscoped, the store showed a
 * leaderboard entry and five "outstanding mirrors" from a previous era before it had taken a
 * single order.
 *
 * ⛔ Two of those are worse than untidy:
 *
 *  - Those five mirrors are the UNBACKED ones. Their Solana cards were sold back to Collector
 *    Crypt and never recorded, so listing them under "mirrors outstanding" asserts backing that
 *    does not exist.
 *  - Token ids restart per collection, and id 1 exists in three of them. A lookup by token id
 *    can therefore serve a retired card's art, name and insured value for a brand new mirror.
 *
 * None of that throws. It renders.
 */

const LIVE = "0x6B223Da6b6C895202fA1a5b1218E476D354A762e";
const RETIRED = "0xB48f7440f07fD7a2AC2635a9F2564C54a8fB9008";
const BUYER = "0xfdeb7143ce645d855cdc456c99a2625970293057";

function deps(db: Db, mirrorAddress?: string): ApiDeps {
  return {
    db,
    cc: {} as ApiDeps["cc"],
    pipeline: {} as ApiDeps["pipeline"],
    cfg: {
      leaderboardEpochMs: 0,
      rh: mirrorAddress ? { mirrorAddress } : undefined,
      economics: { spreadBps: 500, quoteTtlSec: 60, unwrapFeeDuringWindowBps: 0 },
    } as unknown as ApiDeps["cfg"],
  };
}

/** One card on each collection, same token id — the collision that matters. */
function seed(db: Db) {
  const now = Date.now();
  const add = (orderId: number, mint: string, mirror: string, name: string) => {
    db.insertOrder({
      id: orderId,
      buyer: BUYER,
      machineId: "pokemon_50",
      priceUsdg: "50000000",
      rhPayTx: null,
      deadlineAt: now + 600_000,
    });
    db.insertCard({
      solanaMint: mint,
      orderId,
      certNumber: `cert-${orderId}`,
      grade: "PSA 10",
      name,
      imageUrl: null,
      insuredValueUsd: "52000000",
      revealAt: now,
      ccWindowEndsAt: now + 72 * 3600_000,
      userWindowEndsAt: now + 66 * 3600_000,
      ownerMirrorTokenId: "1",
    });
    db.raw.prepare(`UPDATE cards SET mirror_address = ? WHERE solana_mint = ?`).run(mirror, mint);
    db.raw.prepare(`UPDATE orders SET status = 'MINTED' WHERE id = ?`).run(orderId);
    db.setCardState(mint, "CUSTODY");
  };
  add(1, "MintRetired", RETIRED, "A retired era card");
  add(2, "MintLive", LIVE, "A card on the live collection");
}

async function withApi<T>(mirrorAddress: string | undefined, fn: (base: string) => Promise<T>) {
  const db = new Db(":memory:");
  seed(db);
  const server = createApi(deps(db, mirrorAddress));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

describe("public surfaces are scoped to the live collection", () => {
  test("the leaderboard counts only this collection's packs", async () => {
    await withApi(LIVE, async (base) => {
      const body = (await (await fetch(`${base}/leaderboard`)).json()) as {
        rows: { address: string; packsOpened: number }[];
      };
      assert.equal(body.rows.length, 1, "two cards exist, one collection");
      assert.equal(body.rows[0]?.packsOpened, 1, "the retired-era pack must not be counted");
    });
  });

  test("reserves list only mirrors this collection actually backs", async () => {
    await withApi(LIVE, async (base) => {
      const body = (await (await fetch(`${base}/reserves`)).json()) as {
        mirrorsOutstanding: number;
        cards: { certNumber: string }[];
      };
      assert.equal(body.mirrorsOutstanding, 1);
      assert.equal(body.cards.length, 1);
      // Naming the retired card here would claim we hold a card we sold back years-of-context ago.
      assert.equal(body.cards[0]?.certNumber, "cert-2");
    });
  });

  test("a token id shared across collections resolves to the live one", async () => {
    await withApi(LIVE, async (base) => {
      const body = (await (await fetch(`${base}/cards?ids=1`)).json()) as {
        cards: { name: string }[];
      };
      // Both cards are token id 1. Unscoped, this returned two rows and the UI took the first.
      assert.equal(body.cards.length, 1);
      assert.equal(body.cards[0]?.name, "A card on the live collection");
    });
  });

  test("a wallet's history does not reach back into a retired collection", async () => {
    await withApi(LIVE, async (base) => {
      const body = (await (await fetch(`${base}/history/${BUYER}`)).json()) as {
        cards: { name: string }[];
      };
      assert.equal(body.cards.length, 1);
      assert.equal(body.cards[0]?.name, "A card on the live collection");
    });
  });

  test("with no collection configured, nothing is filtered", async () => {
    // Tests and the demo server never set mirror_address. Filtering there would hide every
    // card rather than protect anything, so the scope has to be conditional.
    await withApi(undefined, async (base) => {
      const body = (await (await fetch(`${base}/reserves`)).json()) as { mirrorsOutstanding: number };
      assert.equal(body.mirrorsOutstanding, 2);
    });
  });
});

/**
 * Buyback lookups are scoped too, and this one showed a FALSE SALE on a live site.
 *
 * On 11 Aug 2026 a freshly minted mirror #1 rendered as "Sold — $28.00" in its owner's
 * collection. Nothing had been sold: `/sell/1` matched buyback #1 from 23 July, belonging to a
 * different card on a retired collection that also happened to be token id 1. The owner
 * reasonably concluded their card was gone and their money was missing.
 *
 * ⛔ The money-path version of the same bug is worse than the display one: `matchableQuoteFor`
 * picks the QUOTED row a sell-back settles against, so an unscoped match could price one card's
 * sale using another card's quote.
 */
describe("buyback lookups cannot match another collection's card", () => {
  const LIVE_MINT = "MintLive";
  const RETIRED_MINT = "MintRetired";

  function seedBuybacks(db: Db) {
    const ins = (mint: string, status: string, usdg: string, quotedAt: number) =>
      db.raw
        .prepare(
          `INSERT INTO buybacks (mirror_token_id, solana_mint, seller, cc_quote_bps,
             quoted_user_rate_bps, quoted_usdg, cc_proceeds_usdc, insured_value_usd, status,
             quoted_at, expires_at, updated_at)
           VALUES ('1', ?, '0xseller', 8500, 8000, ?, '0', '0', ?, ?, ?, ?)`,
        )
        .run(mint, usdg, status, quotedAt, quotedAt + 60_000, quotedAt);
    // The retired card's sale completed long ago. Same token id as the live card.
    ins(RETIRED_MINT, "PAID", "28000000", 1_700_000_000_000);
  }

  test("a settled sale on a retired card is NOT reported for the live one", async () => {
    const db = new Db(":memory:", LIVE);
    seed(db);
    seedBuybacks(db);
    // Both cards are token id 1; only the retired one has ever been sold.
    assert.equal(db.settledBuybackFor("1"), undefined, "the live card has no completed sale");
  });

  test("a QUOTED row on a retired card cannot be matched for the live one", async () => {
    const db = new Db(":memory:", LIVE);
    seed(db);
    db.raw
      .prepare(
        `INSERT INTO buybacks (mirror_token_id, solana_mint, seller, cc_quote_bps,
           quoted_user_rate_bps, quoted_usdg, cc_proceeds_usdc, insured_value_usd, status,
           quoted_at, expires_at, updated_at)
         VALUES ('1', ?, '0xseller', 8500, 8000, '28000000', '0', '0', 'QUOTED', ?, ?, ?)`,
      )
      .run(RETIRED_MINT, Date.now(), Date.now() + 60_000, Date.now());
    // This is the money path: settling against another card's quote would misprice the sale.
    assert.equal(db.matchableQuoteFor("1", 60_000), undefined);
  });

  test("the live card's OWN sale is still found", async () => {
    const db = new Db(":memory:", LIVE);
    seed(db);
    db.raw
      .prepare(
        `INSERT INTO buybacks (mirror_token_id, solana_mint, seller, cc_quote_bps,
           quoted_user_rate_bps, quoted_usdg, cc_proceeds_usdc, insured_value_usd, status,
           quoted_at, expires_at, updated_at)
         VALUES ('1', ?, '0xseller', 8500, 8000, '36000000', '0', '0', 'PAID', ?, ?, ?)`,
      )
      .run(LIVE_MINT, Date.now(), Date.now() + 60_000, Date.now());
    // Scoping must not blind us to real sales, only to other collections'.
    assert.equal(db.settledBuybackFor("1")?.quoted_usdg, "36000000");
  });
});
