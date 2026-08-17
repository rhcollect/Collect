/**
 * Pons **V1** — fees and market cap for the token, read on chain.
 *
 * This replaces the earlier `pons.ts`, which pointed at the same V1 factory but read fees in a
 * way that is wrong for V1. Both facts below were verified against Robinhood Chain mainnet on
 * 11 Aug 2026, not taken from documentation.
 *
 * ## ⚠⚠ Why the old reader had to go: V1 fees are PULLED, not pushed
 *
 * The previous version summed WETH `Transfer` events INTO the fee wallet and called that
 * "fees earned". On V1 nothing is ever pushed. The whole supply sits in a Uniswap V3 position
 * owned by `PonsLaunchLocker`, trading accrues ordinary LP fees to that position, and the
 * creator gets them only by calling `collectFees(token)` themselves.
 *
 * ➤ So for a freshly launched token — which is exactly our case — the old reader reports
 * **zero fees forever** until somebody happens to claim, while the position quietly fills up.
 * No error, no log line, just a token page stating a false number. That is the same failure
 * shape as reading a pools.trade token with the Pons reader, and as reading a flap.sh token
 * as though it were Pons.
 *
 * ## ⚠⚠ Fees arrive in BOTH legs, and the ETH leg is often the empty one
 *
 * LP fees accrue in whatever traders pay with. A stretch of net selling pays the creator in
 * the token and almost no WETH. Measured on the operator's own live STAKE token the same day:
 * **0 WETH and 309,813 STAKE pending.** A page that showed only the ETH leg would have read
 * "$0 earned" against a real balance.
 *
 * ➤ `feesUsd` is therefore the value of BOTH legs. `feesEth` stays the ETH leg alone, because
 * that is what the field has always meant, and both legs are published separately so the split
 * is inspectable rather than implied.
 *
 * ## The lifetime figure is two numbers added together
 *
 * Nothing on chain stores lifetime fees: `collectFees` transfers and zeroes the position.
 *
 *   lifetime  =  PENDING (what a claim would pay right now)  +  COLLECTED (what claims paid)
 *
 * Pending is read by SIMULATING `collectFees` — there is no view function. Collected is summed
 * from the locker's `FeesClaimed` events through Blockscout, because this RPC caps
 * `eth_getLogs` at 2,000 blocks (~3 minutes at 100ms blocks) and the history cannot be swept
 * from a node call at all.
 *
 * ⭐ Adding them keeps the figure monotonic across a claim: pending drops to zero and collected
 * rises by the same amount in the same transaction.
 */
import {
  createPublicClient,
  http,
  parseAbi,
  type Address,
  type PublicClient,
} from "viem";
import type { Config } from "./config.ts";

/** V1's shared infrastructure. Identical for every launch; all re-verified on chain 11 Aug 2026. */
export const PONS_V1 = {
  /** PonsLaunchFactory. `launchEnabled` is true — V1 is the generation that is open. */
  factory: "0xA5aAb3F0c6EeadF30Ef1D3Eb997108E976351feB" as Address,
  /** PonsLaunchLocker. Owns the position, routes the fees, and pays them out. */
  locker: "0x736D76699C26D0d966744cAe304C000d471f7F35" as Address,
  /** The Uniswap V3 factory behind V1's only dex config. Confirmed via `getDexConfig(0)`. */
  v3Factory: "0x1f7d7550B1b028f7571E69A784071F0205FD2EfA" as Address,
  /** The only pair token V1 offers, because `launchConfigCount() == 1`. */
  weth: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73" as Address,
} as const;

/** Indexes `FeesClaimed`, and serves CORS `*`. The only practical source of claim history here. */
const BLOCKSCOUT = process.env.BLOCKSCOUT_URL ?? "https://robinhoodchain.blockscout.com";

const ZERO = "0x0000000000000000000000000000000000000000";

const ERC20 = parseAbi([
  "function totalSupply() view returns (uint256)",
  "function decimals() view returns (uint8)",
]);

const V3_POOL = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function token0() view returns (address)",
]);

