import db from '../db/connection.js';

/**
 * Get prices for a printing by UUID
 */
export function getPrintingPrices(uuid) {
  const prices = db.all(
    `SELECT provider, price_type, price, updated_at
     FROM prices
     WHERE printing_uuid = ?
     ORDER BY provider, price_type`,
    [uuid]
  );

  // Format as object for easier access
  const formatted = {};
  for (const p of prices) {
    if (!formatted[p.provider]) {
      formatted[p.provider] = {};
    }
    formatted[p.provider][p.price_type] = p.price;
  }

  return formatted;
}

/**
 * Get deck total price
 */
export function getDeckPrice(deckId) {
  // TCGplayer first, honouring the finish the deck lists, then the other
  // dollar sources, then the same again at the normal price: a foil with no
  // foil price anywhere is worth something, not nothing. Every source is named
  // because `prices` also holds Cardmarket's, which are in euros.
  const priceOf = (provider, type) => `(SELECT price FROM prices
      WHERE printing_uuid = p.uuid AND provider = '${provider}' AND price_type = ${type} LIMIT 1)`;
  const priceSubquery = `COALESCE(
    ${priceOf('tcgplayer', "CASE WHEN dc.is_foil = 1 THEN 'foil' ELSE 'normal' END")},
    ${priceOf('manapool', "CASE WHEN dc.is_foil = 1 THEN 'nm_foil' ELSE 'nm_normal' END")},
    ${priceOf('cardkingdom', "CASE WHEN dc.is_foil = 1 THEN 'foil' ELSE 'normal' END")},
    ${priceOf('tcgplayer', "'normal'")},
    ${priceOf('manapool', "'nm_normal'")},
    ${priceOf('cardkingdom', "'normal'")},
    0
  )`;

  const result = db.get(
    `SELECT SUM((${priceSubquery}) * dc.quantity) as total_price
     FROM deck_cards dc
     JOIN printings p ON dc.printing_id = p.id
     WHERE dc.deck_id = ?`,
    [deckId]
  );

  // Get card-level pricing with card details
  const cardPrices = db.all(
    `SELECT
      dc.id as deck_card_id,
      dc.printing_id,
      p.uuid,
      c.name,
      p.image_url,
      dc.quantity,
      ${priceSubquery} as unit_price
     FROM deck_cards dc
     JOIN printings p ON dc.printing_id = p.id
     JOIN cards c ON p.card_id = c.id
     WHERE dc.deck_id = ?
     ORDER BY unit_price DESC`,
    [deckId]
  );

  // Find most expensive card
  const mostExpensive = cardPrices.length > 0 ? cardPrices[0] : null;

  // Create a map of deck_card_id to price for quick lookup
  const cardPriceMap = {};
  cardPrices.forEach(card => {
    cardPriceMap[card.deck_card_id] = card.unit_price;
  });

  return {
    total: result?.total_price || 0,
    provider: 'market',
    currency: 'USD',
    mostExpensive: mostExpensive ? {
      name: mostExpensive.name,
      price: mostExpensive.unit_price,
      imageUrl: mostExpensive.image_url
    } : null,
    cardPrices: cardPriceMap
  };
}

/**
 * Get prices for multiple printings
 */
export function getBulkPrices(uuids) {
  if (!uuids || uuids.length === 0) return {};

  const placeholders = uuids.map(() => '?').join(',');
  const prices = db.all(
    `SELECT printing_uuid, provider, price_type, price
     FROM prices
     WHERE printing_uuid IN (${placeholders})`,
    uuids
  );

  // Group by UUID
  const grouped = {};
  for (const p of prices) {
    if (!grouped[p.printing_uuid]) {
      grouped[p.printing_uuid] = {};
    }
    if (!grouped[p.printing_uuid][p.provider]) {
      grouped[p.printing_uuid][p.provider] = {};
    }
    grouped[p.printing_uuid][p.provider][p.price_type] = p.price;
  }

  return grouped;
}
