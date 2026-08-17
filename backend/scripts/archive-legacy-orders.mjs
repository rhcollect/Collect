#!/usr/bin/env node
/**
 * Move orders belonging to a RETIRED deployment out of the id range the live PackSale uses.
 *
 *   node scripts/archive-legacy-orders.mjs --era bnb            # report only, changes nothing
 *   node scripts/archive-legacy-orders.mjs --era bnb --apply    # renumber, in one transaction
 *
 * WHY
 *
 * Every PackSale numbers its orders from 1. Redeploy — or move chain — and the new contract
 * starts at 1 again while the database still holds the old deployment's 1..N. The worker will
 * not process an order whose id already belongs to a different buyer: it stops, leaves the
 * payment in escrow, and refuses to advance its cursor.
 *
 *   ORDER ID COLLISION on 1: the database holds an order for 0x6952268b... but the chain
 *   reports 0xFDeb7143...  This order is NOT being processed.
 *
 * That guard is right and must stay. The first real BNB pack open hit it and the buyer was
 * refunded. This clears the ids so the next one does not.
 *
 * ⚠ THE ERA MUST BE NAMED, because this script has now been needed in BOTH directions.
 *
 * It was written on 31 Jul to archive the Robinhood orders out of the BNB contract's way, and
 * hardcoded `paid_wei IS NULL` — "created before the BNB migration, paid in USDG" — as its
 * selector. The 6 Aug move BACK to Robinhood inverts that completely: the rows to archive are
 * now the BNB ones, and `paid_wei IS NULL` selects precisely the orders that must be LEFT
 * ALONE. Run with the old selector and it would renumber ten live Robinhood orders while the
 * three BNB ones stayed sitting in the range the contract is about to reuse — the exact
 * collision this exists to prevent, made worse.
 *
 * So the era is a required argument with no default. There is no safe guess here.
 *
 *   --era bnb   archives orders paid in BNB   (paid_wei IS NOT NULL)
 *   --era rh    archives orders paid in USDG  (paid_wei IS NULL)
 *
 * WHY RENUMBER RATHER THAN DELETE
 *
 * These orders back cards that are minted on chain, with
 * `https://huntgrails.xyz/api/metadata/<order>/<mint>` written into their tokenURI immutably.
 * Deleting the rows breaks those tokens' name and image in every wallet and marketplace,
 * silently and permanently.
 *
 * The metadata route resolves a card by its MINT rather than its order id (see server.ts),
 * which is what makes renumbering safe: the mint is the cards table's primary key and never
 * moves. The `<order>` segment in those URLs is decorative.
 *
 * Idempotent: rows already at or above the offset are left alone, so re-running is a no-op.
 */
import { DatabaseSync } from "node:sqlite";

const ERAS = {
  // Paid in native BNB on BNB Chain. Every BNB order has a wei amount by construction.
  bnb: { label: "BNB", where: "o.paid_wei IS NOT NULL", cardsWhere: "paid_wei IS NOT NULL" },
  // Paid in USDG on Robinhood Chain. Pre-dates the paid_wei column entirely.
  rh: { label: "Robinhood", where: "o.paid_wei IS NULL", cardsWhere: "paid_wei IS NULL" },
};

const APPLY = process.argv.includes("--apply");
const eraArg = process.argv[process.argv.indexOf("--era") + 1];
const era = ERAS[eraArg];
if (!era) {
  console.error(`\n  --era is required and must be one of: ${Object.keys(ERAS).join(", ")}`);
  console.error(`  It names the era to ARCHIVE, not the one to keep. Read the header.\n`);
  process.exit(2);
}

const DB_PATH = process.env.DB_PATH ?? "/root/pwa-data/pwa.sqlite";

/*
 * The offset must not land on ids that already exist.
 *
 * 900_000 was used by the 31 Jul archive, so the retired Robinhood orders occupy 900001..900010
 * and the older GRAILS ones 1000001..1000002. Archiving BNB orders 1,2,3 at that same offset
 * would target 900001..900003 — three ids that are already taken — and the UPDATE would either
 * fail on the primary key or, with foreign keys off, silently fuse two eras' orders together.
 * So the offset is a parameter, and every target id is checked against the table before
 * anything is written.
 */
const OFFSET = Number(process.env.ARCHIVE_OFFSET ?? 1_100_000);

const db = new DatabaseSync(DB_PATH);

