import { test, describe } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { Db } from "../db/index.ts";
import { createApi } from "./server.ts";
import type { ApiDeps } from "./server.ts";

/**
 * `/metadata/:orderId/:mint` must resolve by MINT, not by order id.
 *
 * This is the property that lets Robinhood-era orders be renumbered out of the id range the
 * BNB PackSale uses. That range collision is not hypothetical: it stopped the first real BNB
 * pack open dead, with the buyer's money in escrow, because the worker refuses to touch an
 * order whose id already belongs to somebody else.
 *
 * Ten cards are minted with `https://huntgrails.xyz/api/metadata/<order>/<mint>` written into
 * their tokenURI immutably. If metadata resolution depended on the order id, freeing those ids
 * would silently break every one of those tokens in every wallet and marketplace. Keying on
 * the mint — the cards table's primary key, which never moves — is what makes both possible.
 */
const MINT = "BY2qViRqiUxVHcBmvQxQMzhcZoN3h5gu7BsLVWtzu8MT";

function seed(db: Db, orderId: number) {
  const now = Date.now();
  db.insertOrder({
    id: orderId, buyer: "0xholder", machineId: "pokemon_50", priceUsdg: "50000000",
    rhPayTx: null, deadlineAt: now + 600_000,
  });
  db.insertCard({
    solanaMint: MINT, orderId, certNumber: "123", grade: "PSA 10", name: "Influencer's Introduction",
    imageUrl: "https://example.com/front.png", imageBackUrl: null, tier: "rare",
    insuredValueUsd: "52000000", revealAt: now,
    ccWindowEndsAt: now + 72 * 3600_000, userWindowEndsAt: now + 66 * 3600_000,
    ownerMirrorTokenId: "1",
  });
}

function withApi<T>(db: Db, fn: (base: string) => Promise<T>): Promise<T> {
  const server = createApi({
    db,
    cc: {} as ApiDeps["cc"],
    pipeline: {} as ApiDeps["pipeline"],
    cfg: {
      economics: { unwrapFeeDuringWindowBps: 0 },
      api: { publicUrl: "https://huntgrails.xyz/api" },
    } as ApiDeps["cfg"],
  });
  return new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    .then(() => fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`))
    .finally(() => new Promise<void>((r) => server.close(() => r())));
}

describe("card metadata resolves by mint", () => {
  test("serves the card at its original URL", async () => {
    const db = new Db(":memory:");
    seed(db, 3);
    await withApi(db, async (base) => {
      const res = await fetch(`${base}/metadata/3/${MINT}`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.name, "Influencer's Introduction");
      assert.equal(body.image, "https://example.com/front.png");
    });
  });

  test("STILL serves it after the order is renumbered out of the way", async () => {
    // Exactly what archive-legacy-orders.mjs does: order 3 -> 900003, card follows.
    const db = new Db(":memory:");
    seed(db, 3);
    db.raw.exec("PRAGMA foreign_keys = OFF");
    db.raw.exec("UPDATE cards SET order_id = 900003 WHERE order_id = 3");
    db.raw.exec("UPDATE orders SET id = 900003 WHERE id = 3");
    db.raw.exec("PRAGMA foreign_keys = ON");

    await withApi(db, async (base) => {
      // The minted URL still says 3, and it must keep working — that string is on chain.
      const res = await fetch(`${base}/metadata/3/${MINT}`);
      assert.equal(res.status, 200, "the minted tokenURI must survive renumbering");
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.name, "Influencer's Introduction");
    });
  });

  test("a freed order id does not hijack the old card's metadata", async () => {
    // The whole point of freeing the range: a NEW BNB order takes id 3 with its own card.
    const db = new Db(":memory:");
    seed(db, 3);
    db.raw.exec("PRAGMA foreign_keys = OFF");
    db.raw.exec("UPDATE cards SET order_id = 900003 WHERE order_id = 3");
    db.raw.exec("UPDATE orders SET id = 900003 WHERE id = 3");
    db.raw.exec("PRAGMA foreign_keys = ON");

    const now = Date.now();
    db.insertOrder({
      id: 3, buyer: "0xnewbuyer", machineId: "pokemon_25", priceUsdg: "25000000",
      rhPayTx: "0xpay", deadlineAt: now + 600_000,
    });
    db.insertCard({
      solanaMint: "NEWMINTxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", orderId: 3,
      certNumber: "999", grade: "PSA 9", name: "A Different Card",
      imageUrl: "https://example.com/new.png", imageBackUrl: null, tier: "common",
      insuredValueUsd: "10000000", revealAt: now,
      ccWindowEndsAt: now + 72 * 3600_000, userWindowEndsAt: now + 66 * 3600_000,
      ownerMirrorTokenId: "1",
    });

    await withApi(db, async (base) => {
      const old = (await (await fetch(`${base}/metadata/3/${MINT}`)).json()) as Record<string, unknown>;
      assert.equal(old.name, "Influencer's Introduction", "old token must still show ITS card");
      const fresh = (await (await fetch(`${base}/metadata/3/NEWMINTxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`)).json()) as Record<string, unknown>;
      assert.equal(fresh.name, "A Different Card", "new token must show its own card");
    });
  });

  test("an unknown mint is still a 404", async () => {
    const db = new Db(":memory:");
    seed(db, 3);
    await withApi(db, async (base) => {
      assert.equal((await fetch(`${base}/metadata/3/NoSuchMintAtAll`)).status, 404);
    });
  });
});