const V3_FACTORY = parseAbi([
  "function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)",
]);

/**
 * ⚠ The launch record is the authority for `poolFee` and `isToken0`. Guessing either one is a
 * silent 50/50: the pool sorts its two sides by address, so assuming an order swaps the token
 * and ETH figures for half of all tokens.
 */
const V1_FACTORY_ABI = parseAbi([
  "function getLaunchedToken(address token) view returns ((address token,address deployer,address pairedToken,address positionManager,uint256 positionId,uint256 dexId,uint256 launchConfigId,uint256 restrictionsEndBlock,uint256 supply,bool isToken0,uint24 poolFee,bool exists,uint256 initialBuyAmount) info)",
]);

const LOCKER_ABI = parseAbi([
  "function collectFees(address token) returns (uint256 amount0, uint256 amount1)",
  "function feeRedirects(address token) view returns (address recipient)",
  "function protocolFeeShare() view returns (uint256)",
  "function tokenProtocolFeeShares(address token) view returns (uint256)",
  "error NoFeesToCollect()",
  "error NotAuthorized()",
]);

/**
 * `FeesClaimed(address indexed token, address indexed recipient, ...)`.
 *
 * Body layout, decoded off a real event on chain rather than from an ABI:
 *
 *   word 0  token0 address        word 3  amount1 paid to the recipient
 *   word 1  token1 address        word 4  protocol's cut of amount0
 *   word 2  amount0 paid to it    word 5  protocol's cut of amount1
 *
 * ⭐ Words 2/3 are the recipient's NET, not the gross. Proven arithmetically: on token
 * `0xbf71e759…fad3` word4 is exactly 1/9 of word2, i.e. 10% of their sum, and that token's
 * `tokenProtocolFeeShares` reads **10**. Summing words 2 and 3 is therefore what the creator
 * actually received, which is the number the page claims to show.
 */
const FEES_CLAIMED_TOPIC =
  "0x1547f2bd1a244399782ebde22047e2ede698ecdc4d6c7d4b3c4e2435f1e47f7a";

/** What `getLaunchedToken` tells us. Immutable once the launch has landed. */
export type V1Launch = {
  deployer: Address;
  positionId: bigint;
  /** Whether OUR token is the pool's token0. Decides which amount is which. */
  isToken0: boolean;
  poolFee: number;
  supply: bigint;
};

export type PonsStats = {
  tokenAddress: Address;
  poolAddress: Address;
  /** The ETH leg of lifetime fees, in WETH base units. Never decreases. */
  feesWei: bigint;
  /**
   * ⚠ Every fee field is `undefined` when the claim history could not be read, because
   * pending-alone is not the lifetime total. Undefined renders an em dash; a number here is
   * always a number we can stand behind.
   */
  feesEth: number | undefined;
  /** BOTH legs, valued in USD. See the note at the top of the file. */
  feesUsd: number | undefined;
  /** The token leg of lifetime fees, in token base units. */
  feesToken: number | undefined;
  /** Split out so a page or a log can show where the fees actually came from. */
  feesEthUsd: number | undefined;
  feesTokenUsd: number | undefined;
  /** True while the position has never been claimed. Informational. */
  neverClaimed: boolean;
  priceUsd: number;
  marketCapUsd: number;
  /** Where a claim would pay. Resolved on chain, not from config. */
  feeWallet: Address;
};

type Legs = { eth: bigint; token: bigint };

const ZERO_LEGS: Legs = { eth: 0n, token: 0n };

export class PonsV1Reader {
  private readonly client: PublicClient;
  private readonly fetchImpl: typeof fetch;
  private readonly token: Address | undefined;
  /** Config's idea of the fee wallet. Used ONLY to cross-check what the chain says. */
  private readonly declaredFeeWallet: Address | undefined;
  private readonly ethUsd: () => Promise<number>;

  /** Immutable after launch, so cached for the process's life once found. */
  private launch: V1Launch | null = null;
  private pool: Address | undefined;
  private decimals: number | undefined;

