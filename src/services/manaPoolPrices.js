/**
 * Mana Pool's prices, stored beside MTGJSON's in `prices` as a second opinion.
 *
 * Their public `/prices/singles` feed (no credentials) is one row per in-stock
 * printing. Rows are stored under provider `manapool` with price types that
 * name what they are — `nm_normal`, `lp_foil`, `market_normal` — and never a
 * bare `normal` or `foil`. That is deliberate: a query that forgets to name a
 * provider asks for `normal`, and must not pick one of these up by accident.
 *
 * Takes the database as an argument because scripts/import-mtgjson.js runs it
 * in a child process on its own connection.
 */
const FEED_URL = process.env.MANAPOOL_SINGLES_URL || 'https://manapool.com/api/v1/prices/singles';
const BATCH = 1000;

const dollars = (cents) => (cents > 0 ? cents / 100 : null);

/** Every price one feed row states, as [price_type, dollars]. */
export function pricesFromRow(r) {
  return [
    ['nm_normal', dollars(r.price_cents_nm)],
    ['lp_normal', dollars(r.price_cents_lp_plus)],
    ['market_normal', dollars(r.price_market)],
    // Etched stands in for foil, as it does for the MTGJSON prices.
    ['nm_foil', dollars(r.price_cents_nm_foil) ?? dollars(r.price_cents_nm_etched)],
    ['lp_foil', dollars(r.price_cents_lp_plus_foil) ?? dollars(r.price_cents_lp_plus_etched)],
    ['market_foil', dollars(r.price_market_foil)],
  ].filter(([, price]) => price != null);
}

export async function fetchManaPoolRows() {
  const res = await fetch(FEED_URL, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(5 * 60 * 1000),
  });
  if (!res.ok) throw new Error(`Mana Pool price feed returned ${res.status}`);
  const body = await res.json();
  return Array.isArray(body) ? body : body.data || [];
}

/**
 * Store a feed, replacing yesterday's. A printing that sold out drops off the
 * feed, so its old rows go too — but only once new ones are in, so an empty or
 * failed download leaves the last good prices standing.
 */
export function storeManaPoolPrices(db, rows) {
  const uuidsFor = db.prepare(`SELECT uuid FROM printings WHERE scryfall_id = ?`);
  const insert = db.prepare(`
    INSERT OR REPLACE INTO prices (printing_uuid, provider, price_type, price, updated_at)
    VALUES (?, 'manapool', ?, ?, datetime('now'))
  `);
  const startedAt = db.prepare(`SELECT datetime('now') AS t`).get().t;

  let stored = 0;
  const storeBatch = db.transaction((batch) => {
    for (const row of batch) {
      const prices = pricesFromRow(row);
      if (!prices.length) continue;
      for (const id of new Set([row.scryfall_id, ...(row.scryfall_ids || [])])) {
        if (!id) continue;
        for (const { uuid } of uuidsFor.all(id)) {
          for (const [type, price] of prices) insert.run(uuid, type, price);
          stored++;
        }
      }
    }
  });
  // In batches, so the app's own writes are not locked out for the whole feed.
  for (let i = 0; i < rows.length; i += BATCH) storeBatch(rows.slice(i, i + BATCH));

  const dropped = stored
    ? db.prepare(`DELETE FROM prices WHERE provider = 'manapool' AND updated_at < ?`).run(startedAt).changes
    : 0;
  return { stored, dropped };
}
