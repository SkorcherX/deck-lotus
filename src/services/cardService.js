import db from '../db/connection.js';
import { getCardCollectionCounts } from './inventoryService.js';
import {
  normalizeForSearch,
  fuzzyPlan,
  rankFuzzyCandidates
} from '../utils/cardNameMatch.js';
import { recordInventoryChange } from './auditService.js';
import { colorFilterSql } from '../utils/colorFilter.js';
import { cardTextFilterSql } from '../utils/cardTextFilter.js';
import { COMMANDER_ELIGIBLE_SQL } from '../utils/commanderEligible.js';
import { normalizeCondition, REMOVAL_ORDER } from '../shared/conditions.js';

// Ceiling on how many near-miss candidates the edit-distance pass considers,
// per name table. Only reached when every chunk of the query is a common
// substring.
const FUZZY_CANDIDATE_CAP = 3000;

/**
 * Generate Scryfall CDN image URLs (no rate limits on *.scryfall.io domains)
 */
function generateImageUrls(uuid) {
  if (!uuid) return { image_url: null, large_image_url: null, art_crop_url: null };
  
  // Scryfall CDN URLs have no rate limits
  const baseUrl = `https://cards.scryfall.io`;
  const frontPath = `/front/${uuid[0]}/${uuid[1]}/${uuid}`;
  
  return {
    image_url: `${baseUrl}/normal${frontPath}.jpg`,
    large_image_url: `${baseUrl}/large${frontPath}.jpg`,
    art_crop_url: `${baseUrl}/art_crop${frontPath}.jpg`
  };
}

const SEARCH_COLUMNS = `
  c.id, c.name, c.mana_cost, c.cmc, c.colors, c.type_line, c.oracle_text,
  p.image_url,
  p.set_code,
  s.name as set_name,
  p.collector_number,
  p.rarity,
  p.uuid as sample_uuid
`;

/**
 * Card ids whose English or foreign name is within a typo's reach of the
 * query, best match first. Only worth running when the direct search found
 * nothing, since it scans a shortlist of both name tables.
 */
function fuzzyCardIds(normalizedQuery, limit) {
  const { tolerance, minLength, likePatterns } = fuzzyPlan(normalizedQuery);

  const englishFilter = likePatterns.map(() => 'c.name_normalized LIKE ?').join(' OR ');
  const foreignFilter = likePatterns.map(() => 'f.foreign_name_normalized LIKE ?').join(' OR ');

  const candidates = db.all(
    `SELECT c.id AS id, c.name_normalized AS text
       FROM cards c
      WHERE c.name_normalized IS NOT NULL
        AND LENGTH(c.name_normalized) >= ?
        AND (${englishFilter})
      LIMIT ?`,
    [minLength, ...likePatterns, FUZZY_CANDIDATE_CAP]
  );

  const foreignCandidates = db.all(
    `SELECT c.id AS id, f.foreign_name_normalized AS text
       FROM card_foreign_data f
       JOIN cards c ON c.name = f.card_name
      WHERE f.foreign_name_normalized IS NOT NULL
        AND LENGTH(f.foreign_name_normalized) >= ?
        AND (${foreignFilter})
      LIMIT ?`,
    [minLength, ...likePatterns, FUZZY_CANDIDATE_CAP]
  );

  return rankFuzzyCandidates(
    normalizedQuery,
    [...candidates, ...foreignCandidates],
    limit,
    tolerance
  );
}

/**
 * Search cards by name (autocomplete) - returns individual printings
 * Supports English and foreign names, plus second parts of split cards.
 *
 * Matching is on the normalized names, so punctuation and accents are
 * optional ("urzas tower", "epee du corps"). A query that matches nothing
 * outright falls back to an edit-distance pass, so a typo still finds the
 * card.
 */
export function searchCards(query, limit = 20, typeFilter = null, rarity = null) {
  if (!query || !query.trim()) {
    return [];
  }

  const normalized = normalizeForSearch(query);
  if (!normalized) {
    return [];
  }

  const prefix = `${normalized}%`;
  const infix = `%${normalized}%`;
  // Optional card-type filter (used by the price-watch type filter) must apply to the
  // whole name-match group, hence the parenthesised OR block below.
  const typeClause = typeFilter ? 'AND c.type_line LIKE ?' : '';
  // Rarity is the printing's, so a reprint shows only at the rarity asked for.
  const rarityClause = rarity ? 'AND p.rarity = ?' : '';

  // Placeholder order: 4 for match_priority CASE, 4 for the WHERE name group,
  // then [type filter], [rarity filter], then LIMIT.
  const params = [prefix, infix, prefix, infix, infix, infix, infix, infix];
  if (typeFilter) params.push(`%${typeFilter}%`);
  if (rarity) params.push(rarity);
  params.push(limit);

  let rows = db.all(
    `SELECT ${SEARCH_COLUMNS},
            CASE
              WHEN c.name_normalized LIKE ? THEN 0
              WHEN c.name LIKE '%//%' AND c.name_normalized LIKE ? THEN 1
              WHEN EXISTS(SELECT 1 FROM card_foreign_data f WHERE f.card_name = c.name AND f.foreign_name_normalized LIKE ?) THEN 2
              WHEN EXISTS(SELECT 1 FROM card_foreign_data f WHERE f.card_name = c.name AND f.foreign_name LIKE '%//%' AND f.foreign_name_normalized LIKE ?) THEN 3
              ELSE 4
            END as match_priority
     FROM cards c
     LEFT JOIN printings p ON p.card_id = c.id
     LEFT JOIN sets s ON p.set_code = s.code
     WHERE (
            c.name_normalized LIKE ?
         OR (c.name LIKE '%//%' AND c.name_normalized LIKE ?)
         OR EXISTS(SELECT 1 FROM card_foreign_data f WHERE f.card_name = c.name AND f.foreign_name_normalized LIKE ?)
         OR EXISTS(SELECT 1 FROM card_foreign_data f WHERE f.card_name = c.name AND f.foreign_name LIKE '%//%' AND f.foreign_name_normalized LIKE ?)
       ) ${typeClause} ${rarityClause}
     ORDER BY match_priority, c.name, p.set_code, p.collector_number
     LIMIT ?`,
    params
  );

  if (rows.length === 0) {
    // Nothing contains what they typed — assume a typo rather than a card
    // that does not exist.
    const ids = fuzzyCardIds(normalized, limit);

    if (ids.length > 0) {
      const placeholders = ids.map(() => '?').join(', ');
      // Preserve the ranking the fuzzy pass worked out.
      const rankCase = ids.map((_, index) => `WHEN ? THEN ${index}`).join(' ');
      const fuzzyParams = [...ids, ...ids];
      if (typeFilter) fuzzyParams.push(`%${typeFilter}%`);
      if (rarity) fuzzyParams.push(rarity);
      fuzzyParams.push(limit);

      rows = db.all(
        `SELECT ${SEARCH_COLUMNS},
                CASE c.id ${rankCase} ELSE ${ids.length} END as match_priority
         FROM cards c
         LEFT JOIN printings p ON p.card_id = c.id
         LEFT JOIN sets s ON p.set_code = s.code
         WHERE c.id IN (${placeholders}) ${typeClause} ${rarityClause}
         ORDER BY match_priority, c.name, p.set_code, p.collector_number
         LIMIT ?`,
        fuzzyParams
      );
    }
  }

  return rows.map(row => ({
    ...row,
    image_url: row.image_url,
    large_image_url: row.image_url ? row.image_url.replace('/normal/', '/large/') : null,
    art_crop_url: row.image_url ? row.image_url.replace('/normal/', '/art_crop/') : null
  }));
}