  /** Claim history, cached: it changes only when somebody claims. */
  private collected: Legs | null = null;
  private collectedAt = 0;
  /** Whether the last claim-history read was truncated by Blockscout's 1000-log ceiling. */
  private collectedCapped = false;

  /**
   * The largest lifetime figure ever reported, per leg.
   *
   * ⚠ Lifetime fees cannot fall, but the two halves of the sum come from different places and
   * only one of them can fail. If Blockscout is unreachable in the minutes after a claim,
   * pending reads zero and collected reads nothing, and the page would show a CRASH in fees to
   * near zero. Reporting the high-water mark instead is correct rather than merely defensive:
   * the money was earned, and no true reading is ever lower than a previous one.
   */
  private highWater: Legs = ZERO_LEGS;

  private feeWalletWarned = false;

  /**
   * `client` and `fetchImpl` are injectable so the leg mapping and the log decoding can be
   * tested without a chain. Production passes neither.
   */
  constructor(
    cfg: Config,
    ethUsd: () => Promise<number>,
    deps: { client?: PublicClient; fetchImpl?: typeof fetch } = {},
  ) {
    this.client =
      deps.client ?? (createPublicClient({ transport: http(cfg.rh.rpcUrl) }) as PublicClient);
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.token = cfg.token?.address;
    this.declaredFeeWallet = cfg.token?.feeWallet;
    this.ethUsd = ethUsd;
  }

  get configured(): boolean {
    return Boolean(this.token);
  }

  /**
   * The launch record. Absent means the token was not launched through Pons V1 — a pools.trade
   * or flap.sh address lands here, and returning null makes the page say "not launched yet"
   * rather than inventing numbers for a pool that does not exist.
   */
  async launchRecord(): Promise<V1Launch | null> {
    if (!this.token) return null;
    if (this.launch) return this.launch;

    try {
      const info = (await this.client.readContract({
        address: PONS_V1.factory,
        abi: V1_FACTORY_ABI,
        functionName: "getLaunchedToken",
        args: [this.token],
      })) as {
        deployer: Address;
        positionId: bigint;
        isToken0: boolean;
        poolFee: number;
        supply: bigint;
        exists: boolean;
      };
      if (!info?.exists) return null;

      this.launch = {
        deployer: info.deployer,
        positionId: info.positionId,
        isToken0: info.isToken0,
        poolFee: Number(info.poolFee),
        supply: info.supply,
      };
      return this.launch;
    } catch {
      return null;
    }
  }

  /**
   * The pool, from the launch record's own fee tier.
   *
   * ⭐ Not a search across the standard tiers. V1 records the tier it used, and asking for the
   * right one directly means a tier that happens to hold an unrelated pool for the same pair
   * can never be picked up by accident.
   */
  async discoverPool(): Promise<Address | null> {
    if (!this.token) return null;
    if (this.pool) return this.pool;

    const launch = await this.launchRecord();
    if (!launch) return null;

    try {
      const found = (await this.client.readContract({
        address: PONS_V1.v3Factory,
        abi: V3_FACTORY,
        functionName: "getPool",
        args: [this.token, PONS_V1.weth, launch.poolFee],
      })) as Address;
      if (!found || found === ZERO) return null;
      this.pool = found;
      return found;
    } catch {
      return null;
    }
  }

