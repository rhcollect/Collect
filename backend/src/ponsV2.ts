/**
 * Reads a **Pons V2** launch: price, market cap and what the creator has earned.
 *
 * Sibling of {@link ./ponsV1.ts}. That one still exists and is still correct for the tokens
 * launched through V1 — this is not a replacement, it is the second generation. `ponsReader.ts`
 * picks between them by asking each factory which one has a record.
 *
 * ## ⛔ Why this had to exist at all
 *
 * **V1 stopped accepting launches.** `launchEnabled()` on the V1 factory reads `false` (verified
 * on chain 14 Aug 2026), so every new token goes out on V2. Without this file the site would
 * accept a V2 contract address, find no V1 launch record, and report `live:false` — a token page
 * quietly denying that its own token exists, with nothing in the log.
 *
 * ## ⚠⚠ V2 is not V1 with different addresses
 *
 * Four differences that each change what a number means:
 *
 * 1. **A launch has two lives.** It starts on a bonding curve and later *graduates* into a
 *    Uniswap **v4** pool. Price comes from a different place in each, so this file has two
 *    pricing paths and publishes which one it took as `phase`.
 * 2. ⚠ **Graduation is not automatic.** The curve reaching its threshold does not create the
 *    pool; somebody must call `createGraduatedPool`. A launch can sit fully funded and
 *    untradeable, so `phase` is read from the chain and never inferred from progress.
 * 3. **Fees are pull, into an escrow keyed by recipient.** Nothing accrues in a position and
 *    nothing is pushed. `balanceOf(recipient)` reads it without moving anything.
 * 4. 🔴 **There is no token leg.** V1 earned LP fees in *both* sides of the pair, so it paid part
 *    of the revenue in the launched token. V2 charges in the asset the launch is priced in and
 *    never in the token, so `feesToken` here is structurally zero rather than merely unread.
 *
 * ## ⚠⚠ The fee wallet must be dedicated
 *
 * Lifetime fees are `escrow pending + what the fee wallet already holds`, because the escrow
 * gives no claim history — the contract is unverified on Blockscout, so there is no event ABI to
 * sum, unlike V1's `FeesClaimed`. The consequence is stated plainly: **anything else sent to the
 * fee wallet is counted as fees.** Point `creatorFeeRecipient` at a wallet that does nothing
 * else. Lending it gas would be booked as revenue.
 */
import {
  createPublicClient,
  encodeAbiParameters,
  http,
  keccak256,
  parseAbi,
  parseAbiParameters,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import type { Config } from "./config.ts";

export const ZERO = "0x0000000000000000000000000000000000000000" as Address;

export const PONS_V2 = {
  /**
   * ⚠ The LIVE factory. Pons has moved this before, and the retired one still answers reads —
   * it just has no record of any recent launch, which reads as "not a Pons token".
   */
  factory: "0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e" as Address,
  /** Where creator fees accrue, keyed by recipient AND by asset. */
  feeEscrow: "0xd3AFEB2a57f70eF218Aa82451c51B2fb0416Ac9e" as Address,
  /** A launch priced in ether names the zero address as its pair token, not WETH. */
  nativePair: ZERO,
};

const FACTORY_ABI = parseAbi([
  "struct LaunchedToken { address token; address curve; address deployer; address creatorFeeRecipient; address pairToken; uint256 graduationThreshold; uint24 poolFee; int24 tickSpacing; uint16 creatorTaxBps; bool buybackEnabled; uint8 phase; uint256 sweptQuote; uint256 sweptTokens; uint256 sweptAt; bool exists; }",
  "function getLaunchedToken(address token) view returns (LaunchedToken)",
  "function memeHook() view returns (address)",
  "function poolManager() view returns (address)",
]);

/**
 * Somewhere durable to keep how much has been claimed. Two keys, deliberately tiny: this is a
 * running total and the last escrow reading it was derived from.
 */
export type FeeStore = {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
};

const CLAIMED_KEY = "pons_v2_claimed_wei";
const LAST_PENDING_KEY = "pons_v2_last_pending_wei";

const CURVE_ABI = parseAbi([
  "function graduated() view returns (bool)",
  "function getReserves() view returns (uint256 quoteReserve, uint256 tokenReserve)",
  "function realQuoteReserve() view returns (uint256)",
]);

/**
 * ⭐⭐ The escrow keys balances by recipient **and by asset**, and native ether has its own
 * function rather than being addressed as the zero token.
 *
 * 🔴 A launch priced in a stock accrues under `balanceOfToken` and is completely invisible to
 * `balanceOf`, which answers zero without erroring. That reads as "earned nothing" while the
 * money sits there.
 */
const ESCROW_ABI = parseAbi([
  "function balanceOf(address recipient) view returns (uint256)",
  "function balanceOfToken(address recipient, address token) view returns (uint256)",
]);

const ERC20_ABI = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
]);

