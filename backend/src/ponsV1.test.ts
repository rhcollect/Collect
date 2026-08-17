import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { PonsV1Reader, PONS_V1 } from "./ponsV1.ts";
import type { Config } from "./config.ts";

/**
 * The Pons V1 reader, exercised on the parts that are silently wrong when they are wrong.
 *
 * Every case here is a way the token page reports a confident number that is not true — a
 * swapped leg, a claim history read as zero, a fee crash after a claim. None of them throws,
 * none of them logs, and all of them are visible only as a figure on a page nobody can check
 * by eye. So they are tested against a fake chain rather than left to the live one.
 *
 * The fixtures are shaped from real mainnet reads taken 11 Aug 2026: the STAKE launch record
 * (`isToken0` false, `poolFee` 10000) and a real `FeesClaimed` body whose protocol words are
 * exactly a tenth of the paid words.
 */

const TOKEN = "0x831758E8C9C043bE7DEB4D74a4Cf581599aeffe5" as const;
const WETH = PONS_V1.weth;
const DEPLOYER = "0x69a8a7164309D58E6a1510D1d393f93256EDAD3D" as const;
const POOL = "0xE4481Df6530a36a9816827f976f6BBF2B4c09de4" as const;

/** Enough of Config for the reader. Everything else it never touches. */
function cfg(over: Partial<{ address: string; feeWallet: string }> = {}): Config {
  return {
    rh: { rpcUrl: "http://127.0.0.1:0" },
    token: {
      address: (over.address ?? TOKEN) as `0x${string}`,
      venue: "pons",
      feeWallet: over.feeWallet as `0x${string}` | undefined,
    },
  } as unknown as Config;
}

type ChainOpts = {
  /** Absent means the token was not launched through V1. */
  launched?: boolean;
  isToken0?: boolean;
  /** What a simulated collectFees returns, in POOL ordering. */
  collect?: [bigint, bigint];
  /** Thrown instead of returning, to exercise the two revert paths. */
  collectThrows?: string;
  redirect?: string;
  /** token0 of the pool. Decides which way the price is read. */
  token0?: string;
  sqrtPriceX96?: bigint;
};

/**
 * A fake viem client covering only the calls the reader makes. Deliberately not a mock of the
 * whole surface: an unexpected call throws, so a future read that quietly returns undefined
 * fails the test instead of producing a plausible number.
 */
function fakeClient(o: ChainOpts) {
  const launched = o.launched ?? true;
  return {
    async readContract({ address, functionName }: { address: string; functionName: string }) {
      if (functionName === "getLaunchedToken") {
        return {
          token: TOKEN,
          deployer: DEPLOYER,
          pairedToken: WETH,
          positionManager: "0x73991a25C818Bf1f1128dEAaB1492D45638DE0D3",
          positionId: 618783n,
          dexId: 0n,
          launchConfigId: 0n,
          restrictionsEndBlock: 25704013n,
          supply: 10n ** 27n,
          isToken0: o.isToken0 ?? false,
          poolFee: 10000,
          exists: launched,
          initialBuyAmount: 0n,
        };
      }
      if (functionName === "getPool") return launched ? POOL : "0x" + "0".repeat(40);
      if (functionName === "feeRedirects") return o.redirect ?? "0x" + "0".repeat(40);
      if (functionName === "token0") return o.token0 ?? WETH;
      if (functionName === "slot0") return [o.sqrtPriceX96 ?? 2n ** 96n, 0, 0, 0, 0, 0, true];
      if (functionName === "decimals") return 18;
      if (functionName === "totalSupply") return 10n ** 27n;
      throw new Error(`unexpected read ${functionName} on ${address}`);
    },
    async simulateContract({ functionName }: { functionName: string }) {
      if (functionName !== "collectFees") throw new Error(`unexpected simulate ${functionName}`);
      if (o.collectThrows) throw new Error(o.collectThrows);
      return { result: o.collect ?? [0n, 0n] };
    },
  } as never;
}

/** A Blockscout response carrying one FeesClaimed body, in the real six-word layout. */
function claimLog(token0: string, amount0: bigint, amount1: bigint) {
  const w = (v: string | bigint) =>
    typeof v === "string"
      ? v.slice(2).toLowerCase().padStart(64, "0")
      : v.toString(16).padStart(64, "0");
  // words: token0, token1, amount0, amount1, protocol0, protocol1
  const other = token0.toLowerCase() === WETH.toLowerCase() ? TOKEN : WETH;
  return {
    data: `0x${w(token0)}${w(other)}${w(amount0)}${w(amount1)}${w(amount0 / 9n)}${w(amount1 / 9n)}`,
  };
}

function fakeFetch(result: unknown): typeof fetch {
  return (async () => ({ ok: true, json: async () => ({ result }) })) as unknown as typeof fetch;
}

const eth = async () => 4000;

