import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { decodeSolanaTx, assertTransactionIsSafeToSign, assertBuybackTransactionIsSafeToSign, assertPackPurchaseIsSafeToSign } from "./solana.ts";

/**
 * Transaction decoding, and the sell-back failure it caused.
 *
 * `signAndSend` did `Buffer.from(str, "base64")` unconditionally. deBridge's create-tx returns
 * the Solana-side transaction as 0x-prefixed HEX, and Buffer.from silently drops characters it
 * cannot decode instead of throwing, so the hex string became garbage of the wrong length and
 * deserialize died with "Reached end of buffer unexpectedly".
 *
 * That is the sell-back payout path, and it runs AFTER the card has been sold to CC. Every
 * sell-back would have ended with the card gone and the seller unpaid, deterministically.
 */
describe("decoding a serialised Solana transaction", () => {
  test("decodes the 0x-prefixed hex deBridge actually returns", () => {
    // Real shape: deBridge returned 1768 hex chars for an 883 byte transaction.
    const bytes = Buffer.from(Array.from({ length: 883 }, (_, i) => i % 256));
    const hex = `0x${bytes.toString("hex")}`;

    const decoded = decodeSolanaTx(hex);

    assert.equal(decoded.length, 883, "must recover the exact byte length");
    assert.ok(decoded.equals(bytes), "and the exact bytes");
  });

  test("the old base64 decode would have mangled it", () => {
    // Pins WHY this was silent: Buffer.from does not throw on invalid base64, it discards.
    const bytes = Buffer.from(Array.from({ length: 883 }, (_, i) => i % 256));
    const hex = `0x${bytes.toString("hex")}`;

    const wrong = Buffer.from(hex, "base64");

    assert.notEqual(wrong.length, 883, "wrong length is the whole bug");
    assert.ok(wrong.length > 0, "and it fails silently rather than throwing");
  });

  test("still decodes genuine base64, which is what CC sends", () => {
    // CC's pack transactions really are base64. Fixing the bridge must not break the buy.
    const bytes = Buffer.from(Array.from({ length: 512 }, (_, i) => (i * 7) % 256));
    const b64 = bytes.toString("base64");

    const decoded = decodeSolanaTx(b64);

    assert.equal(decoded.length, 512);
    assert.ok(decoded.equals(bytes));
  });

  test("round-trips both encodings of the same transaction to the same bytes", () => {
    const bytes = Buffer.from(Array.from({ length: 700 }, (_, i) => (i * 13) % 256));

    const viaHex = decodeSolanaTx(`0x${bytes.toString("hex")}`);
    const viaB64 = decodeSolanaTx(bytes.toString("base64"));

    assert.ok(viaHex.equals(viaB64), "encoding must not change the transaction");
    assert.ok(viaHex.equals(bytes));
  });

  test("tolerates surrounding whitespace", () => {
    const bytes = Buffer.from([1, 2, 3, 4]);
    assert.ok(decodeSolanaTx(`  0x${bytes.toString("hex")}\n`).equals(bytes));
  });

  test("a short base64 string is not mistaken for hex", () => {
    // "deadbeef" is valid hex AND valid base64. Short strings stay base64, because a real
    // transaction is never that small and CC's payloads are base64.
    const decoded = decodeSolanaTx("deadbeef");
    assert.ok(decoded.equals(Buffer.from("deadbeef", "base64")));
  });
});

/**
 * What the worker will and will not sign.
 *
 * It signs blobs handed to it over HTTPS by Collector Crypt and deBridge, unattended, with a
 * key that custodies every card we hold. Nothing inspected them: a compromised or impersonated
 * upstream could return a transaction sweeping the USDC account and every card, and the worker
 * would sign it. TLS was the only control.
 */
describe("what the worker refuses to sign", () => {
  const ME = "CARD7cmGjygGCSkrbXdxBN8Zr9Zd1fN1mjZdvSLqHuaN";
  const MPL_CORE = "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d";

  // A minimal stand-in for a deserialized VersionedTransaction.
  const txWith = (programs: string[], feePayer = ME) => ({
    message: {
      staticAccountKeys: [feePayer, ...programs].map((k) => ({ toBase58: () => k })),
      compiledInstructions: programs.map((_, i) => ({ programIdIndex: i + 1 })),
    },
  }) as never;

  test("refuses a transaction touching MPL Core, the standard our cards use", () => {
    // This is the one that matters. Nothing we sign should ever move a custodied card, so a
    // transaction invoking MPL Core is precisely the transaction to refuse.
    assert.throws(
      () => assertTransactionIsSafeToSign(txWith([MPL_CORE]), ME),
      /not on the allowlist/,
    );
  });

  test("refuses to be a silent co-signer on somebody else's transaction", () => {
    assert.throws(
      () => assertTransactionIsSafeToSign(txWith(["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"], "SomeoneElse111"), ME),
      /fee payer/,
    );
  });

  test("accepts the programs a real CC pack purchase uses", () => {
    // Verified against a live generatePack response. The Memo program is load-bearing: CC
    // writes the order memo with it, and that memo IS our binding to the opened pack.
    assert.doesNotThrow(() =>
      assertTransactionIsSafeToSign(
        txWith([
          "ComputeBudget111111111111111111111111111111",
          "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
          "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
        ]),
        ME,
      ),
    );
  });

  test("an unknown program is refused rather than waved through", () => {
    assert.throws(
      () => assertTransactionIsSafeToSign(txWith(["Fake11111111111111111111111111111111111111"]), ME),
      /not on the allowlist/,
    );
  });
});