/**
 * Get card by ID with all printings and prices
 */
export function getCardById(cardId) {
  const card = db.get(
    `SELECT * FROM cards WHERE id = ?`,
    [cardId]
  );

  if (!card) {
    return null;
  }

  // Get all printings for this card with prices and set names
  // Order by lowest price first, so users see the cheapest available printing
  const printings = db.all(
    `SELECT p.*,
            s.name as set_name,
            (SELECT price FROM prices WHERE printing_uuid = p.uuid AND provider = 'tcgplayer' AND price_type = 'normal' LIMIT 1) as price_normal,
            (SELECT price FROM prices WHERE printing_uuid = p.uuid AND provider = 'tcgplayer' AND price_type = 'foil' LIMIT 1) as price_foil,
            (SELECT price FROM prices WHERE printing_uuid = p.uuid AND provider = 'manapool' AND price_type = 'nm_normal') as mp_nm_normal,
            (SELECT price FROM prices WHERE printing_uuid = p.uuid AND provider = 'manapool' AND price_type = 'nm_foil') as mp_nm_foil,
            (SELECT price FROM prices WHERE printing_uuid = p.uuid AND provider = 'manapool' AND price_type = 'market_normal') as mp_market_normal,
            (SELECT price FROM prices WHERE printing_uuid = p.uuid AND provider = 'manapool' AND price_type = 'market_foil') as mp_market_foil,
            (SELECT MAX(updated_at) FROM prices WHERE printing_uuid = p.uuid AND provider = 'tcgplayer') as price_updated_at,
            (SELECT MAX(updated_at) FROM prices WHERE printing_uuid = p.uuid AND provider = 'manapool') as mp_updated_at
     FROM printings p
     LEFT JOIN sets s ON p.set_code = s.code
     WHERE p.card_id = ?
     ORDER BY
       CASE
         WHEN (SELECT price FROM prices WHERE printing_uuid = p.uuid AND provider = 'tcgplayer' AND price_type = 'normal' LIMIT 1) IS NULL THEN 999999
         ELSE (SELECT price FROM prices WHERE printing_uuid = p.uuid AND provider = 'tcgplayer' AND price_type = 'normal' LIMIT 1)
       END ASC,
       p.set_code, p.collector_number`,
    [cardId]
  );

  // Get rulings for the first printing (rulings are the same across all printings of a card)
  const rulings = printings.length > 0 ? db.all(
    `SELECT date, text
     FROM rulings
     WHERE uuid = ?
     ORDER BY date DESC`,
    [printings[0].uuid]
  ) : [];

  // Get related cards
  const relatedCards = db.all(
    `SELECT related_name, relation_type
     FROM related_cards
     WHERE card_name = ?
     ORDER BY relation_type, related_name`,
    [card.name]
  );

  // Get foreign data
  const foreignData = db.all(
    `SELECT language, foreign_name, foreign_text, foreign_type, foreign_flavor_text
     FROM card_foreign_data
     WHERE card_name = ?
     ORDER BY language`,
    [card.name]
  );

  return {
    ...card,
    printings,
    rulings,
    relatedCards,
    foreignData,
  };
}

/**
 * Get card by name
 */
export function getCardByName(name) {
  const card = db.get(
    `SELECT * FROM cards WHERE name = ?`,
    [name]
  );

  if (!card) {
    return null;
  }

  // Get all printings
  const printings = db.all(
    `SELECT * FROM printings WHERE card_id = ? ORDER BY set_code, collector_number`,
    [card.id]
  );

  return {
    ...card,
    printings,
  };
}

/**
 * Get printings for a card
 */
export function getCardPrintings(cardId) {
  const printings = db.all(
    `SELECT p.*, c.name as card_name, s.name as set_name
     FROM printings p
     JOIN cards c ON p.card_id = c.id
     LEFT JOIN sets s ON p.set_code = s.code
     WHERE p.card_id = ?
     ORDER BY p.set_code, p.collector_number`,
    [cardId]
  );

  // Add different image sizes to each printing
  return printings.map(printing => ({
    ...printing,
    large_image_url: printing.image_url ? printing.image_url.replace('/normal/', '/large/') : null,
    art_crop_url: printing.image_url ? printing.image_url.replace('/normal/', '/art_crop/') : null
  }));
}

/**
 * Get printing by UUID
 */
