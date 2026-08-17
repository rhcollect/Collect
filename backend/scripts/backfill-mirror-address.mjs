#!/usr/bin/env node
/**
 * Fill in `cards.mirror_address` for rows that predate the column.
 *
 *   node scripts/backfill-mirror-address.mjs            # report only
 *   node scripts/backfill-mirror-address.mjs --apply
 *
 * WHY
 *
 * A mirror token id is only unique WITHIN a collection — every MirrorNFT numbers from 1. With
 * the column NULL, `cardByMirrorTokenId` cannot tell a live BNB token from a retired Robinhood
 * one, and it drives both the escrow watcher (which card to SELL) and the withdraw path (which
 * card to RELEASE).
 *
 * HOW A ROW IS ASSIGNED
 *
 * By the order it belongs to, which is unambiguous:
 *   - orders below the legacy offset are this deployment's  -> current MIRROR_NFT_ADDRESS
 *   - orders at or above it were archived from Robinhood    -> their retired collection
 *
 * The retired collections are recorded rather than left NULL so the rows still say something
 * true. NULL would also work for correctness — the scoped query excludes it either way — but a
 * value that names the contract is what makes the next person's audit possible.
 *
 * The split between the retired collections comes from the order id, and each archive run
 * claims its own band. See ARCHIVED below — that table is the whole mapping, and adding an era
 * means adding a row to it, not editing a chain of ternaries.
 *
 * ⚠ A band that is not listed is REFUSED, never assigned to the nearest one. The first version
 * of this read `oid >= 1_000_000 ? GRAILS : oid >= 900_000 ? CARDS_RH : CURRENT`, so when the
 * BNB orders were archived into 1100001+ on 6 Aug they landed in the `>= 1_000_000` branch and
 * would have been recorded as the retired Robinhood GRAILS collection. The scoped query would
 * still have excluded them — neither address is the current one — so nothing would have broken
 * loudly. It would just have written a false provenance into the one table that exists to make
 * provenance auditable.
 */
import { DatabaseSync } from "node:sqlite";

const APPLY = process.argv.includes("--apply");
const DB_PATH = process.env.DB_PATH ?? "/root/pwa-data/pwa.sqlite";

const CURRENT = (process.env.MIRROR_NFT_ADDRESS ?? "").trim();
if (!CURRENT) {
  console.error("MIRROR_NFT_ADDRESS is not set — refusing to guess which collection is current.");
  process.exit(1);
}
/**
 * Retired collections, by the id band their orders were archived into.
 *
 * Ordered high to low and matched on `oid >= from`, with an explicit `to` so a gap is a
 * refusal rather than a silent slide into the band below. Orders under the lowest `from`
 * belong to whatever this deployment currently serves.
 */
const ARCHIVED = [
  // 6 Aug 2026, moving back to Robinhood: the three BNB Chain orders.
  { from: 1_100_000, to: 1_199_999, address: "0xf3D8c90754cEB03c1925388b8311D724E93e0c1E", label: "BNB GRAILS" },
  // 31 Jul 2026, moving to BNB: the two oldest Robinhood orders.
  { from: 1_000_000, to: 1_099_999, address: "0xf059E7d7C4c57b982f266F5BF1063923E486DCda", label: "RH GRAILS" },
  // 31 Jul 2026, same run: orders 3..10 from the second Robinhood collection.
  { from: 900_000, to: 999_999, address: "0xB48f7440f07fD7a2AC2635a9F2564C54a8fB9008", label: "RH CARDS (retired)" },
];
const LOWEST_ARCHIVE = Math.min(...ARCHIVED.map((a) => a.from));

const db = new DatabaseSync(DB_PATH);

const rows = db
  .prepare(
    `SELECT c.solana_mint AS mint, c.order_id AS oid, c.owner_mirror_token_id AS tok,
            c.state, c.mirror_address AS addr
       FROM cards c
      WHERE c.owner_mirror_token_id IS NOT NULL
      ORDER BY c.order_id`,
  )
  .all();

/** The collection an order belongs to, or null when its band is not one we know. */
const assign = (oid) => {
  if (oid < LOWEST_ARCHIVE) return CURRENT;
  const band = ARCHIVED.find((a) => oid >= a.from && oid <= a.to);
  return band ? band.address : null;
};

console.log(`\n${DB_PATH}`);
console.log(`current collection: ${CURRENT}\n`);
let todo = 0;
const unknown = [];
for (const r of rows) {
  const want = assign(Number(r.oid));
  if (want === null) {
    unknown.push(Number(r.oid));
    console.log(
      `  order ${String(r.oid).padStart(7)}  token ${String(r.tok).padEnd(4)} ${String(r.state).padEnd(11)}` +
        `  ⚠ NO KNOWN COLLECTION for this id band`,
    );
    continue;
  }
  const already = (r.addr ?? "").toLowerCase() === want.toLowerCase();
  if (!already) todo += 1;
  console.log(
    `  order ${String(r.oid).padStart(7)}  token ${String(r.tok).padEnd(4)} ${String(r.state).padEnd(11)}` +
      ` -> ${want}${already ? "  (already set)" : ""}`,
  );
}
console.log(`\n  ${todo} row(s) to update`);

/*
 * Refuse rather than guess. An id in no known band means an archive ran that this table does
 * not describe, and the honest answer is to add the band — assigning it to the nearest
 * neighbour writes a provenance nobody checked.
 */
if (unknown.length) {
  console.error(`\n  ⚠ ${unknown.length} card(s) in an unmapped id band: ${unknown.join(", ")}`);
  console.error(`  Add the band to ARCHIVED before running this. Nothing was changed.\n`);
  process.exit(1);
}

if (!APPLY) {
  console.log("  DRY RUN. Re-run with --apply.\n");
  process.exit(0);
}
if (todo === 0) {
  console.log("  nothing to do.\n");
  process.exit(0);
}

db.exec("BEGIN");
try {
  for (const r of rows) {
    db.prepare(`UPDATE cards SET mirror_address = ? WHERE solana_mint = ?`).run(assign(Number(r.oid)), r.mint);
  }
  db.exec("COMMIT");
} catch (e) {
  db.exec("ROLLBACK");
  console.error("  FAILED, rolled back:", e.message);
  process.exit(1);
}

// The whole point: each token id must now resolve to exactly ONE card on the current collection.
const dupes = db
  .prepare(
    `SELECT owner_mirror_token_id AS tok, COUNT(*) AS n FROM cards
      WHERE owner_mirror_token_id IS NOT NULL AND LOWER(mirror_address) = LOWER(?)
      GROUP BY owner_mirror_token_id HAVING n > 1`,
  )
  .all(CURRENT);
console.log(`  ambiguous token ids on the current collection: ${dupes.length}`);
if (dupes.length) {
  console.error("  ⚠ STILL AMBIGUOUS:", JSON.stringify(dupes));
  process.exit(1);
}
console.log("  done.\n");