const POOL_MANAGER_ABI = parseAbi([
  "function extsload(bytes32 startSlot, uint256 nSlots) view returns (bytes32[])",
]);

/**
 * `Pool.State` lives in `mapping(PoolId => Pool.State) _pools`, the seventh declared slot of
 * PoolManager. The same constant Uniswap's own StateLibrary uses — a property of the deployed
 * bytecode, not a guess.
 */
const POOLS_SLOT = 6n;

const Q96 = 1n << 96n;
const SCALE = 10n ** 30n;

export type V2Launch = {
  curve: Address;
  deployer: Address;
  /** Explicit on V2. No redirect-or-deployer guesswork, unlike V1. */
  creatorFeeRecipient: Address;
  /** Zero address means native ether. */
  pairToken: Address;
  graduationThreshold: bigint;
  poolFee: number;
  tickSpacing: number;
  creatorTaxBps: number;
  phase: number;
};

export type V2Stats = {
  generation: "v2";
  tokenAddress: Address;
  /** The curve while on the curve, the v4 pool id once graduated. */
  poolAddress: Address | Hex;
  /** Which pricing path produced these numbers. Published, never inferred by the caller. */
  phase: "curve" | "pool";
  feesWei: bigint;
  feesEth: number | undefined;
  feesUsd: number | undefined;
  /** Structurally zero on V2 — it charges in the pair asset, never in the token. */
  feesToken: number | undefined;
  feesEthUsd: number | undefined;
  feesTokenUsd: number | undefined;
  neverClaimed: boolean;
  priceUsd: number;
  marketCapUsd: number;
  feeWallet: Address;
  /** How far along the curve, 0..1. Null once graduated. */
  graduationProgress: number | null;
};

/** Price of token1 in token0, the Uniswap convention. Identical in v3 and v4. */
export function price1Per0(sqrtPriceX96: bigint): number {
  if (sqrtPriceX96 === 0n) return 0;
  return Number((sqrtPriceX96 * sqrtPriceX96 * SCALE) / (Q96 * Q96)) / Number(SCALE);
}

/** The v4 pool id for a key. Pons derives its pool the same way. */
export function poolIdFor(key: {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
}): Hex {
  return keccak256(
    encodeAbiParameters(parseAbiParameters("address,address,uint24,int24,address"), [
      key.currency0,
      key.currency1,
      key.fee,
      key.tickSpacing,
      key.hooks,
    ]),
  );
}

/** Formats a bigint of `decimals` precision as a Number. Display only. */
export function toNumber(value: bigint, decimals: number): number {
  if (decimals === 0) return Number(value);
  const base = 10n ** BigInt(decimals);
  return Number(value / base) + Number(value % base) / Number(base);
}

export class PonsV2Reader {
  private readonly client: PublicClient;
  private readonly token: Address | undefined;
  private readonly ethUsd: () => Promise<number>;

  /** Immutable after launch, so cached for the process's life once found. */
  private launch: V2Launch | null = null;
  private decimals: number | undefined;
  private supply: bigint | undefined;
  private hook: Address | undefined;
  private poolManager: Address | undefined;

  /**
   * The largest lifetime figure ever reported.
   *
   * ⚠ Lifetime fees cannot fall, but this sum has two halves that move in opposite directions at
   * a claim: pending drops to zero exactly as the wallet balance rises. If the two reads land
   * either side of that transaction the total dips, and the page would show fees going backwards.
   */
  private highWater = 0n;
  private readonly feeBaseline: bigint;
  private readonly store?: FeeStore;

  constructor(
    cfg: Config,
    ethUsd: () => Promise<number>,
    deps: { client?: PublicClient; store?: FeeStore } = {},
  ) {
    this.client =
      deps.client ?? (createPublicClient({ transport: http(cfg.rh.rpcUrl) }) as PublicClient);
    this.token = cfg.token?.address;
    this.store = deps.store;
    /* Captured at construction like `token`, so the reader keeps no reference to the whole
       config. Zero when unset, which is right for a never-used recipient. */
    this.feeBaseline = cfg.token?.feeBaselineWei ?? 0n;
    this.ethUsd = ethUsd;
  }

