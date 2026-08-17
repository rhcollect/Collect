import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { PonsV2Reader, PONS_V2, ZERO, poolIdFor, price1Per0, toNumber } from "./ponsV2.ts";
import { PonsReader } from "./ponsReader.ts";
import type { Config } from "./config.ts";

/**
 * The Pons V2 reader, exercised on the ways it can report a confident number that is not true.
 *
 * Same principle as ponsV1.test.ts: none of these failures throw and none of them log. A
 * stock-paired launch whose fees are invisible, a token priced out of a pool that does not exist
 * yet, a fee total that dips across a claim — each is just a wrong figure on a page nobody can
 * check by eye. So they are pinned against a fake chain.
 */

const TOKEN = "0x4eDf8557a7792F2E2970925C0F83dcA8Af2DC74c" as const;
const CURVE = "0x6bABe81558b9a709deae6D8E3553bCEec4FA4dA5" as const;
const FEE_WALLET = "0x2843c47Cfb078B058789Bf5746c7D00AEF9A743D" as const;
const DEPLOYER = "0x39A237Db7478e0daab9839b5F85B8824b9BFDbC8" as const;
/** A stock pair asset, to exercise the non-native path. Six decimals, like a real one. */
const STOCK = "0x1111111111111111111111111111111111111111" as const;
const HOOK = "0x2222222222222222222222222222222222222222" as const;
const POOL_MANAGER = "0x3333333333333333333333333333333333333333" as const;

function cfg(address: string = TOKEN, feeBaselineWei = 0n): Config {
  return {
    rh: { rpcUrl: "http://127.0.0.1:0" },
    token: { address: address as `0x${string}`, venue: "pons", feeBaselineWei },
  } as unknown as Config;
}

type ChainOpts = {
  /** Absent means the token was not launched through V2. */
  launched?: boolean;
  pairToken?: string;
  graduated?: boolean;
  /** Virtual reserves: [quote, token]. */
  reserves?: [bigint, bigint];
  realQuote?: bigint;
  graduationThreshold?: bigint;
  /** Escrow balances, by which function answers. */
  escrowNative?: bigint;
  escrowToken?: bigint;
  /** The fee wallet's own balance of the pair asset. */
  settled?: bigint;
  pairDecimals?: number;
  supply?: bigint;
  sqrtPriceX96?: bigint;
  /** Also asked by the V1 reader when the dispatcher probes it. */
  v1Launched?: boolean;
};

/**
 * A fake viem client covering only what the readers call. An unexpected call throws on purpose:
 * a future read that quietly returns undefined should fail a test, not produce a number.
 */
function fakeClient(o: ChainOpts) {
  const launched = o.launched ?? true;
  const pairToken = o.pairToken ?? ZERO;
  const calls: string[] = [];

  const client = {
    calls,
    async getBalance() {
      calls.push("getBalance");
      return o.settled ?? 0n;
    },
    async readContract({
      address,
      functionName,
      args,
    }: {
      address: string;
      functionName: string;
      args?: readonly unknown[];
    }) {
      calls.push(functionName);

      if (functionName === "getLaunchedToken") {
        // The V1 factory is a different address; the dispatcher asks both.
        if (address.toLowerCase() !== PONS_V2.factory.toLowerCase()) {
          return { exists: o.v1Launched ?? false } as never;
        }
        return {
          token: TOKEN,
          curve: CURVE,
          deployer: DEPLOYER,
          creatorFeeRecipient: FEE_WALLET,
          pairToken,
          graduationThreshold: o.graduationThreshold ?? 10n ** 18n,
          poolFee: 10_000,
          tickSpacing: 200,
          creatorTaxBps: 100,
          buybackEnabled: false,
          phase: 0,
          sweptQuote: 0n,
          sweptTokens: 0n,
          sweptAt: 0n,
          exists: launched,
        } as never;
      }

      if (functionName === "graduated") return (o.graduated ?? false) as never;
      if (functionName === "getReserves") return (o.reserves ?? [0n, 0n]) as never;
      if (functionName === "realQuoteReserve") return (o.realQuote ?? 0n) as never;
      if (functionName === "memeHook") return HOOK as never;
      if (functionName === "poolManager") return POOL_MANAGER as never;

      if (functionName === "balanceOf") {
        // The escrow's balanceOf is the native fee reader; an ERC20's is a wallet balance.
        if (address.toLowerCase() === PONS_V2.feeEscrow.toLowerCase()) {
          return (o.escrowNative ?? 0n) as never;
        }
        return (o.settled ?? 0n) as never;
      }
      if (functionName === "balanceOfToken") return (o.escrowToken ?? 0n) as never;

      if (functionName === "decimals") {
        return (address.toLowerCase() === TOKEN.toLowerCase()
          ? 18
          : (o.pairDecimals ?? 18)) as never;
      }
      if (functionName === "totalSupply") return (o.supply ?? 10n ** 27n) as never;

      if (functionName === "extsload") {
        const sqrt = o.sqrtPriceX96 ?? 0n;
        return [
          `0x${sqrt.toString(16).padStart(64, "0")}`,
          "0x0",
          "0x0",
          "0x0",
        ] as never;
      }

      throw new Error(`unexpected read ${functionName} on ${address}`);
    },
  };
  return client as never;
}