export function getPrintingByUuid(uuid) {
  return db.get(
    `SELECT p.*, c.*
     FROM printings p
     JOIN cards c ON p.card_id = c.id
     WHERE p.uuid = ?`,
    [uuid]
  );
}

/**
 * Browse cards with filters, sorting, and pagination
 */
export function browseCards(filters = {}) {
  const {
    name,
    colors = [],
    type,
    rarities = [],
    sort = 'random',
    seed = null,
    sets = [],
    subtypes = [],
    cmcMin = null,
    cmcMax = null,
    colorMode = 'includes',
    text = '',
    ability = '',
    commander = 'all',
    onlyOwned = false,
    missingFromSet = null,
    userId = null,
    limit = 50,
    offset = 0
  } = filters;

  // Ensure colors, sets, and subtypes are arrays
  const colorsArray = Array.isArray(colors) ? colors : [];
  const setsArray = Array.isArray(sets) ? sets : [];
  const subtypesArray = Array.isArray(subtypes) ? subtypes : [];

  const raritiesArray = Array.isArray(rarities) ? rarities : [];

  const cardFilters = { sql: '', params: [] };
  const colorFilter = colorFilterSql(colorsArray, 'c', colorMode);
  if (colorFilter.clause) {
    cardFilters.sql += ` AND ${colorFilter.clause}`;
    cardFilters.params.push(...colorFilter.params);
  }
  const textFilter = cardTextFilterSql(text, ability ? [ability] : [], 'c');
  if (textFilter.clause) {
    cardFilters.sql += ` AND ${textFilter.clause}`;
    cardFilters.params.push(...textFilter.params);
  }
  if (commander === 'eligible') cardFilters.sql += ` AND ${COMMANDER_ELIGIBLE_SQL}`;

  console.log('Browse cards filters:', { name, colors: colorsArray, type, rarities: raritiesArray, sort, sets: setsArray, subtypes: subtypesArray, cmcMin, cmcMax, limit, offset });

  // Need LEFT JOIN for price sorting
  const needsPriceJoin = sort === 'price';
  const needsRarityJoin = raritiesArray && raritiesArray.length > 0;
  const needsSetJoin = (setsArray && setsArray.length > 0) || needsRarityJoin;
  const needsOwnedJoin = onlyOwned && userId;

  // "What am I missing from this set" — the same count set completion makes
  // on the Analytics page: a card is missing when the user owns no copy of a
  // printing *from that set*, whatever they hold from other sets. Anything
  // looser and the list would not add up to the progress bar's "X / Y".
  const missingSet = missingFromSet && userId ? String(missingFromSet) : null;
  const missingSql = missingSet
    ? ` AND EXISTS (SELECT 1 FROM printings ps WHERE ps.card_id = c.id AND ps.set_code = ?)
        AND NOT EXISTS (SELECT 1 FROM owned_printings op JOIN printings pm ON pm.id = op.printing_id
                         WHERE pm.card_id = c.id AND pm.set_code = ? AND op.user_id = ? AND op.quantity > 0)`
    : '';
  const missingParams = missingSet ? [missingSet, missingSet, userId] : [];

  // With one set in view, show that set's art rather than whichever printing
  // comes first — the point of looking at a set is to see its cards.
  const artSet = missingSet || (setsArray.length === 1 ? setsArray[0] : null);
  const artOrder = artSet ? `ORDER BY (p.set_code = ?) DESC, CAST(p.collector_number AS INTEGER)` : '';

  let sql = `SELECT DISTINCT c.id, c.name, c.mana_cost, c.cmc, c.colors, c.type_line, c.oracle_text,
             (SELECT p.image_url FROM printings p WHERE p.card_id = c.id AND p.image_url IS NOT NULL ${artOrder} LIMIT 1) as image_url`;

  // Add owned status to query
  if (userId) {
    sql += `,
             (SELECT CASE WHEN oc.id IS NOT NULL THEN 1 ELSE 0 END FROM owned_cards oc WHERE oc.user_id = ? AND oc.card_id = c.id LIMIT 1) as is_owned`;
  }

  if (needsPriceJoin) {
    // The cheapest printing, not the dearest.
    //
    // A card is not worth what its rarest printing goes for. Sorting on the
    // maximum put Flusterstorm above genuinely expensive cards on the strength
    // of the foil-only SOA 148 at ~$200, while the printing anybody would
    // actually buy is under $10 - the same mistake the scanner was making when
    // it quoted one printing's price for a card it had not pinned down.
    //
    // The minimum is also what the rest of the app already means by a card's
    // price: `cheapest_printing_id` in inventoryService and the MIN in
    // shoppingService both answer "what does it cost to get this card".
    sql += `,
             (SELECT MIN(pr.price) FROM printings p2
              JOIN prices pr ON p2.uuid = pr.printing_uuid
              WHERE p2.card_id = c.id AND pr.provider = 'tcgplayer' AND pr.price_type = 'normal'
             ) as card_price`;
  }

  sql += `
             FROM cards c`;

  if (needsSetJoin) {
    sql += ` LEFT JOIN printings p ON p.card_id = c.id`;
  }

  if (needsOwnedJoin) {
    sql += ` INNER JOIN owned_cards oc ON oc.card_id = c.id AND oc.user_id = ?`;
  }

  sql += `
             WHERE 1=1`;

  const params = [];
  if (artSet) params.push(artSet);

  // Add userId param if needed
  if (userId) {
    params.push(userId);
  }

  // Add it again for the owned join if needed
  if (needsOwnedJoin) {
    params.push(userId);
  }

  // Name filter
  if (name && name.trim()) {
    sql += ` AND c.name LIKE ?`;
    params.push(`%${name}%`);
  }

  // Colour, ability, rules text and commander filters — the same predicates
  // the Inventory page uses, so a filter means the same thing on both pages.
  // Built once and appended to the main and count queries alike.
  sql += cardFilters.sql;
  params.push(...cardFilters.params);

  // Type filter
  if (type && type.trim() && type !== 'all') {
    sql += ` AND c.type_line LIKE ?`;
    params.push(`%${type}%`);
  }

  // Rarity filter - cards that have printings with any of the selected rarities
  if (raritiesArray && raritiesArray.length > 0) {
    const placeholders = raritiesArray.map(() => '?').join(',');
    sql += ` AND LOWER(p.rarity) IN (${placeholders})`;
    params.push(...raritiesArray.map(r => r.toLowerCase()));
  }

  // Set filter - cards that have printings in any of the selected sets
  if (setsArray && setsArray.length > 0) {
    const placeholders = setsArray.map(() => '?').join(',');
    sql += ` AND p.set_code IN (${placeholders})`;
    params.push(...setsArray);
  }

  // Subtype filter - cards that have ANY of the selected subtypes
  if (subtypesArray && subtypesArray.length > 0) {
    sql += ` AND (`;
    const subtypeConditions = [];
    subtypesArray.forEach(subtype => {
      subtypeConditions.push(`c.subtypes LIKE ?`);
      params.push(`%${subtype}%`);
    });
    sql += subtypeConditions.join(' OR ');
    sql += `)`;
  }

  // CMC filter
  if (cmcMin !== null && cmcMin !== undefined) {
    sql += ` AND c.cmc >= ?`;
    params.push(cmcMin);
  }

  if (cmcMax !== null && cmcMax !== undefined) {
    sql += ` AND c.cmc <= ?`;
    params.push(cmcMax);
  }

  sql += missingSql;
  params.push(...missingParams);

  // Get total count for pagination - build count query from scratch
  let countSql = `SELECT COUNT(DISTINCT c.id) as total FROM cards c`;

  if (needsSetJoin) {
    countSql += ` LEFT JOIN printings p ON p.card_id = c.id`;
  }

  if (needsOwnedJoin) {
    countSql += ` INNER JOIN owned_cards oc ON oc.card_id = c.id AND oc.user_id = ?`;
  }

  countSql += ` WHERE 1=1`;
  const countParams = [];

  // Add userId for owned join if needed
  if (needsOwnedJoin) {
    countParams.push(userId);
  }

  if (name && name.trim()) {
    countSql += ` AND c.name LIKE ?`;
    countParams.push(`%${name}%`);
  }

  countSql += cardFilters.sql;
  countParams.push(...cardFilters.params);

  if (type && type.trim() && type !== 'all') {
    countSql += ` AND c.type_line LIKE ?`;
    countParams.push(`%${type}%`);
  }

  // Rarity filter for count query
  if (raritiesArray && raritiesArray.length > 0) {
    const placeholders = raritiesArray.map(() => '?').join(',');
    countSql += ` AND LOWER(p.rarity) IN (${placeholders})`;
    countParams.push(...raritiesArray.map(r => r.toLowerCase()));
  }

  if (setsArray && setsArray.length > 0) {
    const placeholders = setsArray.map(() => '?').join(',');
    countSql += ` AND p.set_code IN (${placeholders})`;
    countParams.push(...setsArray);
  }

  // Subtype filter for count query
  if (subtypesArray && subtypesArray.length > 0) {
    countSql += ` AND (`;
    const subtypeConditions = [];
    subtypesArray.forEach(subtype => {
      subtypeConditions.push(`c.subtypes LIKE ?`);
      countParams.push(`%${subtype}%`);
    });
    countSql += subtypeConditions.join(' OR ');
    countSql += `)`;
  }

  if (cmcMin !== null && cmcMin !== undefined) {
    countSql += ` AND c.cmc >= ?`;
    countParams.push(cmcMin);
  }

  if (cmcMax !== null && cmcMax !== undefined) {
    countSql += ` AND c.cmc <= ?`;
    countParams.push(cmcMax);
  }

  countSql += missingSql;
  countParams.push(...missingParams);

  const countResult = db.get(countSql, countParams);
  const total = countResult ? countResult.total : 0;

  console.log('Count SQL:', countSql);
  console.log('Count Params:', countParams);
  console.log('Total cards found:', total);

  // Sorting
  switch(sort) {
    case 'name':
      sql += ` ORDER BY c.name ASC`;
      break;
    case 'cmc':
      sql += ` ORDER BY c.cmc ASC, c.name ASC`;
      break;
    case 'color':
      sql += ` ORDER BY c.colors ASC, c.name ASC`;
      break;
    case 'price':
      // Unpriced cards last rather than wherever NULL happens to fall, the
      // same way the inventory sort spells it out.
      sql += ` ORDER BY card_price IS NULL, card_price DESC, c.name ASC`;
      break;
    case 'random':
    default:
      // A seeded shuffle holds still across pages, so paging (or endless
      // scroll) walks one order instead of reshuffling on every request.
      // Without a seed it is a fresh shuffle, as before.
      if (Number.isInteger(seed) && seed > 0) {
        sql += ` ORDER BY ((c.id * ?) % 1000003), c.id`;
        params.push(seed);
      } else {
        sql += ` ORDER BY RANDOM()`;
      }
      break;
  }

  // Pagination
  sql += ` LIMIT ? OFFSET ?`;
  params.push(limit, offset);

  console.log('Main SQL:', sql);
  console.log('Main Params:', params);

  const cards = db.all(sql, params);
  console.log('Cards returned:', cards.length);

  // Add image URL variations
  const cardsWithImages = cards.map(card => ({
    ...card,
    large_image_url: card.image_url ? card.image_url.replace('/normal/', '/large/') : null,
    art_crop_url: card.image_url ? card.image_url.replace('/normal/', '/art_crop/') : null
  }));

  return {
    cards: cardsWithImages,
    total,
    page: Math.floor(offset / limit) + 1,
    totalPages: Math.ceil(total / limit),
    limit
  };
}

