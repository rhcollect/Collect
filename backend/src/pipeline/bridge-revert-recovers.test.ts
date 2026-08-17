import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { asSolanaAddress } from "../chains/address.ts";
import { Db } from "../db/index.ts";
import { MockCollectorCrypt } from "../cc/mock.ts";
import { MockBridge } from "../bridge/mock.ts";
import { JitSource } from "../bridge/jit-source.ts";
import { FulfillmentPipeline } from "./fulfill.ts";
import type { MirrorMinter, SolanaSigner } from "./fulfill.ts";
import type { Config } from "../config.ts";

/**
 * A bridge deposit that REVERTED must be re-sent, not treated as done.
 *
 * The bridge step used to accept any recorded transaction hash as proof the transfer had
 * completed. A hash only means broadcast. On 31 Jul 2026 order 2's deposit reverted on chain:
 * the hash was recorded, the pipeline advanced the order to BRIDGING, and no USDC ever arrived.
 * The buyer's payment had already been drawn out of escrow, the funds gate then (correctly)
 * refused to buy, and the order could never re-bridge because that branch returned early every
 * tick. It took a manual refund to unwind.
 *
 * `null` from txSucceeded means UNKNOWN, not failure, and must NOT release the claim —
 * re-sending a deposit that actually landed spends the buyer's money twice, out of float that
 * belongs to other orders.
 */
function testConfig(): Config {
  return {
    bridge: { costAlertUsd: 2, costAbortUsd: 5, bscChainId: 56, solanaChainId: 7565164, apiUrl: "", provider: "mock", fillTimeoutMs: 1000 },
    economics: { spreadBps: 500, userWindowHours: 66, ccWindowHours: 72, unwrapFeeDuringWindowBps: 500, quoteTtlSec: 60, quoteDriftRevalidateBps: 25 },
    limits: { maxPackPriceUsd: 55, orderTimeoutMin: 10 },
    rh: { usdgAddress: "0xusdg", workerAddress: "0xworker", packSaleAddress: "0xPackSaleTest" },
    solana: { usdcMint: "usdc" },
  } as unknown as Config;
}

class StubSigner implements SolanaSigner {
  readonly address = asSolanaAddress("CARD7cmGjygGCSkrbXdxBN8Zr9Zd1fN1mjZdvSLqHuaN");
  signBase64(tx: string): string { return `signed:${tx}`; }
}
class StubMinter implements MirrorMinter {
  async fulfill() { return { tokenId: "1", txHash: "0xmint" }; }
}

// ⚠ LOWERCASE: intentKey() lowercases the PackSale address. Seeding a mixed-case key means
// the pipeline never sees the fixture and bridges normally — the test then proves nothing.
const KEY = "bridge-out:order:1@0xpacksaletest";
const DEAD_TX = "0xdeadbridge";

function harness(txSucceeded: (h: string) => Promise<boolean | null>) {
  const db = new Db(":memory:");
  const cfg = testConfig();
  const alerts: string[] = [];
  const pipeline = new FulfillmentPipeline({
    db,
    cc: new MockCollectorCrypt("seed"),
    liquidity: new JitSource(new MockBridge(), db, cfg, () => {}),
    signer: new StubSigner(),
    minter: new StubMinter(),
    cfg,
    alert: (m) => alerts.push(m),
    revealPolling: { attempts: 10, intervalMs: 1 },
    retryCooldownMs: 0,
    txSucceeded,
  });
  db.insertOrder({
    id: 1, buyer: "0xbuyer", machineId: "pokemon_50", priceUsdg: "50000000",
    rhPayTx: "0xpay", deadlineAt: Date.now() + 600_000,
  });
  // A previous attempt that broadcast and then reverted.
  db.claimIntent(KEY, "bridge", { orderId: 1, amount: "50000000" });
  db.recordIntentTx(KEY, DEAD_TX, "SENT");
  return { db, pipeline, alerts };
}

describe("a reverted bridge deposit", () => {
  test("is released so the order can re-bridge", async () => {
    const h = harness(async () => false); // definitively reverted

    await h.pipeline.processOrder(1);

    assert.ok(
      h.alerts.some((a) => a.includes("REVERTED") && a.includes("Released")),
      `expected a release alert, got: ${JSON.stringify(h.alerts)}`,
    );
    const intent = h.db.raw.prepare(`SELECT tx FROM intents WHERE key = ?`).get(KEY) as
      | { tx: string | null }
      | undefined;
    assert.notEqual(
      intent?.tx,
      DEAD_TX,
      "the dead hash must not survive — re-checking it every tick is the stall this fixes",
    );
  });

  test("is NOT released when the chain cannot be read", async () => {
    const h = harness(async () => null); // unknown

    await h.pipeline.processOrder(1);

    const intent = h.db.raw.prepare(`SELECT tx FROM intents WHERE key = ?`).get(KEY) as
      | { tx: string | null }
      | undefined;
    assert.equal(
      intent?.tx,
      DEAD_TX,
      "an UNKNOWN must hold the claim: re-sending a deposit that landed spends the buyer twice",
    );
    assert.ok(
      h.alerts.some((a) => a.includes("cannot determine")),
      `expected a holding alert, got: ${JSON.stringify(h.alerts)}`,
    );
  });

  test("a deposit that DID land is still treated as done", async () => {
    const h = harness(async () => true);

    await h.pipeline.processOrder(1);

    const intent = h.db.raw.prepare(`SELECT tx FROM intents WHERE key = ?`).get(KEY) as
      | { tx: string | null }
      | undefined;
    assert.equal(intent?.tx, DEAD_TX, "a landed deposit must never be re-sent");
  });
});