describe("Pons V1 reader", () => {
  test("a token with no V1 launch record reports nothing, rather than zeroes", async () => {
    const r = new PonsV1Reader(cfg(), eth, {
      client: fakeClient({ launched: false }),
      fetchImpl: fakeFetch([]),
    });
    // This is the pools.trade-token-read-as-Pons case. null makes the page say "not launched
    // yet"; a zeroed stats object would assert a live token nobody is trading.
    assert.equal(await r.stats(), null);
  });

  test("legs are mapped from isToken0, not from position", async () => {
    // Pool ordering puts WETH first for this token, so amount0 is the ETH leg.
    const wethFirst = new PonsV1Reader(cfg(), eth, {
      client: fakeClient({ isToken0: false, collect: [5n, 700n] }),
      fetchImpl: fakeFetch([]),
    });
    assert.deepEqual(await wethFirst.pendingFees(), { eth: 5n, token: 700n });

    // The identical numbers on a token that sorts the other way mean the opposite.
    const tokenFirst = new PonsV1Reader(cfg(), eth, {
      client: fakeClient({ isToken0: true, collect: [5n, 700n] }),
      fetchImpl: fakeFetch([]),
    });
    assert.deepEqual(await tokenFirst.pendingFees(), { eth: 700n, token: 5n });
  });

  test("NoFeesToCollect is zero and NotAuthorized is unknown", async () => {
    const empty = new PonsV1Reader(cfg(), eth, {
      client: fakeClient({ collectThrows: "reverted with NoFeesToCollect()" }),
      fetchImpl: fakeFetch([]),
    });
    assert.deepEqual(await empty.pendingFees(), { eth: 0n, token: 0n });

    // Asking as the wrong wallet must NOT collapse to zero: that would print "no fees earned"
    // over a launch that named a fee wallet we are not reading.
    const wrong = new PonsV1Reader(cfg(), eth, {
      client: fakeClient({ collectThrows: "reverted with NotAuthorized()" }),
      fetchImpl: fakeFetch([]),
    });
    assert.equal(await wrong.pendingFees(), null);
  });

  test("the fee wallet falls back to the deployer when no redirect is set", async () => {
    const plain = new PonsV1Reader(cfg(), eth, {
      client: fakeClient({}),
      fetchImpl: fakeFetch([]),
    });
    // feeRedirects reads zero for most tokens. Treating that as "no fee wallet" would report
    // nothing for every token whose launcher is already the recipient.
    assert.equal(await plain.feeWallet(), DEPLOYER);

    const redirected = new PonsV1Reader(cfg(), eth, {
      client: fakeClient({ redirect: "0x000000000000000000000000000000000000dEaD" }),
      fetchImpl: fakeFetch([]),
    });
    assert.equal(await redirected.feeWallet(), "0x000000000000000000000000000000000000dEaD");
  });

  test("claim history is summed by the event's own token0, not by position", async () => {
    const wethFirst = new PonsV1Reader(cfg(), eth, {
      client: fakeClient({}),
      fetchImpl: fakeFetch([claimLog(WETH, 90n, 9000n)]),
    });
    assert.deepEqual(await wethFirst.collectedFees(), { eth: 90n, token: 9000n });

    const tokenFirst = new PonsV1Reader(cfg(), eth, {
      client: fakeClient({}),
      fetchImpl: fakeFetch([claimLog(TOKEN, 9000n, 90n)]),
    });
    assert.deepEqual(await tokenFirst.collectedFees(), { eth: 90n, token: 9000n });
  });

  test("a never-claimed token reads a real zero, not an unknown", async () => {
    // Blockscout answers with a STRING result when nothing matches.
    const r = new PonsV1Reader(cfg(), eth, {
      client: fakeClient({}),
      fetchImpl: fakeFetch("No logs found"),
    });
    assert.deepEqual(await r.collectedFees(), { eth: 0n, token: 0n });
  });

  test("lifetime fees are pending plus collected", async () => {
    const r = new PonsV1Reader(cfg(), eth, {
      client: fakeClient({ isToken0: false, collect: [10n, 500n] }),
      fetchImpl: fakeFetch([claimLog(WETH, 90n, 9000n)]),
    });
    const out = await r.lifetimeFees();
    assert.deepEqual(out?.legs, { eth: 100n, token: 9500n });
    assert.equal(out?.neverClaimed, false);
  });

  test("fees never fall when the claim history is briefly unreadable", async () => {
    // Blockscout up: 90 wei claimed plus 10 pending.
    let up = true;
    const flaky = (async (url: string, init?: unknown) => {
      if (!up) throw new Error("blockscout down");
      return { ok: true, json: async () => ({ result: [claimLog(WETH, 90n, 9000n)] }) };
    }) as unknown as typeof fetch;

    const r = new PonsV1Reader(cfg(), eth, {
      client: fakeClient({ isToken0: false, collect: [10n, 500n] }),
      fetchImpl: flaky,
    });
    assert.deepEqual((await r.lifetimeFees())?.legs, { eth: 100n, token: 9500n });

    /*
      Now the worst moment: a claim has just emptied the position AND Blockscout is unreachable,
      so pending reads zero and the history cannot be re-read. Without a high-water mark the
      page would show lifetime fees crashing from $100 to $0 with nothing wrong.
    */
    up = false;
    const claimed = new PonsV1Reader(cfg(), eth, {
      client: fakeClient({ isToken0: false, collect: [10n, 500n] }),
      fetchImpl: flaky,
    });
    // A fresh reader genuinely knows nothing, and says so rather than reporting pending alone.
    const cold = await claimed.lifetimeFees();
    assert.equal(cold?.historyKnown, false);
    // The reader that already read the history keeps its total: it has a cached history AND a
    // high-water mark, so the outage changes nothing it reports.
    const warm = await r.lifetimeFees();
    assert.equal(warm?.historyKnown, true);
    assert.deepEqual(warm?.legs, { eth: 100n, token: 9500n });
  });

  test("an unreadable claim history reports UNKNOWN fees, never pending-alone", async () => {
    /*
      Caught in a live check, not by reading the code: one unlucky Blockscout call turned
      $1,238 of lifetime fees into $1.07, because pending was readable and the history was not.
      Pending alone is a specific, plausible, wrong number on the page's headline figure.
    */
    const down = (async () => {
      throw new Error("blockscout unreachable");
    }) as unknown as typeof fetch;

    const r = new PonsV1Reader(cfg(), eth, {
      client: fakeClient({ isToken0: false, collect: [0n, 1000n * 10n ** 18n] }),
      fetchImpl: down,
    });

    const life = await r.lifetimeFees();
    assert.equal(life?.historyKnown, false);

    const s = await r.stats();
    assert.notEqual(s, null, "the token is still live and the CA must still show");
    assert.equal(s?.feesUsd, undefined, "an em dash, not a low number");
    assert.equal(s?.feesEth, undefined);
    assert.equal(s?.feesToken, undefined);
    // Price and market cap come from the pool and are unaffected, so they still report.
    assert.ok((s?.marketCapUsd ?? 0) > 0, "an unrelated outage must not blank the whole page");
  });

  test("a single Blockscout hiccup does NOT blank the fees", async () => {
    /*
      The live failure this exists for: the token page showed "Fees earned —" for a cache
      window because one request failed on a cold reader, while the number was readable a
      second later. Every deploy restarts the worker and re-opens that window.
    */
    let calls = 0;
    const flaky = (async () => {
      calls++;
      if (calls < 3) throw new Error("blockscout hiccup");
      return { ok: true, json: async () => ({ result: [claimLog(WETH, 90n, 9000n)] }) };
    }) as unknown as typeof fetch;

    const r = new PonsV1Reader(cfg(), eth, {
      client: fakeClient({ isToken0: false, collect: [10n, 500n] }),
      fetchImpl: flaky,
    });
    const life = await r.lifetimeFees();
    assert.equal(calls, 3, "it retried rather than giving up on the first failure");
    assert.equal(life?.historyKnown, true);
    assert.deepEqual(life?.legs, { eth: 100n, token: 9500n });
  });

  test("feesUsd values BOTH legs, because the ETH leg is often the empty one", async () => {
    // The live case this exists for: 0 WETH pending and a large token balance. A page reading
    // only the ETH leg would have shown $0 earned against real money.
    const r = new PonsV1Reader(cfg(), eth, {
      client: fakeClient({
        isToken0: false,
        // amount0 is WETH here, amount1 the token: zero ETH, 1000 tokens.
        collect: [0n, 1000n * 10n ** 18n],
        token0: WETH,
        // sqrtPriceX96 = 2^96 puts the ratio at 1, so one token is one WETH.
        sqrtPriceX96: 2n ** 96n,
      }),
      fetchImpl: fakeFetch([]),
    });
    const s = await r.stats();
    assert.equal(s?.feesEth, 0);
    assert.equal(s?.feesToken, 1000);
    assert.equal(s?.feesEthUsd, 0);
    assert.equal(s?.feesTokenUsd, 4_000_000);
    assert.equal(s?.feesUsd, 4_000_000);
  });

  test("price inverts with the pool's ordering", async () => {
    // token0 = WETH: the raw ratio is tokens per WETH, so the price is its inverse.
    const wethFirst = new PonsV1Reader(cfg(), eth, {
      client: fakeClient({ token0: WETH, sqrtPriceX96: 2n ** 96n * 10n }),
      fetchImpl: fakeFetch([]),
    });
    // ratio 100 tokens per WETH -> 0.01 WETH per token -> $40 at $4000/ETH.
    assert.ok(Math.abs((await wethFirst.priceUsd()) - 40) < 1e-6);

    const tokenFirst = new PonsV1Reader(cfg(), eth, {
      client: fakeClient({ token0: TOKEN, sqrtPriceX96: 2n ** 96n * 10n }),
      fetchImpl: fakeFetch([]),
    });
    // Same sqrt price the other way round: 100 WETH per token.
    assert.ok(Math.abs((await tokenFirst.priceUsd()) - 400_000) < 1e-3);
  });

  test("the chain overrides a wrong PONS_FEE_WALLET rather than believing it", async () => {
    const r = new PonsV1Reader(cfg({ feeWallet: "0x000000000000000000000000000000000000bEEF" }), eth, {
      client: fakeClient({}),
      fetchImpl: fakeFetch([]),
    });
    // Config is what the operator believes; the locker is what they actually launched with.
    assert.equal(await r.feeWallet(), DEPLOYER);
  });
});