const reader = (o: ChainOpts, address?: string, feeBaselineWei = 0n) =>
  new PonsV2Reader(cfg(address, feeBaselineWei), async () => 2000, { client: fakeClient(o) });

describe("Pons V2 reader", () => {
  /*
   * The fee recipient on this deployment is the operational hot worker: it holds gas, spends
   * it, and gets topped up. Its balance is therefore useless as a "what was claimed" proxy,
   * so claims are counted by watching the ESCROW fall instead. These pin that.
   */
  function memStore() {
    const m = new Map<string, string>();
    return { get: (k: string) => m.get(k), set: (k: string, v: string) => void m.set(k, v), m };
  }

  test("a fall in escrow is counted as a claim, and survives into the total", async () => {
    const store = memStore();
    // First read: 0.003 pending, nothing claimed yet.
    const a = await new PonsV2Reader(cfg(), async () => 2000, {
      client: fakeClient({ escrowNative: 3n * 10n ** 15n }),
      store,
    }).stats();
    assert.equal(a?.feesEth, 0.003);

    // The operator claims: escrow drops to zero. The lifetime figure must NOT drop with it.
    const b = await new PonsV2Reader(cfg(), async () => 2000, {
      client: fakeClient({ escrowNative: 0n }),
      store,
    }).stats();
    assert.equal(b?.feesEth, 0.003);
  });

  test("the fee wallet's own balance is never counted when a store is wired", async () => {
    const store = memStore();
    // settled=2 ETH is the gas float on the hot worker. It must not appear as revenue.
    const s = await new PonsV2Reader(cfg(), async () => 2000, {
      client: fakeClient({ escrowNative: 10n ** 15n, settled: 2n * 10n ** 18n }),
      store,
    }).stats();
    assert.equal(s?.feesEth, 0.001);
  });

  test("a rise in escrow is accrual, not a second claim", async () => {
    const store = memStore();
    await new PonsV2Reader(cfg(), async () => 2000, {
      client: fakeClient({ escrowNative: 10n ** 15n }),
      store,
    }).stats();
    const s = await new PonsV2Reader(cfg(), async () => 2000, {
      client: fakeClient({ escrowNative: 4n * 10n ** 15n }),
      store,
    }).stats();
    assert.equal(s?.feesEth, 0.004);
  });

  /*
   * The escrow pools by RECIPIENT and never by launch, so a reused fee address carries its
   * previous earnings into a new token's figure. These pin the correction.
   */
  test("the pre-launch balance is subtracted, so only this token's fees are reported", async () => {
    const r = reader({ escrowNative: 3n * 10n ** 15n, settled: 10n ** 15n }, undefined, 2n * 10n ** 15n);
    const s = await r.stats();
    // gross 0.004 ETH, baseline 0.002 -> 0.002 of this token's own fees.
    assert.equal(s?.feesEth, 0.002);
  });

  test("a recipient drained below its baseline reads zero, never negative", async () => {
    const r = reader({ escrowNative: 0n, settled: 0n }, undefined, 5n * 10n ** 15n);
    const s = await r.stats();
    assert.equal(s?.feesEth, 0);
  });

  test("no baseline configured leaves the figure untouched", async () => {
    const r = reader({ escrowNative: 10n ** 15n, settled: 10n ** 15n });
    const s = await r.stats();
    assert.equal(s?.feesEth, 0.002);
  });

  /*
   * ⚠ The high-water mark must sit AFTER the subtraction. Applied to the gross it would lock
   * the pre-launch amount in permanently, and no later subtraction could undo it.
   */
  test("high-water holds the NET figure across a claim, not the gross", async () => {
    const client = fakeClient({ escrowNative: 4n * 10n ** 15n, settled: 0n });
    const r = new PonsV2Reader(cfg(TOKEN, 2n * 10n ** 15n), async () => 2000, { client });
    const before = await r.stats();
    assert.equal(before?.feesEth, 0.002);
    // A claim moves escrow -> wallet; the total is unchanged, so the net must not move either.
    const after = await new PonsV2Reader(cfg(TOKEN, 2n * 10n ** 15n), async () => 2000, {
      client: fakeClient({ escrowNative: 0n, settled: 4n * 10n ** 15n }),
    }).stats();
    assert.equal(after?.feesEth, 0.002);
  });

  test("a token with no V2 launch record reads as not live", async () => {
    assert.equal(await reader({ launched: false }).stats(), null);
  });

  test("the fee wallet is the record's creatorFeeRecipient, not the deployer", async () => {
    /*
     * V1 had to resolve a redirect and fall back to the deployer. V2 names the recipient
     * outright, and confusing the two would report the launching wallet as the earner.
     */
    assert.equal(await reader({}).feeWallet(), FEE_WALLET);
  });

  test("lifetime fees are the escrow's pending plus what the wallet already holds", async () => {
    const s = await reader({ escrowNative: 3n * 10n ** 17n, settled: 7n * 10n ** 17n }).stats();
    assert.equal(s!.feesWei, 10n ** 18n);
    assert.equal(s!.feesEth, 1);
    assert.equal(s!.feesUsd, 2000);
  });

  /**
   * 🔴 The failure this pins is silent. `balanceOf` does not revert for a stock-paired launch —
   * it answers zero, and the creator is shown nothing owed while the escrow holds their money.
   */
  test("a stock-paired launch is read with balanceOfToken, not balanceOf", async () => {
    const client = fakeClient({
      pairToken: STOCK,
      pairDecimals: 6,
      escrowToken: 1_500_000n,
      escrowNative: 999n * 10n ** 18n, // would be a huge wrong answer if the native path won
    });
    const r = new PonsV2Reader(cfg(), async () => 2000, { client });
    assert.equal(await r.pendingFees(), 1_500_000n);
    assert.ok((client as unknown as { calls: string[] }).calls.includes("balanceOfToken"));
  });

  test("a stock-paired launch reports undefined fees rather than valuing them in ETH", async () => {
    const s = await reader({ pairToken: STOCK, pairDecimals: 6, escrowToken: 1_500_000n }).stats();
    // The money is real; the ETH price cannot describe it. An em dash beats an invented number.
    assert.equal(s!.feesEth, undefined);
    assert.equal(s!.feesUsd, undefined);
  });

  test("the token leg is zero because V2 never charges fees in the token", async () => {
    const s = await reader({ escrowNative: 10n ** 18n }).stats();
    assert.equal(s!.feesToken, 0);
    assert.equal(s!.feesTokenUsd, 0);
  });

  /**
   * ⚠ Pending and settled move in opposite directions at the instant of a claim. Two reads
   * either side of that transaction sum to less than before, and the page would show fees
   * going backwards — which is never true.
   */
  test("fees never fall across a claim", async () => {
    const r = reader({ escrowNative: 10n ** 18n, settled: 0n });
    const before = await r.stats();
    assert.equal(before!.feesWei, 10n ** 18n);

    // Simulate the mid-claim read: the escrow is emptied and the wallet has not credited yet.
    const mid = new PonsV2Reader(cfg(), async () => 2000, {
      client: fakeClient({ escrowNative: 0n, settled: 0n }),
    });
    // A fresh reader has no history, so the high-water mark is exercised on the same instance.
    assert.equal((await mid.stats())!.feesWei, 0n);

    const same = r as unknown as { pendingFees: () => Promise<bigint> };
    same.pendingFees = async () => 0n;
    assert.equal((await r.stats())!.feesWei, 10n ** 18n, "high-water mark held");
  });

  test("price on the curve is quote over token, and progress uses the REAL reserve", async () => {
    const s = await reader({
      reserves: [2n * 10n ** 18n, 10n ** 20n], // 2 ETH against 100 tokens
      realQuote: 5n * 10n ** 17n, // 0.5 deposited
      graduationThreshold: 2n * 10n ** 18n, // out of 2
    }).stats();

    assert.equal(s!.phase, "curve");
    assert.equal(s!.priceUsd, 0.02 * 2000);
    // 0.5/2, NOT the virtual 2/2 the price is derived from.
    assert.equal(s!.graduationProgress, 0.25);
  });

  /**
   * ⚠⚠ A curve that has hit its threshold is still a curve. Graduation needs somebody to call
   * `createGraduatedPool`, so inferring it from progress would price the token out of a pool
   * that does not exist.
   */
  test("a fully funded curve is still on the curve until the chain says graduated", async () => {
    const s = await reader({
      graduated: false,
      reserves: [2n * 10n ** 18n, 10n ** 20n],
      realQuote: 10n ** 19n,
      graduationThreshold: 10n ** 18n,
    }).stats();
    assert.equal(s!.phase, "curve");
    assert.equal(s!.graduationProgress, 1, "capped at 1, not 10");
  });

  test("a graduated launch is priced from the v4 singleton and reports the pool id", async () => {
    const s = await reader({ graduated: true, sqrtPriceX96: 1n << 96n }).stats();
    assert.equal(s!.phase, "pool");
    // sqrtPriceX96 == 2^96 is a price of exactly 1, and native sorts first so the token is
    // currency1 — the reader must invert it back to 1 rather than leave it.
    assert.equal(s!.priceUsd, 2000);
    assert.equal(
      s!.poolAddress,
      poolIdFor({ currency0: ZERO, currency1: TOKEN, fee: 10_000, tickSpacing: 200, hooks: HOOK }),
    );
  });

  test("market cap is supply times price", async () => {
    const s = await reader({
      supply: 10n ** 27n,
      reserves: [2n * 10n ** 18n, 10n ** 20n],
    }).stats();
    assert.equal(s!.marketCapUsd, 1e9 * 0.02 * 2000);
  });
});