  get configured(): boolean {
    return Boolean(this.token);
  }

  /** The launch record. Absent means this token did not come out of Pons V2. */
  async launchRecord(): Promise<V2Launch | null> {
    if (!this.token) return null;
    if (this.launch) return this.launch;

    try {
      const rec = await this.client.readContract({
        address: PONS_V2.factory,
        abi: FACTORY_ABI,
        functionName: "getLaunchedToken",
        args: [this.token],
      });
      if (!rec.exists) return null;

      this.launch = {
        curve: rec.curve,
        deployer: rec.deployer,
        creatorFeeRecipient: rec.creatorFeeRecipient,
        pairToken: rec.pairToken,
        graduationThreshold: rec.graduationThreshold,
        poolFee: Number(rec.poolFee),
        tickSpacing: Number(rec.tickSpacing),
        creatorTaxBps: Number(rec.creatorTaxBps),
        phase: Number(rec.phase),
      };
      return this.launch;
    } catch {
      return null;
    }
  }

  /**
   * Where fees accrue.
   *
   * ⭐ Named outright in the launch record, so unlike V1 there is no redirect to resolve and no
   * silent fallback to the deployer.
   */
  async feeWallet(): Promise<Address | null> {
    const launch = await this.launchRecord();
    return launch?.creatorFeeRecipient ?? null;
  }

  /**
   * ⚠ Read from the chain, not derived from how full the curve is. A launch that has reached its
   * threshold is still on the curve until somebody calls `createGraduatedPool`, and treating
   * "ready" as "graduated" would price it out of a pool that does not exist yet.
   */
  private async graduated(launch: V2Launch): Promise<boolean> {
    try {
      return await this.client.readContract({
        address: launch.curve,
        abi: CURVE_ABI,
        functionName: "graduated",
      });
    } catch {
      return false;
    }
  }

  private async tokenFacts(): Promise<{ decimals: number; supply: bigint }> {
    if (this.decimals !== undefined && this.supply !== undefined) {
      return { decimals: this.decimals, supply: this.supply };
    }
    const [decimals, supply] = await Promise.all([
      this.client
        .readContract({ address: this.token!, abi: ERC20_ABI, functionName: "decimals" })
        .catch(() => 18),
      this.client
        .readContract({ address: this.token!, abi: ERC20_ABI, functionName: "totalSupply" })
        .catch(() => 0n),
    ]);
    this.decimals = Number(decimals);
    this.supply = supply as bigint;
    return { decimals: this.decimals, supply: this.supply };
  }

  /** Decimals of whatever the launch is priced in. Native ether is 18. */
  private async pairDecimals(launch: V2Launch): Promise<number> {
    if (launch.pairToken.toLowerCase() === ZERO.toLowerCase()) return 18;
    return Number(
      await this.client
        .readContract({ address: launch.pairToken, abi: ERC20_ABI, functionName: "decimals" })
        .catch(() => 18),
    );
  }