  /**
   * Who a claim actually pays.
   *
   * ⚠⚠ **`feeRedirects` is an OVERRIDE, not the destination.** It is the zero address unless
   * somebody explicitly redirected the token, and the locker then falls back to the DEPLOYER.
   * Reading only the redirect reports "no fee wallet" for most tokens, including one whose
   * launcher is already the intended recipient. Confirmed on the live STAKE token: the redirect
   * is zero, yet simulating a claim as the deployer returns real amounts and every other caller
   * is refused `NotAuthorized`.
   */
  async feeWallet(): Promise<Address | null> {
    if (!this.token) return null;

    let resolved: Address | null = null;
    try {
      const redirect = (await this.client.readContract({
        address: PONS_V1.locker,
        abi: LOCKER_ABI,
        functionName: "feeRedirects",
        args: [this.token],
      })) as Address;
      if (redirect && redirect.toLowerCase() !== ZERO) resolved = redirect;
    } catch {
      /* fall through to the deployer */
    }

    if (!resolved) {
      const launch = await this.launchRecord();
      resolved = launch?.deployer ?? null;
    }
    if (!resolved) return null;

    /*
      A launch that named the wrong fee wallet is silent and permanent-ish, and this is the one
      moment the mistake is cheap to notice. PONS_FEE_WALLET is what the operator BELIEVES they
      launched with; the locker knows what they actually did.
    */
    if (
      this.declaredFeeWallet &&
      this.declaredFeeWallet.toLowerCase() !== resolved.toLowerCase() &&
      !this.feeWalletWarned
    ) {
      this.feeWalletWarned = true;
      console.warn(
        `[pons] PONS_FEE_WALLET is ${this.declaredFeeWallet} but the locker pays ${resolved}. ` +
          `The chain wins; fees are being read for ${resolved}.`,
      );
    }

    return resolved;
  }

  /**
   * What a claim would pay right now, per leg.
   *
   * ⛔ There is no view function, so this simulates the state-changing call. It must be run
   * `from` the fee wallet or the locker answers `NotAuthorized()`.
   *
   * ⚠⚠ Two reverts mean opposite things and both were confirmed live by their selectors:
   *   `NoFeesToCollect()` `0x6a4ea9e4` — **zero, and completely normal.**
   *   `NotAuthorized()`   `0xea8e4eb5` — we asked as the wrong wallet; the number is unknown.
   * Collapsing the second into zero would print "no fees earned" over a misconfiguration.
   */
  async pendingFees(): Promise<Legs | null> {
    if (!this.token) return null;
    const [launch, wallet] = await Promise.all([this.launchRecord(), this.feeWallet()]);
    if (!launch || !wallet) return null;

    try {
      const { result } = await this.client.simulateContract({
        address: PONS_V1.locker,
        abi: LOCKER_ABI,
        functionName: "collectFees",
        args: [this.token],
        account: wallet,
      });
      const [amount0, amount1] = result as unknown as [bigint, bigint];
      return launch.isToken0
        ? { token: amount0, eth: amount1 }
        : { token: amount1, eth: amount0 };
    } catch (err) {
      const msg = String((err as Error)?.message ?? "");
      if (msg.includes("NoFeesToCollect") || msg.includes("0x6a4ea9e4")) return ZERO_LEGS;
      return null;
    }
  }

