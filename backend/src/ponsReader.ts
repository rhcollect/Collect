/**
 * Picks the Pons generation a token was launched through, and reads it.
 *
 * The site has one token at a time and one variable naming it. This asks each factory which one
 * has a record and delegates to the matching reader.
 *
 * ## ⭐ Why detection rather than a second environment variable
 *
 * The obvious alternative is `PONS_V2_TOKEN_ADDRESS` beside `PONS_TOKEN_ADDRESS`, and this
 * project has already been burned by exactly that shape. There used to be a `POOLS_TOKEN_ADDRESS`
 * as well, and whichever was set ALSO picked the reader — so a leftover line from a retired venue
 * silently outranked the live one and served a dead token's figures under a new launch, with no
 * error and nothing in the log. `config.ts` still carries the warning.
 *
 * The generation is not a preference. It is a fact about the token, it is written in the factory
 * that launched it, and asking is two RPC reads done once per process. A variable would let the
 * operator assert something false; a read cannot.
 *
 * ## ⚠ V2 is asked first
 *
 * Not arbitrary: V1 stopped accepting launches (`launchEnabled()` is false), so every token from
 * here on is V2 and the first question should be the likely answer. A token cannot exist in both
 * factories, so the order changes latency, never the result.
 *
 * ## ⚠⚠ An unlaunched address is not an error
 *
 * Neither factory having a record means the CA has not launched yet — the normal state between
 * pre-loading an address and the launch landing. `stats()` returns null, `/token/stats` answers
 * `live:false`, and the page shows `CA: TBA`. It re-detects on the next call rather than caching
 * the absence, so the page lights up by itself when the launch lands.
 */
import type { PublicClient } from "viem";
import type { Config } from "./config.ts";
import { PonsV1Reader, type PonsStats } from "./ponsV1.ts";
import { PonsV2Reader, type V2Stats, type FeeStore } from "./ponsV2.ts";

/** What `/token/stats` serves, from either generation. */
export type AnyPonsStats = (PonsStats & { generation: "v1"; phase: "pool" }) | V2Stats;

export class PonsReader {
  private readonly v1: PonsV1Reader;
  private readonly v2: PonsV2Reader;
  private readonly token: string | undefined;

  /** Cached once resolved. Immutable for a given token, so it never needs re-asking. */
  private generation: "v1" | "v2" | null = null;
  private announced = false;

  constructor(
    cfg: Config,
    ethUsd: () => Promise<number>,
    deps: { client?: PublicClient; store?: FeeStore } = {},
  ) {
    this.v1 = new PonsV1Reader(cfg, ethUsd, deps);
    this.v2 = new PonsV2Reader(cfg, ethUsd, deps);
    this.token = cfg.token?.address;
  }

  get configured(): boolean {
    return Boolean(this.token);
  }

  /** Which generation this token came from, or null while it has not launched. */
  async detect(): Promise<"v1" | "v2" | null> {
    if (!this.token) return null;
    if (this.generation) return this.generation;

    if (await this.v2.launchRecord()) this.generation = "v2";
    else if (await this.v1.launchRecord()) this.generation = "v1";

    if (this.generation && !this.announced) {
      this.announced = true;
      console.log(`[pons] ${this.token} is a Pons ${this.generation.toUpperCase()} launch.`);
    }
    return this.generation;
  }

  async stats(): Promise<AnyPonsStats | null> {
    const generation = await this.detect();
    if (!generation) return null;

    if (generation === "v2") return this.v2.stats();

    const stats = await this.v1.stats();
    if (!stats) return null;
    /*
      V1 has no phases — it is a real Uniswap v3 pool from the moment of launch. Reporting 'pool'
      rather than null keeps the field meaningful for every token, so a consumer never has to
      special-case a generation to read it.
    */
    return { ...stats, generation: "v1", phase: "pool" };
  }

  /**
   * Whether V1's claim history was truncated. Read after `stats()`; for logs, not the page.
   *
   * Always false on V2, which has no claim history to truncate — see ponsV2.ts's header for why
   * its lifetime figure is built differently.
   */
  get historyCapped(): boolean {
    return this.generation === "v1" ? this.v1.historyCapped : false;
  }
}