describe("the sell-back signing guard", () => {
  const US = "CARD7cmGjygGCSkrbXdxBN8Zr9Zd1fN1mjZdvSLqHuaN";
  const MINT = "9oiCY3XLDdfUzDGdorR5ibUUf6PdBiamF37XNJ9gttQG";
  const OTHER_MINT = "So11111111111111111111111111111111111111112";
  const MPL_CORE = "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d";
  const CC = "GachaNgyXTU3zFogQ8Z5jR2BLXs8215X2AtEH18VxJq3";
  const MEMO = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";

  /**
   * Shaped from a REAL Collector Crypt /buyback build, decoded on 21 Jul 2026: compute budget,
   * one MPL Core transfer, an ATA create, an SPL Token transfer of our proceeds, and a memo —
   * with CC's gacha authority as fee payer and our wallet as the second signer.
   */
  const buybackTx = (opts: { feePayer?: string; coreAccounts?: string[]; coreCount?: number } = {}) => {
    const { feePayer = CC, coreAccounts = [US, MINT], coreCount = 1 } = opts;
    const keys = [feePayer, MPL_CORE, MEMO, US, MINT, OTHER_MINT];
    const idx = (k: string) => keys.indexOf(k);
    const core = Array.from({ length: coreCount }, () => ({
      programIdIndex: idx(MPL_CORE),
      accountKeyIndexes: coreAccounts.map(idx),
    }));
    return {
      message: {
        staticAccountKeys: keys.map((k) => ({ toBase58: () => k })),
        compiledInstructions: [...core, { programIdIndex: idx(MEMO), accountKeyIndexes: [] }],
      },
    } as never;
  };

  test("accepts a real buyback: CC pays, one card moves, and it is OUR card", () => {
    assert.doesNotThrow(() => assertBuybackTransactionIsSafeToSign(buybackTx(), US, MINT));
  });

  /**
   * The attack the MPL Core ban was written to stop, and the reason this exception is safe:
   * CC builds the transaction, so without this check they could return one that moves a
   * DIFFERENT card of ours and we would sign it.
   */
  test("refuses a transaction that moves a different card of ours", () => {
    assert.throws(
      () => assertBuybackTransactionIsSafeToSign(buybackTx({ coreAccounts: [US, OTHER_MINT] }), US, MINT),
      /does not reference/,
    );
  });

  test("refuses more than one card instruction", () => {
    assert.throws(
      () => assertBuybackTransactionIsSafeToSign(buybackTx({ coreCount: 2 }), US, MINT),
      /exactly one MPL Core instruction/,
    );
  });

  test("refuses a fee payer that is neither us nor Collector Crypt", () => {
    assert.throws(
      () => assertBuybackTransactionIsSafeToSign(buybackTx({ feePayer: "Attacker111" }), US, MINT),
      /neither this wallet nor/,
    );
  });

  test("the GENERAL guard still refuses all of this, so the exception stays narrow", () => {
    // The pack-purchase path must keep refusing MPL Core and foreign fee payers outright.
    assert.throws(() => assertTransactionIsSafeToSign(buybackTx(), US), /fee payer/);
  });
});

/**
 * The PACK PURCHASE guard.
 *
 * Every fixture here is shaped from the real `generatePack` response decoded off Collector
 * Crypt's live API on 11 Aug 2026: fee payer `GachaNgy…VxJq3`, two required signers, and one
 * SPL Token `TransferChecked` of exactly 50000000 base units of USDC out of our own ATA.
 *
 * ⚠ The accept case is the easy half. What matters is that a transaction CC could author —
 * they now write the whole thing and pay for it — cannot take more than a pack costs, cannot
 * spend from another account of ours, and cannot smuggle a second transfer alongside the real
 * one. Those are the cases below.
 */