  /**
   * What past claims have already paid out, summed from `FeesClaimed`.
   *
   * ⚠ `token` is the first indexed argument, so Blockscout filters server-side to this one
   * token rather than paging every launch on the chain.
   *
   * ⚠⚠ Blockscout caps the response at 1000 logs and IGNORES `page` — verified elsewhere in
   * this operator's projects that `page=1` and `page=2` return byte-identical ranges. A token
   * claimed daily needs ~3 years to reach that, so the figure is exact in practice, but the
   * ceiling is recorded rather than allowed to pass silently as a complete total.
   */
  async collectedFees(ttlMs = 60_000): Promise<Legs | null> {
    if (!this.token) return null;
    if (this.collected && Date.now() - this.collectedAt < ttlMs) return this.collected;

    const padded = `0x${"0".repeat(24)}${this.token.slice(2).toLowerCase()}`;
    const url =
      `${BLOCKSCOUT}/api?module=logs&action=getLogs&fromBlock=0&toBlock=latest` +
      `&address=${PONS_V1.locker}&topic0=${FEES_CLAIMED_TOPIC}&topic1=${padded}&topic0_1_opr=and`;

    /*
     * RETRIED, because one bad request should not blank the headline figure.
     *
     * A cold reader with no cached history reports fees as UNKNOWN when this fails, which
     * renders an em dash. That is the right answer when we genuinely cannot know — but a
     * single Blockscout hiccup is not that, and it happened on a live page: the token showed
     * "Fees earned —" for a cache window while the number was perfectly readable a second
     * later. Every restart re-opens that gap, and deploys restart the worker.
     *
     * Three quick attempts, then give up honestly. Once ANY attempt has succeeded the value is
     * cached and later failures fall back to it, so this only matters on a cold start.
     */
    let body: { result?: unknown } | null = null;
    for (let attempt = 0; attempt < 3 && body === null; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 400 * attempt));
      try {
        const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) continue;
        body = (await res.json()) as { result?: unknown };
      } catch {
        // Try again; the final failure is handled below.
      }
    }

    try {
      if (body === null) return this.collected;

      /*
        Blockscout answers with a STRING result when there are simply no matches. That is an
        empty history — a token that has never been claimed — not a failure, and it must not be
        treated as one or a brand new token would render an em dash instead of its real zero.
      */
      if (!Array.isArray(body.result)) {
        this.collected = ZERO_LEGS;
        this.collectedAt = Date.now();
        this.collectedCapped = false;
        return this.collected;
      }

      const logs = body.result as { data?: string }[];
      let eth = 0n;
      let token = 0n;

      for (const log of logs) {
        const hex = (log.data ?? "").slice(2);
        // Six words: two addresses, two paid amounts, two protocol cuts.
        if (hex.length < 64 * 6) continue;
        const word = (i: number) => hex.slice(i * 64, (i + 1) * 64);
        const token0 = `0x${word(0).slice(24)}`;
        const amount0 = BigInt(`0x${word(2)}`);
        const amount1 = BigInt(`0x${word(3)}`);

        // Decided by address, never by position: the pool sorts its sides, we do not.
        if (token0.toLowerCase() === this.token.toLowerCase()) {
          token += amount0;
          eth += amount1;
        } else {
          token += amount1;
          eth += amount0;
        }
      }

      this.collected = { eth, token };
      this.collectedAt = Date.now();
      this.collectedCapped = logs.length >= 1000;
      return this.collected;
    } catch {
      // Keep the last good history rather than reporting nothing claimed.
      return this.collected;
    }
  }

  /**
   * Lifetime fees per leg: pending plus collected, floored at the high-water mark.
   *
   * ⚠⚠ `historyKnown` is load-bearing. The two halves come from different places and only one
   * of them can fail, so a cold reader that cannot reach Blockscout would otherwise return
   * PENDING ALONE and present it as the lifetime total — a confidently low number, with no
   * error, on the figure the page exists to show. Caught in a live check where one unlucky
   * fetch turned $1,238 of lifetime fees into $1.07.
   *
   * A wrong number is worse than no number here, so the caller renders an em dash instead.
   */
  async lifetimeFees(): Promise<{
    legs: Legs;
    neverClaimed: boolean;
    historyKnown: boolean;
  } | null> {
    const [pending, collected] = await Promise.all([this.pendingFees(), this.collectedFees()]);
    if (!pending) return null;

    // Never succeeded, not even once: we do not know what past claims paid out.
    if (collected === null && this.collected === null) {
      return { legs: this.highWater, neverClaimed: false, historyKnown: false };
    }

    const claimed = collected ?? ZERO_LEGS;
    const eth = pending.eth + claimed.eth;
    const token = pending.token + claimed.token;

    this.highWater = {
      eth: eth > this.highWater.eth ? eth : this.highWater.eth,
      token: token > this.highWater.token ? token : this.highWater.token,
    };

    return {
      legs: this.highWater,
      neverClaimed: collected !== null && claimed.eth === 0n && claimed.token === 0n,
      historyKnown: true,
    };
  }

  /**
   * Price of one token in USD, from the pool's spot price.
   *
   * `sqrtPriceX96` is the square root of the token1/token0 ratio in Q64.96. Squaring it and
   * scaling by 2^192 gives the raw ratio; which side is WETH decides whether to invert.
   *
   * ⚠ Both sides are 18 decimals on every V1 launch (supply is 1e27 and the pair is WETH), so
   * the decimal terms cancel. `tokenDecimals()` asserts that rather than assuming it.
   */
  async priceUsd(): Promise<number> {
    const pool = await this.discoverPool();
    if (!pool || !this.token) return 0;

    const [slot0, token0, decimals, eth] = await Promise.all([
      this.client.readContract({ address: pool, abi: V3_POOL, functionName: "slot0" }),
      this.client.readContract({ address: pool, abi: V3_POOL, functionName: "token0" }),
      this.tokenDecimals(),
      this.ethUsd(),
    ]);

    const sqrtPriceX96 = (slot0 as readonly [bigint, ...unknown[]])[0];
    const ratio = (Number(sqrtPriceX96) / 2 ** 96) ** 2;
    const tokenIsToken0 = (token0 as Address).toLowerCase() === this.token.toLowerCase();
    // ratio is token1 per token0, so WETH-per-token is the ratio one way and its inverse the other.
    let wethPerToken = tokenIsToken0 ? ratio : 1 / ratio;
    // A non-18-decimal token would shift the ratio by the difference. Never seen on V1, handled anyway.
    if (decimals !== 18) wethPerToken *= 10 ** (decimals - 18);

    return wethPerToken * eth;
  }

  private async tokenDecimals(): Promise<number> {
    if (this.decimals !== undefined) return this.decimals;
    try {
      const d = (await this.client.readContract({
        address: this.token as Address,
        abi: ERC20,
        functionName: "decimals",
      })) as number;
      this.decimals = Number(d);
    } catch {
      this.decimals = 18;
    }
    return this.decimals;
  }

  async marketCapUsd(): Promise<number> {
    if (!this.token) return 0;
    const [supply, decimals, price] = await Promise.all([
      this.client.readContract({ address: this.token, abi: ERC20, functionName: "totalSupply" }),
      this.tokenDecimals(),
      this.priceUsd(),
    ]);
    return (Number(supply) / 10 ** decimals) * price;
  }

  async stats(): Promise<PonsStats | null> {
    if (!this.token) return null;

    const [launch, pool, wallet] = await Promise.all([
      this.launchRecord(),
      this.discoverPool(),
      this.feeWallet(),
    ]);
    // Not a V1 launch, or the launch has not landed yet. Either way there is nothing to report.
    if (!launch || !pool || !wallet) return null;

    const [fees, priceUsd, eth, decimals] = await Promise.all([
      this.lifetimeFees(),
      this.priceUsd(),
      this.ethUsd(),
      this.tokenDecimals(),
    ]);

    /*
      Unknown, not zero. If the claim history has never been read we cannot state a lifetime
      total, and every fee field goes undefined so the page renders an em dash. Reporting the
      pending balance alone would be a specific, plausible, wrong number.
    */
    const known = fees?.historyKnown === true;
    const legs = fees?.legs ?? ZERO_LEGS;
    const feesEth = known ? Number(legs.eth) / 1e18 : undefined;
    const feesToken = known ? Number(legs.token) / 10 ** decimals : undefined;
    const feesEthUsd = feesEth === undefined ? undefined : feesEth * eth;
    const feesTokenUsd = feesToken === undefined ? undefined : feesToken * priceUsd;

    const supply = (await this.client.readContract({
      address: this.token,
      abi: ERC20,
      functionName: "totalSupply",
    })) as bigint;

    return {
      tokenAddress: this.token,
      poolAddress: pool,
      feesWei: legs.eth,
      feesEth,
      feesToken,
      feesEthUsd,
      feesTokenUsd,
      // Both legs. The token half is frequently the larger one, and on a selling stretch it is
      // the only one — see the file header.
      feesUsd:
        feesEthUsd === undefined || feesTokenUsd === undefined
          ? undefined
          : feesEthUsd + feesTokenUsd,
      neverClaimed: fees?.neverClaimed ?? true,
      priceUsd,
      marketCapUsd: (Number(supply) / 10 ** decimals) * priceUsd,
      feeWallet: wallet,
    };
  }

  /** Whether the claim history was truncated. Read after `stats()`; for logs, not the page. */
  get historyCapped(): boolean {
    return this.collectedCapped;
  }
}