const legacy = db
  .prepare(
    `SELECT id, status, mirror_token_id,
            (SELECT COUNT(*) FROM cards c          WHERE c.order_id = o.id) AS cards,
            (SELECT COUNT(*) FROM treasury_events t WHERE t.order_id = o.id) AS tevents
       FROM orders o
      WHERE ${era.where} AND o.id < ${OFFSET}
      ORDER BY o.id`,
  )
  .all();

console.log(`\n${DB_PATH}`);
console.log(`archiving era: ${era.label}   offset: ${OFFSET}`);
console.log(`${era.label} orders below ${OFFSET}: ${legacy.length}\n`);
if (legacy.length === 0) {
  console.log("  nothing to do — the id range is already clear.\n");
  process.exit(0);
}
for (const r of legacy) {
  console.log(
    `  ${String(r.id).padStart(7)} -> ${String(Number(r.id) + OFFSET).padStart(7)}` +
      `  ${String(r.status).padEnd(9)} token ${String(r.mirror_token_id ?? "-").padEnd(4)}` +
      ` cards ${r.cards}  treasury ${r.tevents}`,
  );
}

/** No target id may already exist. Checked before anything is written, never after. */
const taken = [];
for (const r of legacy) {
  const to = Number(r.id) + OFFSET;
  if (db.prepare(`SELECT 1 FROM orders WHERE id = ?`).get(to)) taken.push(`${r.id} -> ${to}`);
}
if (taken.length) {
  console.error(`\n  ⚠ TARGET IDS ALREADY EXIST: ${taken.join(", ")}`);
  console.error(`  Choose a different ARCHIVE_OFFSET. Nothing was changed.\n`);
  process.exit(1);
}

/** Every card that must still resolve afterwards, captured BEFORE the change. */
const mintsBefore = db
  .prepare(
    `SELECT c.solana_mint AS mint, c.order_id AS oid FROM cards c
      WHERE c.order_id IN (SELECT id FROM orders WHERE ${era.cardsWhere} AND id < ${OFFSET})`,
  )
  .all();

if (!APPLY) {
  console.log(`\n  DRY RUN. Re-run with --apply to renumber.\n`);
  process.exit(0);
}

/*
 * Foreign keys OFF for the duration.
 *
 * cards.order_id and treasury_events.order_id both REFERENCE orders(id) with no ON UPDATE
 * clause, so renumbering a parent row would be rejected while its children still point at the
 * old id — and the children cannot be moved first for the same reason. Disabling the check
 * inside one transaction is the standard way through; the integrity check afterwards proves
 * nothing was left dangling.
 */
db.exec("PRAGMA foreign_keys = OFF");
db.exec("BEGIN");
try {
  const ids = legacy.map((r) => Number(r.id));
  for (const id of ids) {
    const to = id + OFFSET;
    db.prepare(`UPDATE cards           SET order_id = ? WHERE order_id = ?`).run(to, id);
    db.prepare(`UPDATE treasury_events SET order_id = ? WHERE order_id = ?`).run(to, id);
    db.prepare(`UPDATE orders          SET id       = ? WHERE id       = ?`).run(to, id);
  }
  db.exec("COMMIT");
} catch (err) {
  db.exec("ROLLBACK");
  db.exec("PRAGMA foreign_keys = ON");
  console.error("\n  FAILED, rolled back:", err.message, "\n");
  process.exit(1);
}
db.exec("PRAGMA foreign_keys = ON");

const violations = db.prepare("PRAGMA foreign_key_check").all();
console.log(`\n  renumbered ${legacy.length} order(s)`);
console.log(`  foreign key violations: ${violations.length}`);
if (violations.length) {
  console.error("  ⚠ DANGLING REFERENCES — investigate before serving traffic");
  console.error(JSON.stringify(violations, null, 2));
  process.exit(1);
}

// Every card must still be reachable by mint, which is how metadata resolves now.
let missing = 0;
for (const { mint } of mintsBefore) {
  const hit = db.prepare(`SELECT order_id FROM cards WHERE solana_mint = ?`).get(mint);
  if (!hit) {
    missing += 1;
    console.error(`  ⚠ card ${mint} is GONE`);
  }
}
console.log(`  cards still resolvable by mint: ${mintsBefore.length - missing}/${mintsBefore.length}`);
console.log(missing === 0 ? "\n  done. Order ids 1..N are free.\n" : "\n  ⚠ cards missing — do NOT serve traffic\n");
process.exit(missing === 0 ? 0 : 1);