describe("what the worker will sign for a pack purchase", () => {
  const US = "CARD8pzBU12Jbx8TseaZaCSfMVVTNiuXsRv7hPQeFzkw";
  const CC = "GachaNgyXTU3zFogQ8Z5jR2BLXs8215X2AtEH18VxJq3";
  const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const OUR_ATA = "3UwjQ73CkqfcDgJwSw83GjZHLDWr3why3aQ3sLVV9mU9";
  const CC_DEST = "D9CEogjHA6CpS12F8St9zpSco7pQKJB5uR1RqDsuzQZk";
  const SPL = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
  const MEMO = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
  const CB = "ComputeBudget111111111111111111111111111111";
  const MPL_CORE = "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d";

  const PACK = 50_000_000n;
  const expect_ = { mint: USDC, ourTokenAccount: OUR_ATA, maxAmount: PACK };

  /** TransferChecked: [12][amount u64 LE][decimals]. */
  const transferData = (amount: bigint, disc = 12) => {
    const b = Buffer.alloc(10);
    b[0] = disc;
    b.writeBigUInt64LE(amount, 1);
    b[9] = 6;
    return b;
  };

  /**
   * Builds a transaction in the real shape. Keys are laid out signers-first, which is how
   * Solana orders them and how the guard reads `numRequiredSignatures`.
   */
  const tx = (o: {
    feePayer?: string;
    signers?: string[];
    amount?: bigint;
    source?: string;
    mint?: string;
    owner?: string;
    disc?: number;
    extraPrograms?: string[];
    twoTransfers?: boolean;
  } = {}) => {
    const feePayer = o.feePayer ?? CC;
    const signers = o.signers ?? [feePayer, US];
    const keys = [...signers, OUR_ATA, o.source ?? OUR_ATA, o.mint ?? USDC, CC_DEST, o.owner ?? US, CB, MEMO, SPL, ...(o.extraPrograms ?? [])];
    const idx = (k: string) => keys.indexOf(k);
    const transfer = {
      programIdIndex: idx(SPL),
      // source, mint, destination, owner
      accountKeyIndexes: [keys.indexOf(o.source ?? OUR_ATA), keys.indexOf(o.mint ?? USDC), idx(CC_DEST), keys.indexOf(o.owner ?? US)],
      data: transferData(o.amount ?? PACK, o.disc),
    };
    const ixs = [
      { programIdIndex: idx(CB), accountKeyIndexes: [], data: Buffer.from([2, 0, 0, 0, 0]) },
      { programIdIndex: idx(MEMO), accountKeyIndexes: [], data: Buffer.from("cc-memo") },
      transfer,
      ...(o.twoTransfers ? [transfer] : []),
      ...(o.extraPrograms ?? []).map((p) => ({ programIdIndex: idx(p), accountKeyIndexes: [], data: Buffer.alloc(0) })),
    ];
    return {
      message: {
        header: { numRequiredSignatures: signers.length },
        staticAccountKeys: keys.map((k) => ({ toBase58: () => k })),
        compiledInstructions: ixs,
      },
    } as never;
  };

  test("accepts the real thing: CC pays the fee, we sign, exactly one pack price moves", () => {
    assertPackPurchaseIsSafeToSign(tx(), US, expect_);
  });

  test("still accepts a transaction we pay for ourselves", () => {
    assertPackPurchaseIsSafeToSign(tx({ feePayer: US, signers: [US] }), US, expect_);
  });

  test("⭐ refuses a transfer for MORE than the pack price", () => {
    // The whole point. CC authors this transaction; without a cap they could name our balance.
    assert.throws(
      () => assertPackPurchaseIsSafeToSign(tx({ amount: PACK + 1n }), US, expect_),
      /more than the pack price/,
    );
    assert.throws(
      () => assertPackPurchaseIsSafeToSign(tx({ amount: 99_230_000n }), US, expect_),
      /more than the pack price/,
    );
  });

  test("refuses a zero-amount transfer", () => {
    assert.throws(() => assertPackPurchaseIsSafeToSign(tx({ amount: 0n }), US, expect_), /zero/);
  });

  test("refuses a SECOND transfer hidden behind the legitimate one", () => {
    assert.throws(
      () => assertPackPurchaseIsSafeToSign(tx({ twoTransfers: true }), US, expect_),
      /exactly one SPL Token instruction/,
    );
  });

  test("refuses spending from a different account of ours", () => {
    assert.throws(
      () => assertPackPurchaseIsSafeToSign(tx({ source: "SomeOtherAccountOfOurs1111111111111111111" }), US, expect_),
      /source account is/,
    );
  });

  test("refuses a different token", () => {
    assert.throws(
      () => assertPackPurchaseIsSafeToSign(tx({ mint: "So11111111111111111111111111111111111111112" }), US, expect_),
      /not the expected/,
    );
  });

  test("refuses plain Transfer, which does not pin the mint", () => {
    // Discriminator 3 is Transfer. Without the mint in the instruction, the decimals and
    // therefore the real value of `amount` cannot be checked.
    assert.throws(
      () => assertPackPurchaseIsSafeToSign(tx({ disc: 3 }), US, expect_),
      /not TransferChecked/,
    );
  });

  test("refuses a fee payer who is neither us nor Collector Crypt", () => {
    assert.throws(
      () => assertPackPurchaseIsSafeToSign(tx({ feePayer: "AttackerFeePayer111111111111111111111111111" }), US, expect_),
      /neither this wallet/,
    );
  });

  test("refuses a transaction we are not actually a signer on", () => {
    assert.throws(
      () => assertPackPurchaseIsSafeToSign(tx({ signers: [CC] }), US, expect_),
      /not a required signer/,
    );
  });

  test("refuses MPL Core, so no custodied card can ever move on this path", () => {
    assert.throws(
      () => assertPackPurchaseIsSafeToSign(tx({ extraPrograms: [MPL_CORE] }), US, expect_),
      /not on the allowlist/,
    );
  });
});