/**
 * Get random cards
 */
export function getRandomCards(count = 10) {
  return db.all(
    `SELECT c.*,
      (SELECT uuid FROM printings WHERE card_id = c.id LIMIT 1) as sample_uuid
     FROM cards c
     ORDER BY RANDOM()
     LIMIT ?`,
    [count]
  );
}

/**
 * Get card statistics
 */
export function getCardStats() {
  const stats = db.get(`
    SELECT
      (SELECT COUNT(*) FROM cards) as total_cards,
      (SELECT COUNT(*) FROM printings) as total_printings,
      (SELECT COUNT(DISTINCT set_code) FROM printings) as total_sets
  `);

  return stats;
}

/**
 * Get all unique subtypes from cards
 */
export function getAllSubtypes() {
  // Get all non-null subtypes
  const cards = db.all(
    `SELECT DISTINCT subtypes FROM cards WHERE subtypes IS NOT NULL AND subtypes != ''`
  );

  // Parse comma-separated subtypes and collect unique ones
  const subtypesSet = new Set();

  cards.forEach(card => {
    if (card.subtypes) {
      const subtypesList = card.subtypes.split(',').map(s => s.trim()).filter(s => s);
      subtypesList.forEach(subtype => subtypesSet.add(subtype));
    }
  });

  // Convert to array and sort alphabetically
  const subtypes = Array.from(subtypesSet).sort((a, b) => a.localeCompare(b));

  return subtypes;
}

