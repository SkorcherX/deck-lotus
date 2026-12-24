/**
 * Two opinions on what a card is worth: TCGplayer's market price (via
 * MTGJSON) and Mana Pool's own feed. Import-free, so the import script, the
 * server and the browser all read the same rule.
 */

/** How far apart the two may be before neither should be taken alone. */
export const DISAGREE_RATIO = 1.5;

/** Gaps smaller than this are bulk-card noise: $0.05 against $0.15 is 3×. */
export const DISAGREE_MIN_GAP = 1;

/**
 * Mana Pool's side of the comparison. The cheapest Near Mint copy first —
 * TCGplayer's market price is mostly Near Mint sales, and Mana Pool's plain
 * "lowest" may be a Damaged copy. Its market figure only stands in when no
 * Near Mint copy is listed: on a thinly sold card it can be nonsense (a $55
 * foil Glimpse of Nature read $0.15).
 */
export function manaPoolReference({ nm, market } = {}) {
  if (nm > 0) return { price: nm, basis: 'nm' };
  if (market > 0) return { price: market, basis: 'market' };
  return null;
}

/** Null when either side has no price; otherwise the gap and whether to flag it. */
export function comparePrices(tcgplayer, manaPool) {
  const ref = manaPoolReference(manaPool);
  if (!(tcgplayer > 0) || !ref) return null;
  const ratio = Math.max(tcgplayer, ref.price) / Math.min(tcgplayer, ref.price);
  const gap = ref.price - tcgplayer;
  return {
    ...ref,
    gap,
    ratio,
    disagree: ratio >= DISAGREE_RATIO && Math.abs(gap) >= DISAGREE_MIN_GAP,
  };
}

/**
 * One MTGJSON price: a number, or an object of prices by date (newest wins).
 */
export function latestPrice(value) {
  if (!value) return null;
  if (typeof value === 'number') return value;
  if (typeof value !== 'object') return null;
  const newest = Object.keys(value).sort().pop();
  return newest ? value[newest] : null;
}

/**
 * A provider's `retail` block as the two finishes we store. Etched is its own
 * finish at MTGJSON, but a collection row only knows foil or not — so an
 * etched price answers for foil where there is no ordinary foil price.
 */
export function retailPrices(retail) {
  return {
    normal: latestPrice(retail?.normal),
    foil: latestPrice(retail?.foil) ?? latestPrice(retail?.etched),
  };
}