  /**
   * Price in the pair asset, taking whichever path the launch is actually in.
   *
   * The curve quotes against VIRTUAL reserves, so its marginal price is simply quote over token.
   * A graduated pool is read out of the v4 singleton's storage, because a v4 pool is not a
   * contract of its own.
   */
  private async priceInPair(
    launch: V2Launch,
  ): Promise<{ price: number; progress: number | null; graduated: boolean }> {
    const graduated = await this.graduated(launch);
    const [{ decimals }, pairDec] = await Promise.all([this.tokenFacts(), this.pairDecimals(launch)]);

    if (!graduated) {
      const [reserves, realQuote] = await Promise.all([
        this.client.readContract({
          address: launch.curve,
          abi: CURVE_ABI,
          functionName: "getReserves",
        }),
        this.client
          .readContract({ address: launch.curve, abi: CURVE_ABI, functionName: "realQuoteReserve" })
          .catch(() => 0n),
      ]);
      const quote = toNumber(reserves[0], pairDec);
      const tokens = toNumber(reserves[1], decimals);
      const real = toNumber(realQuote as bigint, pairDec);
      const threshold = toNumber(launch.graduationThreshold, pairDec);
      return {
        price: tokens > 0 ? quote / tokens : 0,
        // ⚠ Measured against the REAL reserve, not the virtual one the price uses.
        progress: threshold > 0 ? Math.min(1, real / threshold) : null,
        graduated: false,
      };
    }

    const { hook, poolManager } = await this.poolContext();
    if (!hook || !poolManager) return { price: 0, progress: null, graduated: true };

    // v4 sorts currencies by address, and native ether is the zero address, so it always sorts first.
    const [currency0, currency1] =
      launch.pairToken.toLowerCase() < this.token!.toLowerCase()
        ? [launch.pairToken, this.token!]
        : [this.token!, launch.pairToken];
    const tokenIsCurrency1 = currency1.toLowerCase() === this.token!.toLowerCase();

    const poolId = poolIdFor({
      currency0,
      currency1,
      fee: launch.poolFee,
      tickSpacing: launch.tickSpacing,
      hooks: hook,
    });

    const stateSlot = keccak256(
      encodeAbiParameters(parseAbiParameters("bytes32,uint256"), [poolId, POOLS_SLOT]),
    );
    const words = await this.client.readContract({
      address: poolManager,
      abi: POOL_MANAGER_ABI,
      functionName: "extsload",
      args: [stateSlot, 4n],
    });

    const sqrtPriceX96 = BigInt(words[0]!) & ((1n << 160n) - 1n);
    const p10 = price1Per0(sqrtPriceX96);
    const raw = tokenIsCurrency1 ? (p10 === 0 ? 0 : 1 / p10) : p10;

    /*
      ⚠ price1Per0 is a ratio of BASE UNITS. It only equals a ratio of whole tokens when both
      sides have the same decimals — true for an ether-paired launch, false for a stock-paired
      one, where it would be out by a factor of 10^(18-pairDecimals).
    */
    const scale = 10 ** (decimals - pairDec);
    return { price: raw * scale, progress: null, graduated: true };
  }

  private async poolContext(): Promise<{ hook?: Address; poolManager?: Address }> {
    if (this.hook && this.poolManager) return { hook: this.hook, poolManager: this.poolManager };
    try {
      const [hook, poolManager] = await Promise.all([
        this.client.readContract({
          address: PONS_V2.factory,
          abi: FACTORY_ABI,
          functionName: "memeHook",
        }),
        this.client.readContract({
          address: PONS_V2.factory,
          abi: FACTORY_ABI,
          functionName: "poolManager",
        }),
      ]);
      this.hook = hook;
      this.poolManager = poolManager;
      return { hook, poolManager };
    } catch {
      return {};
    }
  }

  /**
   * What the escrow is holding for the fee wallet right now, unclaimed.
   *
   * 🔴 Native and non-native are different functions. Asking the wrong one is not an error and
   * returns a confident zero.
   */
  async pendingFees(): Promise<bigint> {
    const launch = await this.launchRecord();
    if (!launch) return 0n;
    const native = launch.pairToken.toLowerCase() === ZERO.toLowerCase();
    return (await this.client
      .readContract(
        native
          ? {
              address: PONS_V2.feeEscrow,
              abi: ESCROW_ABI,
              functionName: "balanceOf",
              args: [launch.creatorFeeRecipient],
            }
          : {
              address: PONS_V2.feeEscrow,
              abi: ESCROW_ABI,
              functionName: "balanceOfToken",
              args: [launch.creatorFeeRecipient, launch.pairToken],
            },
      )
      .catch(() => 0n)) as bigint;
  }

