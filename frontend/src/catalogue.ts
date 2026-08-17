/**
 * The catalogue: which Collector Crypt machines we offer, and how they are grouped.
 *
 * This file is the single source of truth for the shape of the shop. It exists because the
 * site used to sell four Pokemon machines out of a hardcoded array in client.ts, and every
 * part of the UI that needed to know "what is a machine, and what kind of card is in it"
 * either re-derived it from the id or assumed Pokemon. Opening the site up to Collector
 * Crypt's range made that untenable: we offer eighteen machines across five kinds of card,
 * and three different screens need to agree about them.
 *
 * It imports nothing. client.ts, App.tsx and HowItWorks.tsx all read from here, and
 * HowItWorks is imported by App, so anything with a dependency on those would cycle.
 *
 * THE $250 CEILING
 *
 * Nothing above $250 a pack is offered, by decision. Collector Crypt also runs a $1000
 * Pokemon, a $2500 Pokemon and a $1000 One Piece; they are deliberately absent, not
 * overlooked. The ceiling is enforced on chain as well as here: `maxPackPrice` on PackSale is
 * set to $250, and it is checked on EVERY buy, not only when a machine is configured. So the
 * contract refuses a pack over the ceiling even if this file and the enable script were both
 * wrong. Raising the ceiling is a deliberate owner transaction, which is the point.
 *
 * WHAT IS AUTHORITATIVE AND WHAT IS NOT
 *
 *   Authoritative here : which machines we list, their category, their display label.
 *   Authoritative at CC: price, odds, insured-value bands, buyback rate and stock.
 *
 * Never hardcode a number from the second group. Those move, and a stale price on the shelf
 * is a lie about what the wallet will be asked for. Note the interaction with the ceiling: if
 * CC raises a machine we sell above $250, `setMachine` starts reverting and that machine
 * cannot be re-synced until the ceiling moves. That is a deliberate stop, not a bug.
 *
 * A machine also has to be enabled on the PackSale contract before it can actually be
 * bought. Listing one here does not enable it; see contracts/enable-machines.sh. The backend
 * intersects this list with the on-chain enabled set, so a machine that is offered but not
 * yet enabled simply does not appear rather than offering a purchase that reverts.
 */

/**
 * One kind of card, by decision: graded Pokemon singles.
 *
 * Anime and Sealed went on 28 Jul 2026; One Piece and sports followed on 1 Aug. The shop is
 * Pokemon only, and stayed that way across the brief Gatching rename and back. The type is deliberately a single member rather than a wider union with
 * unused arms — a category that cannot appear should not be expressible, or every consumer
 * keeps carrying dead branches for a shelf that will never render them.
 *
 * ⚠ Those machines may still be ENABLED on the PackSale contract. Removing them here and from
 * the backend's list stops the shop offering them; it does not flip the on-chain flag.
 */
export type CategoryId = "pokemon";

export type Category = {
  id: CategoryId;
  /** Chip and heading text. */
  label: string;
};

/** One category, so the shelf renders no chips at all — see App.tsx. */
export const CATEGORIES: Category[] = [
  {
    id: "pokemon",
    label: "Pokemon",
  },
];

export const CATEGORY_BY_ID: Record<CategoryId, Category> = Object.fromEntries(
  CATEGORIES.map((c) => [c.id, c]),
) as Record<CategoryId, Category>;

type CatalogueEntry = {
  id: string;
  category: CategoryId;
  /**
   * Our label, not Collector Crypt's product name. Theirs is marketing and does not say
   * what the pack costs: "Grail Pokemon Gacha Pack" and "Elite Pokemon Gacha Pack" are the
   * $1000 and the $50 and nothing in either name tells you which. Ours is
   * "<what is in it> <what it costs>", which is what someone choosing between twenty one
   * of them actually needs.
   */
  label: string;
  /**
   * Sub-grouping inside a category. Introduced for the ten sports machines, where the sport
   * was the real choice. Always null now that the shop is Pokemon only; kept because the
   * grouping logic is still wired through the shelf and would have to be rebuilt to return.
   */
  group: string | null;
};

/**
 * Every public Collector Crypt machine, in shop order: category first (following
 * CATEGORIES), then cheapest to dearest inside it.
 *
 * Public is CC's own flag. Their non-public machines are private or partner-exclusive
 * pools, several of which are permanently out of stock, and offering one would be selling
 * something we cannot reliably open.
 */
export const CATALOGUE: CatalogueEntry[] = [
  // ---------------------------------------------------------------- Pokemon
  //
  // ⚠⚠ THIS ARRAY'S ORDER IS THE SHELF'S ORDER. `catalogueRank` ranks by position here and
  // client.ts sorts the machines by it, so it OVERRIDES whatever order the API returns —
  // price is only a tiebreaker. Sorting the API alone changes nothing on screen; that was
  // tried, and the shelf stayed exactly as it was.
  //
  // Keep it cheapest to dearest, as the docstring above promises. The entry price should be
  // the first thing a visitor sees, and App.tsx relies on the first machine in a category
  // being its cheapest when it moves the selection.
  { id: "pokemon_25", category: "pokemon", label: "Pokemon 25", group: null },
  { id: "pokemon_50", category: "pokemon", label: "Pokemon 50", group: null },
  // CC calls this one "Water Pack" and it is a Pokemon machine restricted to the water types.
  // Labelled "Pokemon 100" by decision: it is the $100 Pokemon tier as far as the shop is
  // concerned, and naming the restriction made it read as a side product rather than a rung
  // on the same ladder.
  { id: "water_100", category: "pokemon", label: "Pokemon 100", group: null },
  { id: "pokemon_250", category: "pokemon", label: "Pokemon 250", group: null },
];

const BY_ID = new Map(CATALOGUE.map((e) => [e.id, e]));

/** Machine ids we offer, in shop order. */
export const OFFERED: string[] = CATALOGUE.map((e) => e.id);

/** Position in CATALOGUE, for sorting a list that arrived in some other order. */
const ORDER = new Map(CATALOGUE.map((e, i) => [e.id, i]));

export const catalogueRank = (id: string): number => ORDER.get(id) ?? Number.MAX_SAFE_INTEGER;

/**
 * A machine's category. Only one exists, so this is total.
 *
 * It used to derive a category from the id prefix and fall back to "sports" for anything
 * unrecognised. With sports gone that fallback returned a category absent from CATEGORIES, so
 * `CATEGORY_BY_ID[categoryOf(id)]` would have been undefined and the shelf would have rendered
 * a chip with no label for any machine not in this file.
 */
export function categoryOf(_id: string): CategoryId {
  return "pokemon";
}

/** Sub-group inside a category, or null when the category is the whole answer. */
export function groupOf(id: string): string | null {
  return BY_ID.get(id)?.group ?? null;
}

/**
 * Display label for a machine.
 *
 * Unknown ids are humanised from the id rather than shown raw, because the alternative is a
 * shelf that reads "hockey_100" the day CC adds hockey.
 */
export function machineLabel(id: string): string {
  const known = BY_ID.get(id);
  if (known) return known.label;

  const [set, tier] = id.split("_");
  if (!set) return id;
  const name = set.charAt(0).toUpperCase() + set.slice(1);
  return tier ? `${name} ${tier}` : name;
}

/** Categories that actually have a machine on the shelf right now, in CATEGORIES order. */
export function categoriesPresent(ids: string[]): Category[] {
  const present = new Set(ids.map(categoryOf));
  return CATEGORIES.filter((c) => present.has(c.id));
}