describe("V2 maths", () => {
  test("price1Per0 of 2^96 is exactly one", () => {
    assert.equal(price1Per0(1n << 96n), 1);
  });

  test("price1Per0 of zero is zero rather than NaN", () => {
    assert.equal(price1Per0(0n), 0);
  });

  test("toNumber keeps the fractional part of a big value", () => {
    assert.equal(toNumber(1_500_000n, 6), 1.5);
    assert.equal(toNumber(10n ** 18n + 5n * 10n ** 17n, 18), 1.5);
  });

  test("the pool id depends on every part of the key", () => {
    const base = {
      currency0: ZERO,
      currency1: TOKEN,
      fee: 10_000,
      tickSpacing: 200,
      hooks: HOOK,
    } as const;
    assert.notEqual(poolIdFor(base), poolIdFor({ ...base, fee: 3_000 }));
    assert.notEqual(poolIdFor(base), poolIdFor({ ...base, tickSpacing: 60 }));
    assert.equal(poolIdFor(base), poolIdFor({ ...base }));
  });
});

describe("generation dispatch", () => {
  const dispatcher = (o: ChainOpts) =>
    new PonsReader(cfg(), async () => 2000, { client: fakeClient(o) });

  test("a V2 launch is detected as v2", async () => {
    assert.equal(await dispatcher({ launched: true }).detect(), "v2");
  });

  test("a token in neither factory is not live, and stays re-checkable", async () => {
    const d = dispatcher({ launched: false, v1Launched: false });
    assert.equal(await d.detect(), null);
    assert.equal(await d.stats(), null);
    // Not cached as absent: a pre-loaded CA must light up by itself once the launch lands.
    assert.equal(await d.detect(), null);
  });

  test("stats carry the generation and a phase for both generations", async () => {
    const s = await dispatcher({ launched: true, reserves: [10n ** 18n, 10n ** 20n] }).stats();
    assert.equal(s!.generation, "v2");
    assert.equal(s!.phase, "curve");
  });
});