  /**
   * What has already been claimed, accumulated by WATCHING THE ESCROW FALL.
   *
   * ⚠⚠ This used to be the fee wallet's own balance, as a proxy for "what was claimed" — the
   * escrow is unverified so there is no FeesClaimed event to sum. That proxy is only true
   * while the fee wallet does nothing else, and on this deployment the fee recipient is the
   * operational hot worker: it holds gas, spends it on every mint and refund, and gets topped
   * up. Its balance would have been reported as fee revenue, every top-up as new earnings, and
   * the high-water mark would have made each overstatement permanent.
   *
   * The escrow is immune to all of that. Only a claim moves it down, so a decrease between two
   * readings IS a claim, whatever the wallet is doing. Accumulating those decreases gives a
   * real claim history without an event and without trusting the wallet.
   *
   * ⚠ Claims made while this service is DOWN are missed, so the figure can understate. That is
   * the deliberate direction to fail in: understating fees is a smaller lie than counting the
   * operator's gas float as revenue, and the high-water mark cannot walk an overstatement back.
   *
   * Falls back to the old wallet proxy only when no store is wired (tests, the demo server).
   */
  async settledFees(): Promise<bigint> {
    const launch = await this.launchRecord();
    if (!launch) return 0n;

    if (!this.store) {
      const native = launch.pairToken.toLowerCase() === ZERO.toLowerCase();
      if (native) {
        return this.client.getBalance({ address: launch.creatorFeeRecipient }).catch(() => 0n);
      }
      return (await this.client
        .readContract({
          address: launch.pairToken,
          abi: ERC20_ABI,
          functionName: "balanceOf",
          args: [launch.creatorFeeRecipient],
        })
        .catch(() => 0n)) as bigint;
    }

    const pending = await this.pendingFees();
    const readBig = (k: string): bigint | undefined => {
      const raw = this.store!.get(k);
      if (raw === undefined) return undefined;
      try {
        return BigInt(raw);
      } catch {
        return undefined;
      }
    };

    let claimed = readBig(CLAIMED_KEY) ?? 0n;
    const last = readBig(LAST_PENDING_KEY);

    // A FALL is a claim. A rise is ordinary accrual and is already counted as pending.
    if (last !== undefined && pending < last) {
      claimed += last - pending;
      this.store.set(CLAIMED_KEY, claimed.toString());
    }
    this.store.set(LAST_PENDING_KEY, pending.toString());
    return claimed;
  }

  async stats(): Promise<V2Stats | null> {
    if (!this.token) return null;
    const launch = await this.launchRecord();
    if (!launch) return null;

    const [{ decimals, supply }, pairDec, pending, settled, ethUsd, priced] = await Promise.all([
      this.tokenFacts(),
      this.pairDecimals(launch),
      this.pendingFees(),
      this.settledFees(),
      this.ethUsd().catch(() => 0),
      this.priceInPair(launch),
    ]);

    /*
     * ⭐ Baseline subtracted BEFORE the high-water mark, not after.
     *
     * The escrow pools by RECIPIENT and never by launch, and the settled half is simply the
     * wallet's balance — so everything the recipient was already owed reads as this token's
     * earnings. The baseline is what it was owed at launch; the difference is what this token
     * actually made.
     *
     * ⚠ Order matters. High-water exists to stop the figure collapsing during a claim, when
     * pending drops to zero a moment before the wallet balance rises. Applying it to the raw
     * total would lock the pre-launch amount in permanently, and subtracting afterwards could
     * not undo that. Clamped at zero because a recipient can be drained below its baseline,
     * and a negative fee figure is worse than a zero.
     */
    const gross = pending + settled;
    const baseline = this.feeBaseline;
    const lifetime = gross > baseline ? gross - baseline : 0n;
    if (lifetime > this.highWater) this.highWater = lifetime;
    const feesWei = this.highWater;

    /*
      ⚠ Only an ether-priced launch can be valued with an ETH quote. A stock-paired one accrues
      in that stock, and multiplying it by the ETH price would invent a number. Undefined renders
      an em dash, which is the honest answer.
    */
    const native = launch.pairToken.toLowerCase() === ZERO.toLowerCase();
    const feesEth = native ? toNumber(feesWei, pairDec) : undefined;
    const feesEthUsd = feesEth === undefined ? undefined : feesEth * ethUsd;

    const priceUsd = priced.price * ethUsd;

    return {
      generation: "v2",
      tokenAddress: this.token,
      poolAddress: priced.graduated
        ? poolIdFor({
            currency0:
              launch.pairToken.toLowerCase() < this.token.toLowerCase()
                ? launch.pairToken
                : this.token,
            currency1:
              launch.pairToken.toLowerCase() < this.token.toLowerCase()
                ? this.token
                : launch.pairToken,
            fee: launch.poolFee,
            tickSpacing: launch.tickSpacing,
            hooks: (await this.poolContext()).hook ?? ZERO,
          })
        : launch.curve,
      phase: priced.graduated ? "pool" : "curve",
      feesWei,
      feesEth,
      feesUsd: feesEthUsd,
      // Not "unread" — V2 charges in the pair asset and never in the token.
      feesToken: 0,
      feesEthUsd,
      feesTokenUsd: 0,
      neverClaimed: settled === 0n,
      priceUsd,
      marketCapUsd: toNumber(supply, decimals) * priceUsd,
      feeWallet: launch.creatorFeeRecipient,
      graduationProgress: priced.progress,
    };
  }
}