/**
 * Toggle whether a user owns a card at all.
 *
 * The two directions are not mirror images, and pretending they were is what
 * made this dangerous. Adding is one copy of one printing. Removing is
 * *everything* — every printing, both finishes, whatever the quantities were.
 * On the browse grid this is a 32x32 icon rendered fifty times a page, so a
 * single mis-click used to delete sixteen copies of Mountain across five rows
 * and answer "Card removed from collection".
 *
 * So removal is now confirmed rather than assumed, and the check lives here
 * rather than in the click handler: an API caller can mis-click too, and the
 * property worth keeping is that *no single request* can throw away a
 * collection. Pass `confirmRemoveAll: true` to mean it.
 *
 * The exception is the state this toggle itself creates — one printing, one
 * copy, non-foil. Undoing a press you just made is not a bulk delete and
 * asking about it would train people to dismiss the question that matters.
 *
 * When confirmation is needed nothing is written, and the caller is told what
 * it would have cost: `requiresConfirmation`, with the row and copy counts to
 * put in front of the user.
 */
export function toggleCardOwnership(userId, cardId, context = {}) {
  const source = context.source || 'card_page';

  // Check if any printings are owned. Quantity and finish come along for the
  // ride so the audit log can say what the toggle actually threw away — "card
  // removed" is not enough to put four foils back.
  const ownedPrintings = db.all(
    `SELECT op.id, op.printing_id, op.quantity, op.is_foil, op.condition
     FROM owned_printings op
     JOIN printings p ON op.printing_id = p.id
     WHERE op.user_id = ? AND p.card_id = ?`,
    [userId, cardId]
  );

  // The deck builder's grey dot can mean "owned, but every copy is in another
  // deck", so its press adds a copy whether or not one is owned — of the
  // printing and finish the deck lists, when it names one.
  if (context.addOne) {
    const printingId = context.printingId != null
      && db.get(`SELECT 1 FROM printings WHERE id = ? AND card_id = ?`, [context.printingId, cardId])
      ? context.printingId
      : db.get(
        `SELECT id FROM printings WHERE card_id = ? ORDER BY set_code, collector_number LIMIT 1`,
        [cardId]
      )?.id;
    if (printingId == null) throw new Error('Card has no printings');

    addOwnedPrintingQuantity(userId, printingId, 1, context.isFoil === true, {
      source,
      actorUserId: context.actorUserId,
      condition: '',
      detail: { via: 'toggle_ownership' },
    });

    const copies = db.get(
      `SELECT COALESCE(SUM(op.quantity), 0) AS n FROM owned_printings op
         JOIN printings p ON op.printing_id = p.id
        WHERE op.user_id = ? AND p.card_id = ?`,
      [userId, cardId]
    ).n;
    return { owned: true, added: true, addedOne: true, copyCount: copies, message: 'Added one copy to collection' };
  }

  // A deck's dot is green for a borrowed card too. Asked to remove a copy when
  // none is owned, do nothing: falling through to the add below would put the
  // lender's card in a second collection.
  if (context.removeOne && ownedPrintings.length === 0) {
    return { owned: false, removed: false, nothingToRemove: true, copyCount: 0, message: 'No owned copy to remove' };
  }

  if (ownedPrintings.length > 0) {
    const copies = ownedPrintings.reduce((sum, row) => sum + row.quantity, 0);
    const foils = ownedPrintings.reduce((sum, row) => sum + (row.is_foil ? row.quantity : 0), 0);

    // One printing, one copy, no foil: exactly what a press of this button
    // adds, so a press that takes it away again is not a surprise.
    const undoingOwnPress = ownedPrintings.length === 1 && copies === 1 && foils === 0;

    // The deck builder's tick takes away one copy, never the lot. Other decks
    // may be holding the rest, and wiping them made every one of those decks
    // read as short. The copy comes off the printing and finish the deck
    // lists when one is owned, else a non-foil row, so the press removes the
    // copy most likely to be the one the user means.
    if (context.removeOne) {
      const preferred = context.printingId != null
        ? ownedPrintings.find(row => row.printing_id === context.printingId
            && (row.is_foil === 1) === (context.isFoil === true))
          || ownedPrintings.find(row => row.printing_id === context.printingId)
        : null;
      const target = preferred
        || ownedPrintings.find(row => !row.is_foil)
        || ownedPrintings[0];
      const isFoil = target.is_foil === 1;
      const total = ownedPrintingTotal(userId, target.printing_id, isFoil);

      setOwnedPrintingQuantity(userId, target.printing_id, total - 1, isFoil, {
        source,
        actorUserId: context.actorUserId,
      });

      if (copies === 1) {
        db.run(`DELETE FROM owned_cards WHERE user_id = ? AND card_id = ?`, [userId, cardId]);
      }

      return {
        owned: copies > 1,
        removed: true,
        removedOne: true,
        copyCount: copies - 1,
        message: 'Removed one copy from collection',
      };
    }

    if (!undoingOwnPress && !context.confirmRemoveAll) {
      return {
        owned: true,
        removed: false,
        requiresConfirmation: true,
        printingCount: ownedPrintings.length,
        copyCount: copies,
        foilCount: foils,
        message: `Removing this card would delete ${copies} cop${copies === 1 ? 'y' : 'ies'} `
          + `across ${ownedPrintings.length} printing${ownedPrintings.length === 1 ? '' : 's'}`,
      };
    }

    // Remove all owned printings for this card
    db.run(
      `DELETE FROM owned_printings
       WHERE user_id = ? AND printing_id IN (
         SELECT p.id FROM printings p WHERE p.card_id = ?
       )`,
      [userId, cardId]
    );
    // Also remove from owned_cards
    db.run(
      `DELETE FROM owned_cards WHERE user_id = ? AND card_id = ?`,
      [userId, cardId]
    );

    // One row per printing dropped, matching the shape every other inventory
    // change is logged in, so a filter on 'inventory.remove' catches these too.
    for (const owned of ownedPrintings) {
      recordInventoryChange({
        userId,
        actorUserId: context.actorUserId ?? userId,
        printingId: owned.printing_id,
        isFoil: owned.is_foil === 1,
        condition: owned.condition,
        before: owned.quantity,
        after: 0,
        source,
        detail: { via: 'toggle_ownership' },
      });
    }

    return {
      owned: false,
      removed: true,
      printingCount: ownedPrintings.length,
      copyCount: copies,
      message: 'Card removed from collection',
    };
  } else {
    // Add the first printing with quantity 1
    const firstPrinting = db.get(
      `SELECT id FROM printings WHERE card_id = ? ORDER BY set_code, collector_number LIMIT 1`,
      [cardId]
    );

    if (firstPrinting) {
      db.run(
        `INSERT INTO owned_printings (user_id, printing_id, quantity) VALUES (?, ?, 1)`,
        [userId, firstPrinting.id]
      );
      // Also add to owned_cards for backward compatibility
      db.run(
        `INSERT INTO owned_cards (user_id, card_id, quantity) VALUES (?, ?, 1)
         ON CONFLICT(user_id, card_id) DO UPDATE SET quantity = 1`,
        [userId, cardId]
      );

      recordInventoryChange({
        userId,
        actorUserId: context.actorUserId ?? userId,
        printingId: firstPrinting.id,
        isFoil: false,
        before: 0,
        after: 1,
        source,
        detail: { via: 'toggle_ownership' },
      });
    }
    return { owned: true, added: true, message: 'Card added to collection' };
  }
}

