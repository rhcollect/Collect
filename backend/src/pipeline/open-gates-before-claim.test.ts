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
 * A pre-purchase refusal must leave the order RETRYABLE, never wedged for a human.
 *
 * The `cc-open` intent answers exactly one question after a crash: "might Collector Crypt
 * already have taken our money?" It is only meaningful once a purchase is actually possible.
 * Claimed before the gates that can refuse the order, a failure that provably never reached CC
 * still leaves a claim with no memo behind — and a claim with no memo is unfalsifiable, so
 * every retry reports "manual check required" and the order is stuck for a human forever.
 *
 * That happened for real on 31 Jul 2026. Order 2's bridge deposit reverted, its USDC never
 * arrived, and the funds gate correctly refused to buy — but the gate sat AFTER the claim, so
 * the refusal poisoned the order. Twenty attempts, all shouting for a human, over a pack that
 * was never bought and money that was fully recoverable.
 *
 * It is the second time this shape has bitten: the 30 Jul review found `usdToWei` sitting
 * after `claimIntent` in the payout path, where an oracle blip wedged a must-complete payout.
 * Hence a test rather than only a comment.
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

/** Float that is deliberately short of the $50 pack — the exact shape of the real failure. */
function harness(usdc: bigint) {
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
    solanaUsdcBalance: async () => usdc,
  });
  db.insertOrder({
    id: 1, buyer: "0xbuyer", machineId: "pokemon_50", priceUsdg: "50000000",
    rhPayTx: "0xpay", deadlineAt: Date.now() + 600_000,
  });
  return { db, pipeline, alerts };
}

describe("the open step claims its intent last", () => {
  test("a funds shortfall leaves NO cc-open intent behind", async () => {
    const h = harness(40_000_000n); // $40 against a $50 pack

    await h.pipeline.processOrder(1);

    const intent = h.db.raw
      .prepare(`SELECT key, tx FROM intents WHERE kind = 'cc-open'`)
      .get() as { key: string; tx: string | null } | undefined;

    assert.equal(
      intent,
      undefined,
      "a refusal that never reached CC must not leave a claim — a claim with no memo is " +
        "unfalsifiable and wedges the order for a human",
    );
    assert.ok(
      h.alerts.some((a) => a.includes("NOT buying")),
      `expected the funds-gate alert, got: ${JSON.stringify(h.alerts)}`,
    );
  });

  test("and the order stays retryable rather than needing a human", async () => {
    const h = harness(40_000_000n);
    await h.pipeline.processOrder(1);

    assert.ok(
      !h.alerts.some((a) => a.includes("manual check required")),
      "a pre-purchase refusal must never escalate to manual intervention",
    );

    // The whole point: once the float is topped up, the SAME order completes on retry.
    const rich = new FulfillmentPipeline({
      db: h.db,
      cc: new MockCollectorCrypt("seed"),
      liquidity: new JitSource(new MockBridge(), h.db, testConfig(), () => {}),
      signer: new StubSigner(),
      minter: new StubMinter(),
      cfg: testConfig(),
      alert: () => {},
      revealPolling: { attempts: 10, intervalMs: 1 },
      retryCooldownMs: 0,
      solanaUsdcBalance: async () => 100_000_000n,
    });
    await rich.processOrder(1);

    assert.equal(h.db.getOrder(1)!.status, "MINTED", "the order must recover once float allows");
  });

  test("sufficient float still claims the intent, so a crash mid-purchase is caught", async () => {
    const h = harness(100_000_000n);
    await h.pipeline.processOrder(1);

    const intent = h.db.raw
      .prepare(`SELECT tx FROM intents WHERE kind = 'cc-open'`)
      .get() as { tx: string | null } | undefined;

    assert.ok(intent, "a real purchase attempt MUST be claimed");
    assert.ok(intent!.tx, "and the memo recorded, so a retry knows CC was already asked");
  });
});