/**
 * Get all owned cards for a user
 */
export function getUserOwnedCards(userId) {
  return db.all(
    `SELECT oc.*, c.name, c.mana_cost, c.type_line,
            (SELECT p.image_url FROM printings p WHERE p.card_id = c.id LIMIT 1) as image_url
     FROM owned_cards oc
     JOIN cards c ON oc.card_id = c.id
     WHERE oc.user_id = ?
     ORDER BY c.name ASC`,
    [userId]
  );
}

/**
 * Check if a card is owned by a user
 */
export function getCardOwnershipStatus(userId, cardId) {
  const owned = db.get(
    `SELECT id, quantity FROM owned_cards WHERE user_id = ? AND card_id = ?`,
    [userId, cardId]
  );

  return {
    owned: !!owned,
    quantity: owned ? owned.quantity : 0
  };
}

/**
 * Get owned printings for a specific card
 */
export function getCardOwnedPrintings(userId, cardId) {
  return db.all(
    `SELECT op.*, p.set_code, p.collector_number, p.rarity, p.image_url,
            s.name as set_name
     FROM owned_printings op
     JOIN printings p ON op.printing_id = p.id
     LEFT JOIN sets s ON p.set_code = s.code
     WHERE op.user_id = ? AND p.card_id = ?
     ORDER BY p.set_code, p.collector_number, op.is_foil, op.condition`,
    [userId, cardId]
  );
}

/**
 * Add or update owned printing quantity
 * Also syncs with owned_cards table
 */
// Foil and non-foil copies of the same printing are tracked as separate rows,
// so isFoil is part of the identity of the row being set, not just an attribute.
//
// `context` says where the change came from, for the audit log. It is an
// explicit argument rather than ambient state because this function is the
// choke point every collection change goes through — quick-add, the card
// page, and both sides of an accepted trade — and the log is worth little if
// it cannot tell those apart. Callers that omit it are recorded as 'api'.
export function setOwnedPrintingQuantity(userId, printingId, quantity, isFoil = false, context = {}) {
  // Condition (src/shared/conditions.js) is optional and is part of the row's
  // key. A caller that names one — `context.condition`, `''` included — sets
  // that one row. A caller that does not, which is every path written before
  // conditions existed, sets the *total* across conditions: growth lands on
  // the unrecorded row, shrinkage comes out in REMOVAL_ORDER. That is what
  // keeps trades, loans and the quantity box behaving exactly as they did.
  if (context.condition === undefined) {
    return setOwnedPrintingTotal(userId, printingId, quantity, isFoil, context);
  }

  const foilFlag = isFoil ? 1 : 0;
  const condition = normalizeCondition(context.condition, { strict: true });
  // Get the card_id for this printing
  const printing = db.get(
    `SELECT card_id FROM printings WHERE id = ?`,
    [printingId]
  );

  if (!printing) {
    throw new Error('Printing not found');
  }

  const cardId = printing.card_id;

  // Read before anything moves: the audit row records what the quantity used
  // to be, which is the number you need when undoing a bad import by hand.
  const previous = db.get(
    `SELECT quantity FROM owned_printings
      WHERE user_id = ? AND printing_id = ? AND is_foil = ? AND condition = ?`,
    [userId, printingId, foilFlag, condition]
  )?.quantity || 0;

  assertExpected(previous, context);

  const logChange = (after) => recordInventoryChange({
    userId,
    actorUserId: context.actorUserId ?? userId,
    printingId,
    isFoil,
    condition,
    before: previous,
    after,
    source: context.source || 'api',
    tradeId: context.tradeId ?? null,
    detail: context.detail ?? null,
  });

  if (quantity <= 0) {
    db.run(
      `DELETE FROM owned_printings
        WHERE user_id = ? AND printing_id = ? AND is_foil = ? AND condition = ?`,
      [userId, printingId, foilFlag, condition]
    );

    clearOwnedCardIfGone(userId, cardId);
    logChange(0);

    return { success: true, message: 'Printing removed from collection', quantity: 0, condition };
  }

  db.run(
    `INSERT INTO owned_printings (user_id, printing_id, quantity, is_foil, condition)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id, printing_id, is_foil, condition)
     DO UPDATE SET quantity = excluded.quantity, updated_at = CURRENT_TIMESTAMP`,
    [userId, printingId, quantity, foilFlag, condition]
  );

  markOwnedCard(userId, cardId);
  logChange(quantity);

  return { success: true, quantity, condition };
}

// Optimistic concurrency, for the callers that can say what they saw.
//
// The setter takes an absolute quantity, so two tabs that each read 4 and each
// add one both write 5 — the second write lands on a row that is no longer the
// one it was computed from, and the copy the first one added is gone. Both
// requests answered 200 and nothing anywhere said a write had been discarded,
// which is the part that makes it a data-loss bug rather than a race.
//
// `expectedQuantity` is what the caller believed the row held when it worked
// out the number it is sending. If the row has moved since, the write is
// refused with what it actually holds. Callers that cannot know — a bulk
// restore, a trade settling both sides inside its own transaction — omit it.
function assertExpected(previous, context) {
  if (context.expectedQuantity !== undefined && context.expectedQuantity !== null) {
    const expected = Number(context.expectedQuantity);

    if (Number.isFinite(expected) && expected !== previous) {
      const error = new Error(
        `This card now holds ${previous} ${previous === 1 ? 'copy' : 'copies'}, not ${expected} — somewhere else changed it first`
      );
      error.statusCode = 409;
      error.currentQuantity = previous;
      throw error;
    }
  }
}

// owned_cards is the legacy presence mirror: on while any printing is held,
// off once none is, in any finish or condition.
function markOwnedCard(userId, cardId) {
  db.run(
    `INSERT INTO owned_cards (user_id, card_id, quantity) VALUES (?, ?, 1)
     ON CONFLICT(user_id, card_id) DO UPDATE SET quantity = 1`,
    [userId, cardId]
  );
}

function clearOwnedCardIfGone(userId, cardId) {
  const other = db.get(
    `SELECT COUNT(*) as count
       FROM owned_printings op
       JOIN printings p ON op.printing_id = p.id
      WHERE op.user_id = ? AND p.card_id = ?`,
    [userId, cardId]
  );

  if (other.count === 0) {
    db.run(`DELETE FROM owned_cards WHERE user_id = ? AND card_id = ?`, [userId, cardId]);
  }
}

/**
 * Regrade a row: move all of (printing, finish, `from`) to `to`, in one
 * transaction so a failure cannot leave the copies in neither row.
 */
export function changeOwnedCondition(userId, printingId, isFoil, from, to, context = {}) {
  const src = normalizeCondition(from, { strict: true });
  const dest = normalizeCondition(to, { strict: true });
  const have = db.get(
    `SELECT quantity FROM owned_printings
      WHERE user_id = ? AND printing_id = ? AND is_foil = ? AND condition = ?`,
    [userId, printingId, isFoil ? 1 : 0, src]
  )?.quantity || 0;

  if (!have) throw new Error('Nothing to regrade: no copies held at that condition');
  if (src === dest) return { success: true, quantity: have, condition: dest };

  // `context.quantity` moves only that many — "1 of my 4 NM is really LP".
  // Omitted, the whole row moves, which is what the card page always did.
  const move = context.quantity === undefined ? have : parseInt(context.quantity, 10);
  if (!Number.isInteger(move) || move < 1 || move > have) {
    throw new Error(`Cannot regrade ${context.quantity} copies: ${have} held at that condition`);
  }

  const ctx = {
    source: context.source || 'card_page',
    actorUserId: context.actorUserId,
    detail: { ...(context.detail || {}), via: 'regrade', from: src, to: dest },
  };
  return db.transaction(() => {
    setOwnedPrintingQuantity(userId, printingId, have - move, isFoil, { ...ctx, condition: src });
    return addOwnedPrintingQuantity(userId, printingId, move, isFoil, { ...ctx, condition: dest });
  });
}

/** Copies of one printing and finish, across every condition. */
export function ownedPrintingTotal(userId, printingId, isFoil) {
  return db.get(
    `SELECT COALESCE(SUM(quantity), 0) AS total FROM owned_printings
      WHERE user_id = ? AND printing_id = ? AND is_foil = ?`,
    [userId, printingId, isFoil ? 1 : 0]
  )?.total || 0;
}

/**
 * Take `quantity` copies of a printing and finish, across conditions, and say
 * which conditions they came from — a trade hands exactly those to the other
 * side, so a copy graded NM arrives graded NM. `context.condition`, when set,
 * restricts the take to that one condition. Throws rather than taking fewer.
 */
export function takeOwnedCopies(userId, printingId, isFoil, quantity, context = {}) {
  const rows = db.all(
    `SELECT condition, quantity FROM owned_printings
      WHERE user_id = ? AND printing_id = ? AND is_foil = ?`,
    [userId, printingId, isFoil ? 1 : 0]
  );

  const only = context.condition === undefined
    ? null
    : normalizeCondition(context.condition, { strict: true });
  const byCondition = new Map(rows.map((r) => [r.condition, r.quantity]));
  const order = only === null ? REMOVAL_ORDER : [only];
  const available = order.reduce((n, c) => n + (byCondition.get(c) || 0), 0);

  if (available < quantity) {
    throw new Error(`Only ${available} ${available === 1 ? 'copy' : 'copies'} to take, ${quantity} asked for`);
  }

  const taken = [];
  let left = quantity;
  for (const condition of order) {
    if (left <= 0) break;
    const have = byCondition.get(condition) || 0;
    if (!have) continue;
    const n = Math.min(have, left);
    setOwnedPrintingQuantity(userId, printingId, have - n, isFoil, {
      ...context, condition, expectedQuantity: undefined,
    });
    taken.push({ condition, quantity: n });
    left -= n;
  }

  return taken;
}

// The condition-unaware setter: `quantity` is the total across conditions.
function setOwnedPrintingTotal(userId, printingId, quantity, isFoil, context) {
  if (!db.get(`SELECT 1 FROM printings WHERE id = ?`, [printingId])) {
    throw new Error('Printing not found');
  }

  const previous = ownedPrintingTotal(userId, printingId, isFoil);
  assertExpected(previous, context);

  const rest = { ...context, expectedQuantity: undefined };
  const target = Math.max(0, quantity);

  if (target > previous) {
    addOwnedPrintingQuantity(userId, printingId, target - previous, isFoil, rest);
    return { success: true, quantity: target };
  }

  if (target < previous) {
    const taken = takeOwnedCopies(userId, printingId, isFoil, previous - target, rest);
    return target === 0
      ? { success: true, message: 'Printing removed from collection', quantity: 0, taken }
      : { success: true, quantity: target, taken };
  }

  return { success: true, quantity: target };
}

/**
 * Add copies to a row, rather than declaring what it holds.
 *
 * `setOwnedPrintingQuantity` is a setter and reads like one from the API, but
 * that is not what every caller means. "Quick-add", "+", a click on a printing
 * in the flyout — all of those mean *one more*, and wiring them to the setter
 * turned five owned copies into one and said "Card added to inventory!" while
 * doing it. This is the path those callers want.
 *
 * The increment happens inside the upsert (`quantity = quantity + ...`), the
 * way bulkAddToInventory does it, so two adds that arrive together both land
 * instead of one overwriting the other. Read-modify-write in JavaScript would
 * reintroduce exactly the loss this function exists to stop.
 *
 * Deliberately additive only: `delta` must be a positive whole number. Taking
 * copies away is `setOwnedPrintingQuantity`'s job, where the caller has to
 * name the number it expects to be left with — which is the check you want
 * standing between a stray click and a removed row.
 *
 * `context.condition` picks the row; without one the copies go on unrecorded.
 */
export function addOwnedPrintingQuantity(userId, printingId, delta = 1, isFoil = false, context = {}) {
  if (!Number.isInteger(delta) || delta < 1) {
    throw new Error('Quantity to add must be a whole number of at least 1');
  }

  const foilFlag = isFoil ? 1 : 0;
  const condition = normalizeCondition(context.condition, { strict: true });

  const printing = db.get(`SELECT card_id FROM printings WHERE id = ?`, [printingId]);

  if (!printing) {
    throw new Error('Printing not found');
  }

  db.run(
    `INSERT INTO owned_printings (user_id, printing_id, quantity, is_foil, condition)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id, printing_id, is_foil, condition)
     DO UPDATE SET quantity = quantity + excluded.quantity, updated_at = CURRENT_TIMESTAMP`,
    [userId, printingId, delta, foilFlag, condition]
  );

  markOwnedCard(userId, printing.card_id);

  // Read back rather than compute: the row is the authority on what it now
  // holds, and it is what the caller reports to the user.
  const quantity = db.get(
    `SELECT quantity FROM owned_printings
      WHERE user_id = ? AND printing_id = ? AND is_foil = ? AND condition = ?`,
    [userId, printingId, foilFlag, condition]
  )?.quantity ?? delta;

  recordInventoryChange({
    userId,
    actorUserId: context.actorUserId ?? userId,
    printingId,
    isFoil,
    condition,
    before: quantity - delta,
    after: quantity,
    source: context.source || 'api',
    tradeId: context.tradeId ?? null,
    detail: context.detail ?? null,
  });

  return { success: true, quantity, added: delta, condition };
}

/**
 * Get all decks that contain a specific card
 */
export function getCardDeckUsage(userId, cardId) {
  return db.all(
    `SELECT DISTINCT d.id, d.name, d.format, d.is_proxy,
            SUM(dc.quantity) as total_quantity,
            GROUP_CONCAT(CASE WHEN COALESCE(dc.board_type, CASE WHEN dc.is_sideboard = 1 THEN 'sideboard' ELSE 'mainboard' END) = 'sideboard' THEN dc.quantity ELSE 0 END) as sideboard_quantities,
            GROUP_CONCAT(CASE WHEN COALESCE(dc.board_type, CASE WHEN dc.is_sideboard = 1 THEN 'sideboard' ELSE 'mainboard' END) = 'mainboard' THEN dc.quantity ELSE 0 END) as mainboard_quantities
     FROM deck_cards dc
     JOIN decks d ON dc.deck_id = d.id
     JOIN printings p ON dc.printing_id = p.id
     WHERE d.user_id = ? AND p.card_id = ?
     GROUP BY d.id, d.name, d.format, d.is_proxy
     ORDER BY d.name ASC`,
    [userId, cardId]
  );
}

/**
 * Get comprehensive card ownership and usage info
 */
export function getCardOwnershipAndUsage(userId, cardId) {
  // Get owned printings
  const ownedPrintings = getCardOwnedPrintings(userId, cardId);

  // Get deck usage
  const deckUsage = getCardDeckUsage(userId, cardId);

  // The Inventory page's own numbers, so the two cannot disagree: proxy decks
  // are listed in deckUsage but claim nothing, and lent copies are not here.
  const counts = getCardCollectionCounts(userId, [cardId]).get(cardId);
  const totalOwned = counts?.owned ?? 0;
  const totalInDecks = counts?.inDecks ?? 0;
  const totalLentOut = counts?.lentOut ?? 0;
  const available = counts?.available ?? 0;

  return {
    ownedPrintings,
    deckUsage,
    totalOwned,
    totalInDecks,
    totalLentOut,
    available
  };
}
