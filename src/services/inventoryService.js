import db from '../db/connection.js';
import {
  normalizeForSearch,
  fuzzyPlan,
  rankFuzzyCandidates
} from '../utils/cardNameMatch.js';
import { ROLE_FILTERS } from './cardRoleService.js';
import { themeRole } from './cardSynergyService.js';
import { colorFilterSql } from '../utils/colorFilter.js';
import { COMMANDER_ELIGIBLE_SQL } from '../utils/commanderEligible.js';
import { subtypeFilterSql } from '../utils/subtypeFilter.js';
import { cardTextFilterSql } from '../utils/cardTextFilter.js';
import { isBasicLandSql } from './basicLands.js';
import { deckPrioritySql, DECK_PRIORITY } from './deckPriority.js';
import { recordInventoryChange } from './auditService.js';
import { LIVE_LOAN_STATUSES } from './loanHoldings.js';
import { normalizeCondition, conditionLabel, REMOVAL_ORDER } from '../shared/conditions.js';
import { takeOwnedCopies, changeOwnedCondition } from './cardService.js';
import { splitFreeAcrossConditions } from './sellableSplit.js';

const LIVE_LOANS = `(${LIVE_LOAN_STATUSES.map((s) => `'${s}'`).join(',')})`;

// Price of one owned copy, honouring its finish. Foil copies are worth their
// foil price; where a printing has no foil price synced we fall back to the
// normal price rather than treating the copy as unpriced.
// Expects `op` (owned_printings) and `p` (printings) to be in scope.
export const OWNED_COPY_PRICE = `
  COALESCE(
    (SELECT price FROM prices
      WHERE printing_uuid = p.uuid AND provider = 'tcgplayer'
        AND price_type = CASE WHEN op.is_foil = 1 THEN 'foil' ELSE 'normal' END
      LIMIT 1),
    (SELECT price FROM prices
      WHERE printing_uuid = p.uuid AND provider = 'tcgplayer' AND price_type = 'normal'
      LIMIT 1)
  )
`;

/**
 * What one just-added line is worth, for the add receipt.
 *
 * Priced the way OWNED_COPY_PRICE prices a copy — the finish's own tcgplayer
 * price, a foil falling back to normal — so the receipt and the collection
 * value agree. `priceType` says which one answered: a foil quoted at its
 * normal price is not the same claim as one quoted at its foil price. `price`
 * is null, not 0, when nothing priced the printing; "unpriced" and "cheap"
 * are different statements, the same split the companion app's bands make.
 */
export function describeAddedPrinting(printingId, isFoil, quantity) {
  const row = db.get(
    `SELECT p.id, p.uuid, p.set_code, p.collector_number, p.rarity, p.image_url, c.name,
            (SELECT price FROM prices WHERE printing_uuid = p.uuid AND provider = 'tcgplayer'
               AND price_type = 'foil' LIMIT 1) AS foil_price,
            (SELECT price FROM prices WHERE printing_uuid = p.uuid AND provider = 'tcgplayer'
               AND price_type = 'normal' LIMIT 1) AS normal_price
       FROM printings p JOIN cards c ON c.id = p.card_id
      WHERE p.id = ?`,
    [printingId]
  );
  if (!row) return null;
  const useFoil = isFoil && row.foil_price != null;
  const price = useFoil ? row.foil_price : row.normal_price;
  return {
    printingId: row.id,
    name: row.name,
    setCode: row.set_code,
    collectorNumber: row.collector_number,
    rarity: row.rarity,
    imageUrl: row.image_url,
    isFoil: !!isFoil,
    quantity,
    price: price ?? null,
    priceType: price == null ? null : (useFoil ? 'foil' : 'normal'),
  };
}

// A card can lead a Commander deck if it's a legendary creature, or its
// Oracle text explicitly grants that (backgrounds' partners, some
// planeswalkers, etc.). Expects `c` (cards) to be in scope.

// How many copies of a card the scope owns, and how many of those are
// committed to decks. Both are used twice over — once as a displayed column,
// once by the availability filter — and the filter has to agree with the
// number shown, so they are written once here. Each takes one set of scope
// params. Expects `c` (cards) to be in scope.
const ownedTotalSql = (scopeClause) => `(
  SELECT COALESCE(SUM(op.quantity), 0)
  FROM owned_printings op
  JOIN printings p ON op.printing_id = p.id
  WHERE op.user_id ${scopeClause} AND p.card_id = c.id
)`;

const inDecksTotalSql = (scopeClause) => `(
  SELECT COALESCE(SUM(dc.quantity), 0)
  FROM deck_cards dc
  JOIN printings p ON dc.printing_id = p.id
  JOIN decks d ON dc.deck_id = d.id
  WHERE d.user_id ${scopeClause} AND d.is_proxy = 0 AND p.card_id = c.id
)`;

// Copies of a card the scope owns but has lent out on a live loan. Still
// owned — a loan never touches owned_printings — but not in the box, so it
// comes off `available` alongside what decks hold. See loanService.js.
const lentOutTotalSql = (scopeClause) => `(
  SELECT COALESCE(SUM(cl.quantity), 0)
  FROM card_loans cl
  JOIN printings p ON p.uuid = cl.printing_uuid
  WHERE cl.lender_user_id ${scopeClause} AND p.card_id = c.id
    AND cl.status IN ${LIVE_LOANS}
)`;

/**
 * Builds a `= ?` or `IN (?,?,...)` clause plus matching params for a user
 * scope that may be a single id (regular per-user routes) or an array of ids
 * (admin cross-user views). Callers interpolate `clause` directly after a
 * column name, e.g. \`op.user_id ${clause}\`.
 */
function userScopeSql(userIds) {
  if (Array.isArray(userIds)) {
    if (userIds.length === 0) {
      throw new Error('userIds must be a non-empty array');
    }
    return { clause: `IN (${userIds.map(() => '?').join(',')})`, params: [...userIds] };
  }
  return { clause: '= ?', params: [userIds] };
}

/**
 * The Inventory page's three numbers for each of a set of cards: owned, in
 * decks, available (owned − in decks − lent out). Built from the same SQL as
 * that page so another page quoting them (the pull list) cannot disagree.
 * Returns a Map of card id → { owned, inDecks, lentOut, available }.
 */
export function getCardCollectionCounts(userId, cardIds) {
  const ids = [...new Set(cardIds)].filter((id) => id != null);
  if (ids.length === 0) return new Map();
  const scope = userScopeSql(userId);
  const rows = db.all(
    `SELECT c.id AS card_id,
            ${ownedTotalSql(scope.clause)} AS owned,
            ${inDecksTotalSql(scope.clause)} AS in_decks,
            ${lentOutTotalSql(scope.clause)} AS lent_out
       FROM cards c
      WHERE c.id IN (${ids.map(() => '?').join(',')})`,
    [...scope.params, ...scope.params, ...scope.params, ...ids]
  );
  return new Map(rows.map((r) => [r.card_id, {
    owned: r.owned,
    inDecks: r.in_decks,
    lentOut: r.lent_out,
    available: r.owned - r.in_decks - r.lent_out,
  }]));
}

// A printing's language, with the column's old 'en' default (and a blank) read
// as the 'English' MTGJSON writes, so the two never show as two languages.
const PRINTING_LANGUAGE = `CASE WHEN COALESCE(p.language, '') IN ('', 'en', 'English')
  THEN 'English' ELSE p.language END`;

/** Languages of the printings a scope owns, English first. */
export function getOwnedLanguages(userIds) {
  const scope = userScopeSql(userIds);
  return db.all(
    `SELECT DISTINCT ${PRINTING_LANGUAGE} AS language
       FROM owned_printings op
       JOIN printings p ON op.printing_id = p.id
      WHERE op.user_id ${scope.clause} AND op.quantity > 0
      ORDER BY language != 'English', language`,
    scope.params
  ).map((row) => row.language);
}

/** A CMC box's value from the query: a number, or null when left blank. */
export function parseCmcBound(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Get all owned cards for inventory display
 * Returns cards with printing details, quantities, and deck usage stats
 */
export function getInventory(userIds, filters = {}) {
  const {
    name,
    names,
    colors = [],
    colorMode = 'includes',
    type,
    subtypes = [],
    text = '',
    abilities = [],
    sets = [],
    sort = 'name',
    availability = 'all', // 'all', 'available', 'in_decks', 'lent_out'
    commander = 'all', // 'all', 'eligible'
    condition = 'all', // 'all', 'unrecorded', or a code: NM, LP, MP, HP, DMG
    language = 'all', // 'all', 'foreign' (anything but English), or a name from getOwnedLanguages
    rarity = 'all', // 'all' or an MTGJSON rarity: common, uncommon, rare, mythic, special, bonus
    rarities = [], // several of the above, any of which matches; wins over `rarity`
    cmcMin = null,
    cmcMax = null,
    minCopies = 0, // only cards owned at least this many times (all printings, finishes, conditions)
    page = 1,
    limit = 50
  } = filters;

  const isMultiUser = Array.isArray(userIds);
  const scope = userScopeSql(userIds);
  const usernamesById = isMultiUser ? getUsernamesById(userIds) : null;

  const offset = (page - 1) * limit;
  const params = [];
  const countParams = [];

  // Base query - get all owned cards with their details
  let sql = `
    SELECT DISTINCT
      c.id as card_id,
      c.name,
      c.mana_cost,
      c.cmc,
      c.colors,
      c.type_line,
      c.oracle_text,
      (SELECT p.image_url FROM printings p WHERE p.card_id = c.id AND p.image_url IS NOT NULL LIMIT 1) as image_url,
      ${ownedTotalSql(scope.clause)} as total_owned,
      ${inDecksTotalSql(scope.clause)} as total_in_decks,
      ${lentOutTotalSql(scope.clause)} as total_lent_out,
      (
        SELECT MAX(NULLIF(${OWNED_COPY_PRICE}, 0))
        FROM owned_printings op
        JOIN printings p ON op.printing_id = p.id
        WHERE op.user_id ${scope.clause} AND p.card_id = c.id
      ) as max_price,
      -- When this card most recently entered the collection.
      --
      -- MAX rather than MIN because the question being asked is "what did I
      -- just add": a card already owned in one printing and picked up again in
      -- another belongs with today's cards, not with the year-old ones.
      --
      -- created_at, not updated_at, so it means *acquired* rather than
      -- *touched*. Bumping the quantity of a card already owned moves
      -- updated_at, and a sort that reordered on that would fill the top of the
      -- list with cards nobody had actually added.
      (
        SELECT MAX(op.created_at)
        FROM owned_printings op
        JOIN printings p ON op.printing_id = p.id
        WHERE op.user_id ${scope.clause} AND p.card_id = c.id
      ) as added_at
    FROM cards c
    WHERE c.id IN (
      SELECT DISTINCT p.card_id
      FROM owned_printings op
      JOIN printings p ON op.printing_id = p.id
      WHERE op.user_id ${scope.clause}
    )
  `;

  // Params for the subqueries — order matches the SELECT above:
  // total_owned, total_in_decks, total_lent_out, max_price, added_at, then
  // the WHERE ... IN
  params.push(
    ...scope.params, ...scope.params, ...scope.params, ...scope.params, ...scope.params,
    ...scope.params
  );

  // Count query
  let countSql = `
    SELECT COUNT(DISTINCT c.id) as total
    FROM cards c
    WHERE c.id IN (
      SELECT DISTINCT p.card_id
      FROM owned_printings op
      JOIN printings p ON op.printing_id = p.id
      WHERE op.user_id ${scope.clause}
    )
  `;
  countParams.push(...scope.params);

  // Name filter. The inventory view sends one term per name chip and every
  // one has to match, so "bolt" + "lightning" narrows rather than widens.
  // `name` stays accepted as a single string for the callers that pass one.
  const nameTerms = (Array.isArray(names) ? names : name ? [name] : [])
    .map((term) => String(term).trim())
    .filter(Boolean);

  for (const term of nameTerms) {
    sql += ` AND c.name LIKE ?`;
    countSql += ` AND c.name LIKE ?`;
    params.push(`%${term}%`);
    countParams.push(`%${term}%`);
  }

  // Color filter. The rule for what counts as a colour — including that a land
  // counts as what it taps for — lives in colorFilterSql, shared with the deck
  // builder's panel so the two views cannot disagree.
  const colorFilter = colorFilterSql(colors, 'c', colorMode);
  if (colorFilter.clause) {
    sql += ` AND ${colorFilter.clause}`;
    countSql += ` AND ${colorFilter.clause}`;
    params.push(...colorFilter.params);
    countParams.push(...colorFilter.params);
  }

  // Type filter
  if (type && type.trim() && type !== 'all') {
    sql += ` AND c.type_line LIKE ?`;
    countSql += ` AND c.type_line LIKE ?`;
    params.push(`%${type}%`);
    countParams.push(`%${type}%`);
  }

  // Creature type (or any subtype), one chip per term, all must match.
  const subtypeFilter = subtypeFilterSql(subtypes, 'c');
  if (subtypeFilter.clause) {
    sql += ` AND ${subtypeFilter.clause}`;
    countSql += ` AND ${subtypeFilter.clause}`;
    params.push(...subtypeFilter.params);
    countParams.push(...subtypeFilter.params);
  }

  // Rules text: free words / "phrases" plus named abilities (Draw, Mill, ...).
  const textFilter = cardTextFilterSql(text, abilities, 'c');
  if (textFilter.clause) {
    sql += ` AND ${textFilter.clause}`;
    countSql += ` AND ${textFilter.clause}`;
    params.push(...textFilter.params);
    countParams.push(...textFilter.params);
  }

  // Commander eligibility filter: legendary creatures, plus anything else
  // Oracle text explicitly says can be a commander (backgrounds' partners,
  // certain planeswalkers, etc.)
  if (commander === 'eligible') {
    sql += ` AND ${COMMANDER_ELIGIBLE_SQL}`;
    countSql += ` AND ${COMMANDER_ELIGIBLE_SQL}`;
  }

  // Set filter - cards that have owned printings in the selected sets
  const setsArray = Array.isArray(sets) ? sets : [];
  if (setsArray.length > 0) {
    const placeholders = setsArray.map(() => '?').join(',');
    sql += ` AND c.id IN (
      SELECT DISTINCT p2.card_id
      FROM owned_printings op2
      JOIN printings p2 ON op2.printing_id = p2.id
      WHERE op2.user_id ${scope.clause} AND p2.set_code IN (${placeholders})
    )`;
    countSql += ` AND c.id IN (
      SELECT DISTINCT p2.card_id
      FROM owned_printings op2
      JOIN printings p2 ON op2.printing_id = p2.id
      WHERE op2.user_id ${scope.clause} AND p2.set_code IN (${placeholders})
    )`;
    params.push(...scope.params, ...setsArray);
    countParams.push(...scope.params, ...setsArray);
  }

  // Condition filter: cards with at least one copy held at that condition.
  // 'unrecorded' is the '' rows — what everything was before conditions.
  if (condition !== 'all') {
    const code = condition === 'unrecorded' ? '' : condition;
    const clause = ` AND c.id IN (
      SELECT p3.card_id
      FROM owned_printings op3
      JOIN printings p3 ON op3.printing_id = p3.id
      WHERE op3.user_id ${scope.clause} AND op3.condition = ?
    )`;
    sql += clause;
    countSql += clause;
    params.push(...scope.params, code);
    countParams.push(...scope.params, code);
  }

  // Language filter: cards with at least one owned printing in that language.
  if (language !== 'all') {
    const clause = ` AND c.id IN (
      SELECT p.card_id
      FROM owned_printings op
      JOIN printings p ON op.printing_id = p.id
      WHERE op.user_id ${scope.clause} AND op.quantity > 0
        AND ${PRINTING_LANGUAGE} ${language === 'foreign' ? '!=' : '='} ?
    )`;
    const value = language === 'foreign' ? 'English' : language;
    sql += clause;
    countSql += clause;
    params.push(...scope.params, value);
    countParams.push(...scope.params, value);
  }

  // Rarity filter: cards with at least one owned printing at that rarity.
  // Rarity belongs to the printing, not the card — a common reprinted as a
  // mythic showcase is either, depending on which copy you hold.
  const rarityList = rarities.length > 0 ? rarities : (rarity !== 'all' ? [rarity] : []);
  if (rarityList.length > 0) {
    const clause = ` AND c.id IN (
      SELECT p4.card_id
      FROM owned_printings op4
      JOIN printings p4 ON op4.printing_id = p4.id
      WHERE op4.user_id ${scope.clause} AND p4.rarity IN (${rarityList.map(() => '?').join(',')})
    )`;
    sql += clause;
    countSql += clause;
    params.push(...scope.params, ...rarityList);
    countParams.push(...scope.params, ...rarityList);
  }

  // Mana value range, the same bounds as the Browse page's CMC boxes.
  for (const [bound, op] of [[cmcMin, '>='], [cmcMax, '<=']]) {
    if (bound === null) continue;
    sql += ` AND c.cmc ${op} ?`;
    countSql += ` AND c.cmc ${op} ?`;
    params.push(bound);
    countParams.push(bound);
  }

  // Availability filter. This has to be part of the query rather than a pass
  // over the fetched page: filtering afterwards would drop cards from a page
  // that was already cut to `limit`, leaving short pages and a total that
  // disagrees with what is on screen.
  if (availability === 'available') {
    const clause = ` AND (${ownedTotalSql(scope.clause)} - ${inDecksTotalSql(scope.clause)}` +
      ` - ${lentOutTotalSql(scope.clause)}) > 0`;
    sql += clause;
    countSql += clause;
    params.push(...scope.params, ...scope.params, ...scope.params);
    countParams.push(...scope.params, ...scope.params, ...scope.params);
  } else if (availability === 'lent_out') {
    const clause = ` AND ${lentOutTotalSql(scope.clause)} > 0`;
    sql += clause;
    countSql += clause;
    params.push(...scope.params);
    countParams.push(...scope.params);
  } else if (availability === 'in_decks') {
    const clause = ` AND ${inDecksTotalSql(scope.clause)} > 0`;
    sql += clause;
    countSql += clause;
    params.push(...scope.params);
    countParams.push(...scope.params);
  }

  // Copy-count filter: "which cards do I have more than a playset of".
  // Counted per card across every printing, finish and condition — the same
  // total_owned the row shows — so it agrees with the number on screen.
  if (minCopies > 0) {
    const clause = ` AND ${ownedTotalSql(scope.clause)} >= ?`;
    sql += clause;
    countSql += clause;
    params.push(...scope.params, minCopies);
    countParams.push(...scope.params, minCopies);
  }

  // Get total count
  const countResult = db.get(countSql, countParams);
  const total = countResult ? countResult.total : 0;

  // Sorting
  switch (sort) {
    case 'name':
      sql += ` ORDER BY c.name ASC`;
      break;
    case 'cmc':
      sql += ` ORDER BY c.cmc ASC, c.name ASC`;
      break;
    case 'color':
      sql += ` ORDER BY c.colors ASC, c.name ASC`;
      break;
    case 'quantity':
      sql += ` ORDER BY total_owned DESC, c.name ASC`;
      break;
    case 'type':
      sql += ` ORDER BY c.type_line ASC, c.name ASC`;
      break;
    // Cards with no synced price sort last in both directions — "unknown" is
    // not the same as "cheap", so they should not head up the ascending list.
    case 'price_desc':
      sql += ` ORDER BY max_price IS NULL, max_price DESC, c.name ASC`;
      break;
    case 'price_asc':
      sql += ` ORDER BY max_price IS NULL, max_price ASC, c.name ASC`;
      break;
    // Newest first is the one people actually want — "what did I just put in"
    // is a question about a mistake that was probably made minutes ago. Rows
    // added in the same bulk paste share a timestamp to the second, so name
    // breaks the tie and one import reads as an alphabetical block rather than
    // in whatever order the rows happened to be written.
    case 'added_desc':
      sql += ` ORDER BY added_at IS NULL, added_at DESC, c.name ASC`;
      break;
    case 'added_asc':
      sql += ` ORDER BY added_at IS NULL, added_at ASC, c.name ASC`;
      break;
    default:
      sql += ` ORDER BY c.name ASC`;
  }

  // Pagination
  sql += ` LIMIT ? OFFSET ?`;
  params.push(limit, offset);

  const cards = db.all(sql, params);

  // Get printings for each card
  const cardsWithPrintings = cards.map(card => {
    const printings = db.all(`
      SELECT
        op.id as owned_printing_id,
        op.user_id,
        op.quantity,
        op.is_foil,
        op.condition,
        p.id as printing_id,
        p.set_code,
        p.collector_number,
        p.rarity,
        p.image_url,
        ${PRINTING_LANGUAGE} as language,
        s.name as set_name,
        ${OWNED_COPY_PRICE} as price
      FROM owned_printings op
      JOIN printings p ON op.printing_id = p.id
      LEFT JOIN sets s ON p.set_code = s.code
      WHERE op.user_id ${scope.clause} AND p.card_id = ?
      ORDER BY p.set_code, p.collector_number, op.is_foil, op.condition
    `, [...scope.params, card.card_id]);

    // Admin multi-user view: show whose collection each card's copies come
    // from, so filtering to a subset of users is legible per-card rather than
    // just an opaque combined total.
    const owners = isMultiUser ? summarizeOwners(printings, usernamesById) : undefined;

    // Filtered to a language, the row shows the copy that matched it.
    const shown = language === 'all' ? printings : printings.filter((p) => (
      language === 'foreign' ? p.language !== 'English' : p.language === language
    ));

    // Who has the lent copies, for the badge's tooltip. Only queried for the
    // cards that have any out, which on most pages is none of them.
    const lentTo = card.total_lent_out > 0
      ? db.all(`
          SELECT u.username, SUM(cl.quantity) AS quantity
          FROM card_loans cl
          JOIN printings p ON p.uuid = cl.printing_uuid
          JOIN users u ON u.id = cl.borrower_user_id
          WHERE cl.lender_user_id ${scope.clause} AND p.card_id = ?
            AND cl.status IN ${LIVE_LOANS}
          GROUP BY u.id
          ORDER BY u.username COLLATE NOCASE
        `, [...scope.params, card.card_id])
      : [];

    return {
      ...card,
      ...(owners ? { owners } : {}),
      // Show the art of a printing actually owned, not whichever one the
      // card-level query happened to reach first. The list is how a collection
      // is recognised at a glance, and the art is the thing a user recognises —
      // showing a different printing's art than the one they chose, and than
      // the detail view shows when they click through, makes their own
      // collection look unfamiliar.
      //
      // Where several printings of a card are owned, the one with the most
      // copies represents the row; ties fall to the printings query's own
      // ordering, so the choice is stable between requests.
      image_url: representativeImage(shown) || card.image_url,
      available: card.total_owned - card.total_in_decks - card.total_lent_out,
      lent_to: lentTo,
      printings
    };
  });

  return {
    cards: cardsWithPrintings,
    pagination: {
      page,
      totalPages: Math.ceil(total / limit),
      totalCards: total,
      limit
    }
  };
}

function getUsernamesById(userIds) {
  const rows = db.all(
    `SELECT id, username FROM users WHERE id IN (${userIds.map(() => '?').join(',')})`,
    userIds
  );
  return new Map(rows.map(r => [r.id, r.username]));
}

/**
 * Per-card owner breakdown for the admin multi-user view: how many copies
 * each selected user contributes, summed across their printings.
 */
function summarizeOwners(printings, usernamesById) {
  const totals = new Map();
  for (const printing of printings) {
    totals.set(printing.user_id, (totals.get(printing.user_id) || 0) + printing.quantity);
  }
  return [...totals.entries()].map(([userId, quantity]) => ({
    userId,
    username: usernamesById.get(userId) || `#${userId}`,
    quantity
  }));
}

/**
 * The owned printing whose art should stand for the card in a list.
 *
 * Returns null when no owned printing has an image, leaving the caller to fall
 * back to any printing of the card — a picture of the right card beats no
 * picture at all.
 */
function representativeImage(printings) {
  let best = null;
  for (const printing of printings) {
    if (!printing.image_url) continue;
    if (!best || printing.quantity > best.quantity) best = printing;
  }
  return best ? best.image_url : null;
}

/**
 * Get inventory statistics
 */
export function getInventoryStats(userIds) {
  const scope = userScopeSql(userIds);

  // Total unique cards owned
  const uniqueCards = db.get(`
    SELECT COUNT(DISTINCT p.card_id) as count
    FROM owned_printings op
    JOIN printings p ON op.printing_id = p.id
    WHERE op.user_id ${scope.clause}
  `, scope.params);

  // Total copies owned
  const totalCopies = db.get(`
    SELECT COALESCE(SUM(quantity), 0) as count
    FROM owned_printings
    WHERE user_id ${scope.clause}
  `, scope.params);

  // Total in decks
  const inDecks = db.get(`
    SELECT COALESCE(SUM(dc.quantity), 0) as count
    FROM deck_cards dc
    JOIN decks d ON dc.deck_id = d.id
    WHERE d.user_id ${scope.clause} AND d.is_proxy = 0
  `, scope.params);

  // Estimated total value
  const estimatedValue = db.get(`
    SELECT COALESCE(SUM(
      op.quantity * COALESCE(${OWNED_COPY_PRICE}, 0)
    ), 0) as total
    FROM owned_printings op
    JOIN printings p ON op.printing_id = p.id
    WHERE op.user_id ${scope.clause}
  `, scope.params);

  // What the collection is made of. The CASE is deliberately the same ladder,
  // in the same order, as the deck stats query in deckService.js — an artifact
  // land has to land in the same bucket in both places, or the two breakdowns
  // disagree about a card the user can see in each.
  const typeBreakdown = db.all(`
    SELECT
      CASE
        WHEN c.type_line LIKE '%Creature%' THEN 'Creature'
        WHEN c.type_line LIKE '%Instant%' THEN 'Instant'
        WHEN c.type_line LIKE '%Sorcery%' THEN 'Sorcery'
        WHEN c.type_line LIKE '%Enchantment%' THEN 'Enchantment'
        WHEN c.type_line LIKE '%Artifact%' THEN 'Artifact'
        WHEN c.type_line LIKE '%Planeswalker%' THEN 'Planeswalker'
        WHEN c.type_line LIKE '%Land%' THEN 'Land'
        ELSE 'Other'
      END as type,
      COALESCE(SUM(op.quantity), 0) as total_cards
    FROM owned_printings op
    JOIN printings p ON op.printing_id = p.id
    JOIN cards c ON p.card_id = c.id
    WHERE op.user_id ${scope.clause}
    GROUP BY type
    ORDER BY total_cards DESC
  `, scope.params);

  const lentOut = db.get(`
    SELECT COALESCE(SUM(quantity), 0) as count
    FROM card_loans
    WHERE lender_user_id ${scope.clause} AND status IN ${LIVE_LOANS}
  `, scope.params);

  const totalOwned = totalCopies?.count || 0;
  const totalInDecks = inDecks?.count || 0;
  const totalLentOut = lentOut?.count || 0;

  return {
    uniqueCards: uniqueCards?.count || 0,
    totalCopies: totalOwned,
    inDecks: totalInDecks,
    lentOut: totalLentOut,
    languages: getOwnedLanguages(userIds),
    available: totalOwned - totalInDecks - totalLentOut,
    estimatedValue: estimatedValue?.total || 0,
    typeBreakdown: typeBreakdown || []
  };
}

// Ceiling on how many near-miss candidates the edit-distance pass considers.
// Only reached when every chunk of the query is a common substring.
const FUZZY_CANDIDATE_CAP = 3000;

const INVENTORY_SEARCH_COLUMNS = `
  c.id as card_id,
  c.name,
  c.mana_cost,
  c.type_line,
  (SELECT p.image_url FROM printings p WHERE p.card_id = c.id AND p.image_url IS NOT NULL LIMIT 1) as image_url,
  (SELECT p.id FROM printings p WHERE p.card_id = c.id ORDER BY
    CASE WHEN (SELECT price FROM prices WHERE printing_uuid = p.uuid AND provider = 'tcgplayer' AND price_type = 'normal' LIMIT 1) IS NULL THEN 999999
    ELSE (SELECT price FROM prices WHERE printing_uuid = p.uuid AND provider = 'tcgplayer' AND price_type = 'normal' LIMIT 1) END ASC
    LIMIT 1) as cheapest_printing_id,
  (
    SELECT COALESCE(SUM(op.quantity), 0)
    FROM owned_printings op
    JOIN printings p ON op.printing_id = p.id
    WHERE op.user_id = ? AND p.card_id = c.id
  ) as total_owned
`;

/**
 * Card ids within a typo's reach of the query, best match first.
 *
 * Only worth running when the substring search found nothing, since it walks
 * the card table. The length filter and the shared-character check throw out
 * the vast majority of names before the edit-distance matrix runs.
 */
function fuzzyCardIdsByName(normalizedQuery, limit) {
  // Any name within `tolerance` edits contains one of these patterns verbatim,
  // so this narrows to a shortlist without discarding a real match.
  const { tolerance, minLength, likePatterns } = fuzzyPlan(normalizedQuery);
  const chunkFilter = likePatterns.map(() => 'name_normalized LIKE ?').join(' OR ');

  const candidates = db.all(
    `SELECT id, name_normalized AS text FROM cards
     WHERE name_normalized IS NOT NULL
       AND LENGTH(name_normalized) >= ?
       AND (${chunkFilter})
     LIMIT ?`,
    [minLength, ...likePatterns, FUZZY_CANDIDATE_CAP]
  );

  return rankFuzzyCandidates(normalizedQuery, candidates, limit, tolerance);
}

/**
 * Search cards for quick-add to inventory
 * Returns cards with their ownership status
 *
 * Matches on the normalized name, so punctuation and accents are optional
 * ("urzas tower", "jotun grunt"). If that finds nothing, falls back to an
 * edit-distance pass that forgives a typo or two.
 */
export function searchCardsForInventoryAdd(userId, query, limit = 10, rarity = null) {
  if (!query || query.trim().length < 2) {
    return [];
  }

  const normalizedQuery = normalizeForSearch(query);
  if (!normalizedQuery) {
    return [];
  }

  // These results are cards, not printings, so a rarity means "printed at
  // that rarity at least once".
  const rarityClause = rarity
    ? 'AND EXISTS (SELECT 1 FROM printings rp WHERE rp.card_id = c.id AND rp.rarity = ?)'
    : '';
  const rarityParams = rarity ? [rarity] : [];

  const cards = db.all(`
    SELECT ${INVENTORY_SEARCH_COLUMNS}
    FROM cards c
    WHERE c.name_normalized LIKE ? ${rarityClause}
    ORDER BY
      CASE WHEN c.name_normalized LIKE ? THEN 0 ELSE 1 END,
      LENGTH(c.name),
      c.name
    LIMIT ?
  `, [userId, `%${normalizedQuery}%`, ...rarityParams, `${normalizedQuery}%`, limit]);

  if (cards.length > 0) {
    return cards;
  }

  // Nothing contained what they typed — assume a typo rather than a card
  // that does not exist.
  const ids = fuzzyCardIdsByName(normalizedQuery, limit);
  if (ids.length === 0) {
    return [];
  }

  const placeholders = ids.map(() => '?').join(', ');
  const matches = db.all(`
    SELECT ${INVENTORY_SEARCH_COLUMNS}
    FROM cards c
    WHERE c.id IN (${placeholders}) ${rarityClause}
  `, [userId, ...ids, ...rarityParams]);

  // Restore the ranking the fuzzy pass worked out; SQL gave it back in id order.
  const order = new Map(ids.map((id, index) => [id, index]));
  return matches.sort((a, b) => order.get(a.card_id) - order.get(b.card_id));
}

/**
 * Resolve one bulk-add item to a concrete printing.
 *
 * Two ways in:
 *  - set code + collector number, with no card name at all. This pair
 *    identifies exactly one printing, so we can skip name matching entirely.
 *  - card name, optionally narrowed by set code, falling back to the
 *    cheapest printing of that card.
 *
 * Returns { printing, cardId, cardName, setCode, collectorNumber } on success
 * or { error } describing why the line could not be resolved.
 */
function resolveBulkItem(item, options = {}) {
  const { cardName, collectorNumber } = item;
  // When removing, the line has to land on a printing the collection actually
  // holds. "4 Lightning Bolt" resolving to the cheapest printing is the right
  // guess when adding and the wrong one when taking away — the copies that
  // were added a minute ago may sit on a different printing entirely, and the
  // removal would report "not owned" while the mistake stayed in the binder.
  const ownedBy = options.ownedBy ?? null;
  const ownedFoilFlag = options.isFoil ? 1 : 0;
  // Set codes are stored the way MTGJSON emits them: uppercase.
  const setCode = item.setCode ? item.setCode.toUpperCase() : null;

  // Set code + collector number identifies a single printing on its own.
  if (setCode && collectorNumber) {
    const printing = db.get(
      `SELECT p.id, p.card_id, p.set_code, p.collector_number, c.name
       FROM printings p
       JOIN cards c ON c.id = p.card_id
       WHERE p.set_code = ? AND p.collector_number = ? COLLATE NOCASE
       LIMIT 1`,
      [setCode, String(collectorNumber)]
    );

    if (!printing) {
      return { error: `No printing found for ${setCode} ${collectorNumber}` };
    }

    return {
      printing,
      cardId: printing.card_id,
      cardName: printing.name,
      setCode: printing.set_code,
      collectorNumber: printing.collector_number
    };
  }

  if (!cardName) {
    return { error: 'Card name, or set code and collector number, is required' };
  }

  // Find the card
  let card = db.get(`SELECT id, name FROM cards WHERE name = ?`, [cardName]);

  if (!card) {
    // Try fuzzy match
    card = db.get(
      `SELECT id, name FROM cards WHERE name LIKE ? LIMIT 1`,
      [`%${cardName}%`]
    );

    if (!card) {
      return { error: 'Card not found' };
    }
  }

  // Find the printing
  let printing;

  if (ownedBy) {
    printing = db.get(`
      SELECT p.id, p.card_id, p.set_code, p.collector_number
      FROM owned_printings op
      JOIN printings p ON p.id = op.printing_id
      WHERE op.user_id = ? AND op.is_foil = ? AND op.quantity > 0
        AND p.card_id = ?
        ${setCode ? 'AND p.set_code = ?' : ''}
      ORDER BY op.quantity DESC, p.id ASC
      LIMIT 1
    `, setCode
      ? [ownedBy, ownedFoilFlag, card.id, setCode]
      : [ownedBy, ownedFoilFlag, card.id]);
  }

  if (!printing && setCode) {
    printing = db.get(
      `SELECT id, card_id, set_code, collector_number FROM printings
       WHERE card_id = ? AND set_code = ? LIMIT 1`,
      [card.id, setCode]
    );
  }

  if (!printing) {
    // Get cheapest printing
    printing = db.get(`
      SELECT p.id, p.card_id, p.set_code, p.collector_number
      FROM printings p
      WHERE p.card_id = ?
      ORDER BY
        CASE WHEN (SELECT price FROM prices WHERE printing_uuid = p.uuid AND provider = 'tcgplayer' AND price_type = 'normal' LIMIT 1) IS NULL THEN 999999
        ELSE (SELECT price FROM prices WHERE printing_uuid = p.uuid AND provider = 'tcgplayer' AND price_type = 'normal' LIMIT 1) END ASC
      LIMIT 1
    `, [card.id]);
  }

  if (!printing) {
    return { error: 'Printing not found' };
  }

  return {
    printing,
    cardId: card.id,
    cardName: card.name,
    setCode: printing.set_code,
    collectorNumber: printing.collector_number
  };
}

/**
 * Resolve bulk-add items without writing anything, so the UI can show what
 * each line actually maps to. Matters most for set-code + collector-number
 * lines, where the user never typed a card name to check against.
 */
export function resolveBulkAddItems(items) {
  return items.map((item) => {
    const quantity = item.quantity ?? 1;
    const isFoil = !!item.isFoil;

    let resolved;
    try {
      resolved = resolveBulkItem(item);
    } catch (error) {
      resolved = { error: error.message };
    }

    if (resolved.error) {
      return {
        input: item,
        quantity,
        isFoil,
        resolved: false,
        error: resolved.error
      };
    }

    return {
      input: item,
      quantity,
      isFoil,
      resolved: true,
      printingId: resolved.printing.id,
      cardName: resolved.cardName,
      setCode: resolved.setCode,
      collectorNumber: resolved.collectorNumber
    };
  });
}

/**
 * Bulk add cards to inventory
 * Accepts array of items: { cardName, setCode, collectorNumber, quantity, isFoil }
 * Either cardName or (setCode + collectorNumber) must be present.
 */
export function bulkAddToInventory(userId, items, context = {}) {
  const results = {
    added: 0,
    failed: 0,
    errors: [],
    // One entry per line that landed, priced, for the receipt. Lines are kept
    // separate rather than merged by printing: the receipt reads back what
    // was entered, and two lines of the same card are two things somebody typed.
    cards: []
  };

  // A batch id ties every row of one paste together, so a hundred-line import
  // that resolved against the wrong set can be pulled back out of the log as
  // a unit rather than reconstructed from timestamps.
  const batchId = context.batchId
    || `bulk-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const source = context.source || 'bulk_add';

  for (const item of items) {
    try {
      const { quantity = 1, isFoil = false } = item;
      const foilFlag = isFoil ? 1 : 0;
      // Optional; a line that says nothing lands on the unrecorded row, as
      // every bulk add did before conditions existed.
      const condition = normalizeCondition(item.condition, { strict: true });

      const resolved = resolveBulkItem(item);

      if (resolved.error) {
        results.failed++;
        results.errors.push({
          cardName: item.cardName,
          setCode: item.setCode,
          collectorNumber: item.collectorNumber,
          error: resolved.error
        });
        continue;
      }

      const { printing, cardId } = resolved;

      // Add or update owned_printings
      const existing = db.get(
        `SELECT id, quantity FROM owned_printings
          WHERE user_id = ? AND printing_id = ? AND is_foil = ? AND condition = ?`,
        [userId, printing.id, foilFlag, condition]
      );

      if (existing) {
        db.run(
          `UPDATE owned_printings SET quantity = quantity + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [quantity, existing.id]
        );
      } else {
        db.run(
          `INSERT INTO owned_printings (user_id, printing_id, quantity, is_foil, condition) VALUES (?, ?, ?, ?, ?)`,
          [userId, printing.id, quantity, foilFlag, condition]
        );
      }

      // Update owned_cards for backward compatibility
      db.run(
        `INSERT INTO owned_cards (user_id, card_id, quantity) VALUES (?, ?, 1)
         ON CONFLICT(user_id, card_id) DO UPDATE SET quantity = 1`,
        [userId, cardId]
      );

      // What the line said is logged next to what it resolved to. A wrong set
      // code is invisible once it has become a printing id — the only way to
      // see that "Lightning Bolt (M10) 146" was entered and "Lightning Bolt
      // (LEA) 161" was stored is to keep both.
      recordInventoryChange({
        userId,
        actorUserId: context.actorUserId ?? userId,
        printingId: printing.id,
        isFoil,
        condition,
        before: existing?.quantity || 0,
        after: (existing?.quantity || 0) + quantity,
        source,
        detail: {
          batchId,
          entered: {
            cardName: item.cardName ?? null,
            setCode: item.setCode ?? null,
            collectorNumber: item.collectorNumber ?? null,
            quantity,
            isFoil: !!isFoil,
          },
        },
      });

      results.added += quantity;
      const described = describeAddedPrinting(printing.id, isFoil, quantity);
      if (described) results.cards.push({ ...described, condition });
    } catch (error) {
      results.failed++;
      results.errors.push({ cardName: item.cardName, error: error.message });
    }
  }

  // Handed back so the import's own result can link straight to the batch it
  // just wrote, rather than making the user hunt for it by timestamp.
  return { ...results, batchId };
}

/**
 * How many copies of one printing and finish the user holds right now.
 */
function ownedQuantity(userId, printingId, isFoil) {
  return db.get(
    `SELECT SUM(quantity) AS quantity FROM owned_printings WHERE user_id = ? AND printing_id = ? AND is_foil = ?`,
    [userId, printingId, isFoil ? 1 : 0]
  )?.quantity || 0;
}

/**
 * Resolve bulk-remove lines without writing anything.
 *
 * Same shape as `resolveBulkAddItems`, plus what the collection actually
 * holds for each resolved line. Removal is the destructive direction, so the
 * preview has to be able to say "you own 1 of the 4 this line takes away"
 * before the confirmation is answered.
 */
export function resolveBulkRemoveItems(userId, items) {
  return items.map((item) => {
    const quantity = item.quantity ?? 1;
    const isFoil = !!item.isFoil;

    let resolved;
    try {
      resolved = resolveBulkItem(item, { ownedBy: userId, isFoil });
    } catch (error) {
      resolved = { error: error.message };
    }

    if (resolved.error) {
      return {
        input: item,
        quantity,
        isFoil,
        resolved: false,
        error: resolved.error
      };
    }

    const owned = ownedQuantity(userId, resolved.printing.id, isFoil);

    return {
      input: item,
      quantity,
      isFoil,
      resolved: true,
      printingId: resolved.printing.id,
      cardName: resolved.cardName,
      setCode: resolved.setCode,
      collectorNumber: resolved.collectorNumber,
      owned,
      willRemove: Math.min(owned, quantity)
    };
  });
}

/**
 * Bulk remove cards from inventory — the mirror of `bulkAddToInventory`, and
 * the way back out of a paste that went into the wrong collection.
 *
 * Takes the same items and the same line formats. A line asking for more
 * copies than are owned removes what is there and reports the shortfall as a
 * warning rather than a failure: the point of the feature is to undo a bad
 * add, and stopping halfway through a hundred-line list because one line was
 * already corrected by hand helps nobody.
 */
export function bulkRemoveFromInventory(userId, items, context = {}) {
  const results = {
    removed: 0,
    failed: 0,
    errors: [],
    warnings: []
  };

  const batchId = context.batchId
    || `bulk-remove-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const source = context.source || 'bulk_remove';

  const describe = (item) => ({
    cardName: item.cardName,
    setCode: item.setCode,
    collectorNumber: item.collectorNumber
  });

  for (const item of items) {
    try {
      const { quantity = 1, isFoil = false } = item;
      const foilFlag = isFoil ? 1 : 0;

      const resolved = resolveBulkItem(item, { ownedBy: userId, isFoil });

      if (resolved.error) {
        results.failed++;
        results.errors.push({ ...describe(item), error: resolved.error });
        continue;
      }

      const { printing, cardId } = resolved;

      // A line may name a condition; without one it takes across conditions,
      // unrecorded copies first (REMOVAL_ORDER in shared/conditions.js).
      const hasCondition = item.condition !== undefined && item.condition !== null && item.condition !== '';
      const owned = hasCondition
        ? (db.get(
          `SELECT quantity FROM owned_printings
            WHERE user_id = ? AND printing_id = ? AND is_foil = ? AND condition = ?`,
          [userId, printing.id, foilFlag, normalizeCondition(item.condition, { strict: true })]
        )?.quantity || 0)
        : ownedQuantity(userId, printing.id, isFoil);

      if (owned <= 0) {
        results.failed++;
        results.errors.push({
          ...describe(item),
          error: `Not in your collection${isFoil ? ' as a foil' : ''}`
        });
        continue;
      }

      const taken = Math.min(owned, quantity);

      // takeOwnedCopies writes through setOwnedPrintingQuantity, which keeps
      // owned_cards in step and logs each condition's row with this batch.
      takeOwnedCopies(userId, printing.id, isFoil, taken, {
        ...(hasCondition ? { condition: item.condition } : {}),
        actorUserId: context.actorUserId ?? userId,
        source,
        detail: {
          batchId,
          entered: {
            cardName: item.cardName ?? null,
            setCode: item.setCode ?? null,
            collectorNumber: item.collectorNumber ?? null,
            quantity,
            isFoil: !!isFoil,
          },
        },
      });

      if (taken < quantity) {
        results.warnings.push({
          ...describe(item),
          requested: quantity,
          removed: taken,
          message: `Only ${taken} of ${quantity} copies were in your collection`
        });
      }

      results.removed += taken;
    } catch (error) {
      results.failed++;
      results.errors.push({ cardName: item.cardName, error: error.message });
    }
  }

  return { ...results, batchId };
}

/**
 * Regrade from a pasted list — "Update condition only" in Bulk Add.
 *
 * Each line says "N copies of this card, which I already own, are in this
 * condition": `2 Lightning Bolt (M10) 146 *HP*`. Nothing is ever added; a
 * line asking for copies the collection does not hold reports the shortfall.
 *
 * Which copies move, in order:
 *  1. copies already at the line's condition count first and do not move, so
 *     pasting the same list twice changes nothing the second time;
 *  2. copies with no condition recorded;
 *  3. only with `includeGraded`, copies graded something else (worst first,
 *     REMOVAL_ORDER) — by default hand grading is never undone, the same rule
 *     as `setConditionForCards`.
 * A line with no collector number may land on any owned printing of the card
 * (narrowed to the set when one is given), the printing held most first.
 *
 * Lines are planned in order against a running tally, so two lines naming the
 * same card cannot both claim the same copies. `dryRun` returns the plan
 * without writing; otherwise every move goes through `changeOwnedCondition`
 * under one `batchId`, source `bulk_condition`, in one transaction.
 */
export function regradeFromList(userId, items, { includeGraded = false, dryRun = false } = {}) {
  const batchId = `bulk-condition-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  // Unclaimed copies per owned row, `${printingId}|${foil}|${condition}`.
  // Filled from the database the first time a printing is looked at.
  const avail = new Map();
  const totals = new Map(); // `${printingId}|${foil}` → copies across conditions
  const loaded = new Set();
  const load = (printingId, foil) => {
    const key = `${printingId}|${foil}`;
    if (loaded.has(key)) return;
    loaded.add(key);
    const rows = db.all(
      `SELECT condition, quantity FROM owned_printings
        WHERE user_id = ? AND printing_id = ? AND is_foil = ? AND quantity > 0`,
      [userId, printingId, foil]
    );
    let total = 0;
    for (const r of rows) {
      avail.set(`${key}|${r.condition}`, r.quantity);
      total += r.quantity;
    }
    totals.set(key, total);
  };

  const lines = items.map((item) => {
    const quantity = Math.max(1, parseInt(item.quantity ?? 1, 10) || 1);
    const isFoil = !!item.isFoil;
    const foil = isFoil ? 1 : 0;
    const line = {
      input: {
        cardName: item.cardName ?? null,
        setCode: item.setCode ?? null,
        collectorNumber: item.collectorNumber ?? null,
      },
      quantity,
      isFoil,
      condition: null,
      cardName: item.cardName ?? null,
      already: 0,
      moves: [],
      done: 0,
      problem: null,
    };

    let dest;
    try {
      dest = normalizeCondition(item.condition, { strict: true });
    } catch (error) {
      line.problem = error.message;
      return line;
    }
    if (!dest) {
      line.problem = 'No condition on this line — add *NM*, *LP*, *MP*, *HP* or *DMG*';
      return line;
    }
    line.condition = dest;

    let resolved;
    try {
      resolved = resolveBulkItem(item, { ownedBy: userId, isFoil });
    } catch (error) {
      resolved = { error: error.message };
    }
    if (resolved.error) {
      line.problem = resolved.error;
      return line;
    }
    line.cardName = resolved.cardName;

    // Which owned printings this line may take from.
    const exact = !!(item.setCode && item.collectorNumber);
    const setCode = item.setCode ? item.setCode.toUpperCase() : null;
    const printings = exact
      ? [{ id: resolved.printing.id, set_code: resolved.printing.set_code, collector_number: resolved.printing.collector_number }]
      : db.all(`
          SELECT DISTINCT p.id, p.set_code, p.collector_number
            FROM owned_printings op
            JOIN printings p ON p.id = op.printing_id
           WHERE op.user_id = ? AND op.is_foil = ? AND op.quantity > 0 AND p.card_id = ?
             ${setCode ? 'AND p.set_code = ?' : ''}
        `, setCode ? [userId, foil, resolved.cardId, setCode] : [userId, foil, resolved.cardId]);

    for (const p of printings) load(p.id, foil);
    printings.sort((a, b) => (totals.get(`${b.id}|${foil}`) - totals.get(`${a.id}|${foil}`)) || (a.id - b.id));

    const owned = printings.reduce((n, p) => n + (totals.get(`${p.id}|${foil}`) || 0), 0);
    if (exact) {
      line.setCode = resolved.setCode;
      line.collectorNumber = resolved.collectorNumber;
    }
    if (owned === 0) {
      line.problem = `Not in your collection${isFoil ? ' as a foil' : ''}`;
      return line;
    }

    let need = quantity;
    const take = (p, condition, isMove) => {
      if (need <= 0) return;
      const key = `${p.id}|${foil}|${condition}`;
      const n = Math.min(need, avail.get(key) || 0);
      if (n <= 0) return;
      avail.set(key, avail.get(key) - n);
      need -= n;
      if (isMove) {
        line.moves.push({ printingId: p.id, setCode: p.set_code, collectorNumber: p.collector_number, from: condition, count: n });
      } else {
        line.already += n;
      }
    };

    for (const p of printings) take(p, dest, false);
    for (const p of printings) take(p, '', true);
    let gradedLeft = 0;
    for (const condition of REMOVAL_ORDER) {
      if (condition === '' || condition === dest) continue;
      for (const p of printings) {
        if (includeGraded) take(p, condition, true);
        gradedLeft += avail.get(`${p.id}|${foil}|${condition}`) || 0;
      }
    }

    line.done = quantity - need;
    if (need > 0) {
      line.problem = `Only ${line.done} of ${quantity} could be marked ${dest}`
        + (!includeGraded && gradedLeft > 0
          ? ` — ${gradedLeft} more ${gradedLeft === 1 ? 'is' : 'are'} already graded something else`
          : '');
    }
    return line;
  });

  const regraded = lines.reduce((n, l) => n + l.moves.reduce((m, mv) => m + mv.count, 0), 0);
  const summary = {
    lines,
    regraded,
    already: lines.reduce((n, l) => n + l.already, 0),
    problems: lines.filter((l) => l.problem).length,
    batchId,
    dryRun,
  };
  if (dryRun || regraded === 0) return summary;

  db.transaction(() => {
    for (const line of lines) {
      for (const move of line.moves) {
        changeOwnedCondition(userId, move.printingId, line.isFoil, move.from, line.condition, {
          quantity: move.count,
          source: 'bulk_condition',
          actorUserId: userId,
          detail: { batchId, entered: { ...line.input, quantity: line.quantity, isFoil: line.isFoil } },
        });
      }
    }
  });
  return summary;
}

/**
 * The collection as a pasteable card list.
 *
 * This is the mirror of bulk add, and the two are held to a round trip: what
 * comes out of here goes back into `parseCardLine` and lands on the rows it
 * came from. That is the whole reason the line shapes here are not invented —
 * every one of them is a format documented at the top of
 * `src/shared/cardLines.js`, and a change there this file does not follow
 * breaks the round trip silently, because an export that is never re-imported
 * looks perfect.
 *
 * Two shapes, because the export answers two different questions:
 *
 *   'precise'  one line per owned row — "4 Lightning Bolt (M21) 137". Restores
 *              the exact printings, which is what a move between instances or
 *              a hand-checkable backup needs.
 *   'simple'   quantities summed per card — "4 Lightning Bolt". Loses which
 *              printing, which is what a paste into Moxfield or a deck list
 *              wants, since those care about the card and not the art.
 *
 *   'moxfield' Moxfield's collection CSV, the columns of their own "haves"
 *              export, so it uploads through Moxfield's collection import.
 *              One row per owned row, like 'precise'. See `moxfieldCsv`.
 *   'manabox'  ManaBox's collection CSV, the columns of their own export.
 *              One row per owned row. See `manaboxCsv`.
 *
 * Foils stay on their own line in **both** shapes, marked `*F*`. Finish is half
 * the unique key of `owned_printings`, so folding a foil in with its non-foil
 * would not merely lose a detail — it would re-import as the wrong rows.
 */
export function exportInventory(userId, { shape = 'precise', condition = 'all', availableOnly = false } = {}) {
  let rows = db.all(`
    SELECT
      c.id AS card_id,
      p.id AS printing_id,
      p.uuid AS printing_uuid,
      c.name,
      p.set_code,
      p.collector_number,
      op.is_foil,
      op.condition,
      op.quantity,
      op.updated_at,
      op.created_at,
      p.language,
      p.rarity,
      p.scryfall_id,
      s.name AS set_name
    FROM owned_printings op
    JOIN printings p ON op.printing_id = p.id
    JOIN cards c ON p.card_id = c.id
    LEFT JOIN sets s ON s.code = p.set_code
    WHERE op.user_id = ? AND op.quantity > 0
    ORDER BY c.name COLLATE NOCASE, p.set_code, p.collector_number, op.is_foil, op.condition
  `, [userId]);

  // Deducted before the condition filter: a deck's claim on a card is on the
  // card, not on one condition's row, so filtering first would let a claim
  // vanish along with the rows it should have come out of.
  if (availableOnly) rows = withoutCommittedCopies(userId, rows);
  if (condition !== 'all') {
    const code = condition === 'unrecorded' ? '' : condition;
    rows = rows.filter((row) => row.condition === code);
  }

  const foilMark = (isFoil) => (isFoil ? ' *F*' : '');
  // Precise lines name the condition (see cardLines.js), so the export pastes
  // back into Bulk Add without losing it. Simple lines are summed per card
  // and finish, where a single condition would be a claim they cannot make.
  const conditionMark = (code) => (code ? ` *${code}*` : '');
  let lines;

  if (shape === 'moxfield' || shape === 'manabox') {
    const copies = rows.reduce((sum, row) => sum + row.quantity, 0);
    const cards = new Set(rows.map((row) => row.name)).size;
    const text = shape === 'moxfield' ? moxfieldCsv(rows) : manaboxCsv(rows);
    return { shape, text, lines: rows.length, cards, copies };
  }

  if (shape === 'simple') {
    // Summed per card and finish. A Map preserves the ORDER BY above, so the
    // list stays alphabetical without being sorted a second time.
    const totals = new Map();
    for (const row of rows) {
      const key = `${row.name}:${row.is_foil ? 1 : 0}`;
      const seen = totals.get(key);
      if (seen) seen.quantity += row.quantity;
      else totals.set(key, { name: row.name, isFoil: !!row.is_foil, quantity: row.quantity });
    }
    lines = [...totals.values()].map((c) => `${c.quantity} ${c.name}${foilMark(c.isFoil)}`);
  } else {
    lines = rows.map((row) => {
      // The collector number is optional in the Moxfield form, and a printing
      // recorded without one still has to come out re-importable.
      const set = `(${String(row.set_code).toUpperCase()})`;
      const collector = row.collector_number ? ` ${row.collector_number}` : '';
      return `${row.quantity} ${row.name} ${set}${collector}${foilMark(row.is_foil)}${conditionMark(row.condition)}`;
    });
  }

  const copies = rows.reduce((sum, row) => sum + row.quantity, 0);
  const cards = new Set(rows.map((row) => row.name)).size;

  // A `//` header, which `parseCardLine` drops, so the text stays a valid
  // paste. Worth the two lines: a list found on a disk a year later is
  // otherwise undated and unlabelled.
  const header = [
    `// Deck Lotus collection export - ${new Date().toISOString().slice(0, 10)}`,
    `// ${cards} cards, ${copies} copies, ${shape} format${condition === 'all' ? '' : `, condition ${condition}`}${availableOnly ? ', available only (not in decks or lent out)' : ''}`,
  ];

  return {
    shape,
    text: [...header, ...lines].join('\n'),
    lines: lines.length,
    cards,
    copies,
  };
}

/**
 * The export's "available only" rows: each card's owned copies less what its
 * real (non-proxy) decks list and what is out on a live loan — the same
 * owned − in decks − lent out the Inventory page shows, so the two agree on
 * the total per card. Availability is per card, so a claim is taken first
 * from the exact printing and finish it names, and any remainder (a deck
 * listing a printing the user holds under another) from the card's other
 * rows, unrecorded and worst condition first so the best copies stay listed.
 */
function withoutCommittedCopies(userId, rows) {
  const left = rows.map((row) => ({ ...row }));
  const deckClaims = db.all(`
    SELECT p.card_id, dc.printing_id, dc.is_foil, SUM(dc.quantity) AS quantity
    FROM deck_cards dc
    JOIN decks d ON d.id = dc.deck_id
    JOIN printings p ON p.id = dc.printing_id
    WHERE d.user_id = ? AND d.is_proxy = 0
    GROUP BY dc.printing_id, dc.is_foil
  `, [userId]);
  const loanClaims = db.all(`
    SELECT p.card_id, p.id AS printing_id, SUM(cl.quantity) AS quantity
    FROM card_loans cl
    JOIN printings p ON p.uuid = cl.printing_uuid
    WHERE cl.lender_user_id = ? AND cl.status IN ${LIVE_LOANS}
    GROUP BY p.id
  `, [userId]);

  const conditionRank = (code) => {
    const order = ['', 'DMG', 'HP', 'MP', 'LP', 'NM'];
    const i = order.indexOf(code || '');
    return i === -1 ? 0 : i;
  };
  const byCard = new Map();
  for (const row of left) {
    if (!byCard.has(row.card_id)) byCard.set(row.card_id, []);
    byCard.get(row.card_id).push(row);
  }
  for (const list of byCard.values()) {
    list.sort((a, b) => conditionRank(a.condition) - conditionRank(b.condition));
  }

  const take = (candidates, amount) => {
    for (const row of candidates) {
      if (amount <= 0) break;
      const n = Math.min(row.quantity, amount);
      row.quantity -= n;
      amount -= n;
    }
    return amount;
  };
  const leftovers = [];
  for (const claim of deckClaims) {
    const list = byCard.get(claim.card_id) || [];
    const rest = take(list.filter((r) => r.printing_id === claim.printing_id && !!r.is_foil === !!claim.is_foil), claim.quantity);
    if (rest > 0) leftovers.push({ card_id: claim.card_id, quantity: rest });
  }
  for (const claim of loanClaims) {
    const list = byCard.get(claim.card_id) || [];
    const rest = take(list.filter((r) => r.printing_id === claim.printing_id), claim.quantity);
    if (rest > 0) leftovers.push({ card_id: claim.card_id, quantity: rest });
  }
  for (const claim of leftovers) take(byCard.get(claim.card_id) || [], claim.quantity);

  return left.filter((row) => row.quantity > 0);
}

const MOXFIELD_COLUMNS = [
  'Count', 'Tradelist Count', 'Name', 'Edition', 'Condition', 'Language', 'Foil',
  'Tags', 'Last Modified', 'Collector Number', 'Alter', 'Proxy', 'Purchase Price',
];

// `printings.language` may hold a code (the column defaults to 'en');
// Moxfield wants the name. Anything else passes through as stored.
const MOXFIELD_LANGUAGES = {
  en: 'English', es: 'Spanish', fr: 'French', de: 'German', it: 'Italian',
  pt: 'Portuguese', ja: 'Japanese', ko: 'Korean', ru: 'Russian',
  zhs: 'Chinese Simplified', zht: 'Chinese Traditional',
};

/**
 * Rows as Moxfield's collection CSV, matching the header of a file exported
 * from Moxfield itself — every field quoted, as theirs are.
 *
 * Moxfield has no "not recorded" condition, so an unrecorded copy goes out as
 * Near Mint, which is also what Moxfield assumes for a new card. Tradelist
 * Count is 0: an export is not a decision to offer the whole collection for
 * trade. No `//` header — it would be read as a card row.
 */
function moxfieldCsv(rows) {
  const quote = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;
  const lines = rows.map((row) => [
    row.quantity,
    0,
    row.name,
    String(row.set_code).toLowerCase(),
    conditionLabel(row.condition) || 'Near Mint',
    MOXFIELD_LANGUAGES[row.language] || row.language || 'English',
    row.is_foil ? 'foil' : '',
    '',
    row.updated_at ? `${row.updated_at}.000000` : '',
    row.collector_number || '',
    'False',
    'False',
    '',
  ].map(quote).join(','));
  return [MOXFIELD_COLUMNS.map(quote).join(','), ...lines].join('\n');
}

const MANABOX_COLUMNS = [
  'Name', 'Set code', 'Set name', 'Collector number', 'Foil', 'Rarity', 'Quantity',
  'ManaBox ID', 'Scryfall ID', 'Purchase price', 'Misprint', 'Altered', 'Signed',
  'Condition', 'Language', 'Proxy', 'Purchase price currency', 'Added',
];

const MANABOX_CONDITIONS = {
  NM: 'near_mint', LP: 'lightly_played', MP: 'moderately_played', HP: 'heavily_played', DMG: 'damaged',
};

/**
 * Rows as ManaBox's collection CSV, matching the header of a file exported
 * from ManaBox — quoted only where a field needs it, as theirs are.
 *
 * ManaBox ID is ManaBox's own catalogue number, which we do not have; the
 * Scryfall ID beside it is what identifies the printing. Unrecorded condition
 * goes out as near_mint (ManaBox has no "unknown"), and purchase price is
 * blank because we do not record what was paid.
 */
function manaboxCsv(rows) {
  const field = (value) => {
    const text = String(value ?? '');
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  // SQLite's CURRENT_TIMESTAMP is UTC without a zone; ManaBox writes ISO with Z.
  const iso = (stamp) => (stamp ? `${String(stamp).replace(' ', 'T')}.000Z` : '');
  const lines = rows.map((row) => [
    row.name,
    String(row.set_code).toUpperCase(),
    row.set_name || '',
    row.collector_number || '',
    row.is_foil ? 'foil' : 'normal',
    row.rarity || '',
    row.quantity,
    '',
    row.scryfall_id || '',
    '',
    'false',
    'false',
    'false',
    MANABOX_CONDITIONS[row.condition] || 'near_mint',
    row.language || 'en',
    'false',
    '',
    iso(row.created_at),
  ].map(field).join(','));
  return [MANABOX_COLUMNS.join(','), ...lines].join('\n');
}

/**
 * Regrade many rows at once: the chosen cards (`cardIds`), or the whole
 * collection when `cardIds` is null.
 *
 * By default only copies with **no condition recorded** move. That is the
 * "my collection is new, call it all Near Mint" case, and it must not undo
 * grading someone already did by hand — a card they marked LP stays LP.
 * `overwrite` regrades every row instead.
 *
 * Each row goes through `changeOwnedCondition`, the same path as the card
 * page's dropdown, so merging and the audit trail behave identically; one
 * `batchId` covers the lot so the audit page can show it as a unit.
 */
export function setConditionForCards(userId, { cardIds = null, to, overwrite = false } = {}) {
  const dest = normalizeCondition(to, { strict: true });
  const batchId = `set-condition-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const ids = cardIds === null
    ? null
    : [...new Set(cardIds.map((id) => parseInt(id, 10)).filter(Number.isInteger))];
  if (ids && ids.length === 0) return { rows: 0, copies: 0, batchId };

  const rows = db.all(`
    SELECT op.printing_id, op.is_foil, op.condition, op.quantity
      FROM owned_printings op
      JOIN printings p ON p.id = op.printing_id
     WHERE op.user_id = ? AND op.quantity > 0 AND op.condition != ?
       ${overwrite ? '' : "AND op.condition = ''"}
       ${ids ? `AND p.card_id IN (${ids.map(() => '?').join(',')})` : ''}
  `, [userId, dest, ...(ids || [])]);

  let copies = 0;
  db.transaction(() => {
    for (const row of rows) {
      changeOwnedCondition(userId, row.printing_id, !!row.is_foil, row.condition, dest, {
        source: 'bulk_condition',
        detail: { batchId },
      });
      copies += row.quantity;
    }
  });

  return { rows: rows.length, copies, batchId };
}

/**
 * Every card the user could put in a *new* deck, with copies free to spend.
 *
 * The deck generator needs the whole pool at once rather than a page of it,
 * and it needs one row per card rather than per printing — it chooses cards,
 * and binding them to printings is a later step.
 *
 * `available` is where the care is. A generated deck is an idea (see
 * `deckPriority.js`), so it may only claim copies that decks *at least as
 * committed as an idea* have not already taken — which is every deck except
 * retired ones. Counting all decks would make a collection look emptier than
 * it is; counting none would propose decks built out of sleeved ones.
 *
 * Basic lands are excluded outright. They are free and unlimited, the mana
 * base adds them by name, and leaving them in a pool sorted by availability
 * would let them win slots they are not competing for.
 *
 * `includeCommitted` widens `available` to every copy owned, and it defaults
 * to **on**, which is worth explaining because the strict reading is the more
 * obviously correct one.
 *
 * The strict reading answers "what could I build without touching anything I
 * have already built", and for most collections the answer is "not much". Four
 * finished Commander decks account for half the cards in the fixture; with
 * them held back the generator finds no theme dense enough to build around and
 * reports gaps in every role, which reads as a broken feature rather than as
 * an honest account of a full shelf. Somebody sitting down to design a deck is
 * usually willing to take a card out of another one, and would rather be shown
 * the deck and told what it would cost.
 *
 * Nothing is taken. `committed` comes back on every row either way, so a
 * caller can say which cards would have to come out of an existing deck, and
 * an accepted deck is an idea — per `deckPriority.js` an idea's claim yields
 * to every deck above it, so proposing a card cannot make a built deck report
 * as short. Pass `false` for the strict reading.
 */
/**
 * The copy of a card a generated deck should be built out of.
 *
 * One column at a time, because a scalar subquery returns one value and the
 * printing and the finish have to come from the *same* row — picking them
 * independently is how a deck ends up claiming a non-foil copy of a card
 * somebody owns only in foil. Both subqueries carry the identical ORDER BY so
 * they cannot disagree about which row they mean.
 *
 * The order is a judgement, and these are the reasons:
 *
 *   is_foil    Non-foil first. Finish is half the unique key of
 *              `owned_printings`, so this is not cosmetic — writing the wrong
 *              one claims a copy that does not exist. Beyond correctness,
 *              quietly sleeving somebody's foils into a deck a program
 *              invented is presumptuous.
 *   price      Cheapest first, so the expensive printing stays free to sell or
 *              trade and the bulk copy goes in the deck. `cheapestPrintingOf`
 *              in shoppingService already means "what this card costs" the
 *              same way.
 *   id         A stable tiebreak, so the same collection proposes the same
 *              deck twice.
 *
 * The old expression was MIN(printing_id) over owned printings, which is
 * whichever row happened to be inserted first. Measured against the fixture it
 * chose a printing with no non-foil copy for 32 of one collection's 538 cards.
 */
const BEST_OWNED_COPY = (column) => `(
  SELECT ${column.includes('.') ? column : `op2.${column}`}
    FROM owned_printings op2
    JOIN printings p2 ON p2.id = op2.printing_id
   WHERE p2.card_id = c.id AND op2.user_id = ? AND op2.quantity > 0
   ORDER BY
     op2.is_foil ASC,
     COALESCE((
       SELECT pr.price FROM prices pr
        WHERE pr.printing_uuid = p2.uuid
          AND pr.provider = 'tcgplayer'
          AND pr.price_type = CASE WHEN op2.is_foil = 1 THEN 'foil' ELSE 'normal' END
        LIMIT 1
     ), 999999) ASC,
     p2.id ASC
   LIMIT 1
)`;

/**
 * The cards a generated deck may be built from.
 *
 * `exceptDeckId` is what makes revising a deck different from building one.
 * A deck's own cards are committed to it, so without this a revision proposes
 * a deck out of everything *except* the cards already sleeved into the deck
 * being revised — the opposite of what was asked for. Excluding it from the
 * committed count hands those copies back, and `in_deck` says which ones they
 * are so the ranking can prefer leaving them where they are.
 */
export function getGeneratorPool(userId, { includeCommitted = true, exceptDeckId = null, releaseDeckIds = [] } = {}) {
  // `available` is computed in an outer select because SQLite cannot see one
  // column alias from another expression in the same SELECT list, and both
  // `owned` and `committed` are needed to work it out.
  // Lent copies come off in both modes. "Use cards in my other decks" is
  // about borrowing from yourself; a copy on loan is in somebody else's
  // hands, and a deck proposed around it cannot be sleeved.
  const available = includeCommitted ? 'owned - lent' : 'owned - committed - lent';

  // Two clauses rather than one binding used twice: SQLite takes bindings
  // positionally here, and a clause that vanishes has to take its binding
  // with it.
  const notThisDeck = exceptDeckId == null ? '' : 'AND d.id != ?';

  // Decks the user has said may be raided, for the in-between reading: a
  // half-built deck whose cards were never pulled costs nothing to borrow
  // from, while a sleeved one does. Their copies stop counting as committed,
  // exactly like the deck being revised. Meaningless when everything is open.
  const released = includeCommitted
    ? []
    : [...new Set((releaseDeckIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const notReleased = released.length ? `AND d.id NOT IN (${released.map(() => '?').join(',')})` : '';

  return db.all(`
    SELECT *, ${available} AS available FROM (
    SELECT
      c.id AS card_id,
      c.name,
      c.mana_cost,
      c.cmc,
      c.colors,
      c.color_identity,
      c.type_line,
      c.oracle_text,
      c.subtypes,
      c.supertypes,
      c.keywords,
      c.power,
      c.toughness,
      c.legalities,
      c.edhrec_rank,
      ${BEST_OWNED_COPY('printing_id')} AS printing_id,
      ${BEST_OWNED_COPY('is_foil')} AS is_foil,
      -- The art of the same copy the deck would be built from, so the
      -- commander gallery shows the printing you actually own rather than
      -- whichever one the card table lists first.
      ${BEST_OWNED_COPY('p2.image_url')} AS image_url,
      COALESCE((
        SELECT SUM(dc.quantity)
          FROM deck_cards dc
          JOIN printings dp ON dc.printing_id = dp.id
          JOIN decks d ON dc.deck_id = d.id
         WHERE d.user_id = ?
           AND d.is_proxy = 0
           AND dp.card_id = c.id
           AND ${deckPrioritySql('d')} <= ${DECK_PRIORITY.idea}
           ${notThisDeck}
           ${notReleased}
      ), 0) AS committed,
      -- Copies of this card already in the deck being revised, mainboard and
      -- sideboard alike. Zero for every card when nothing is being revised.
      ${exceptDeckId == null ? '0' : `COALESCE((
        SELECT SUM(dc.quantity)
          FROM deck_cards dc
          JOIN printings dp ON dc.printing_id = dp.id
         WHERE dc.deck_id = ?
           AND dp.card_id = c.id
      ), 0)`} AS in_deck,
      COALESCE((
        SELECT SUM(cl.quantity)
          FROM card_loans cl
          JOIN printings lp ON lp.uuid = cl.printing_uuid
         WHERE cl.lender_user_id = ?
           AND lp.card_id = c.id
           AND cl.status IN ${LIVE_LOANS}
      ), 0) AS lent,
      COALESCE(SUM(op.quantity), 0) AS owned
    FROM cards c
    JOIN printings p ON p.card_id = c.id
    JOIN owned_printings op ON op.printing_id = p.id
    WHERE op.user_id = ?
      AND NOT ${isBasicLandSql('c')}
    GROUP BY c.id
    )
    WHERE available > 0
  `,
  // In the order the placeholders appear: the printing subquery, the finish
  // subquery, the image subquery, the committed-elsewhere subquery and the
  // deck it excludes, the in-this-deck subquery, and the owned-by filter. The
  // two deck ids are conditional and drop out together with their clauses.
  [
    userId, userId, userId,
    userId, ...(exceptDeckId == null ? [] : [exceptDeckId]), ...released,
    ...(exceptDeckId == null ? [] : [exceptDeckId]),
    userId, // lent out
    userId,
  ]);
}

/**
 * Get sets that the user owns cards from (for filtering)
 */
export function getOwnedSets(userId) {
  return db.all(`
    SELECT DISTINCT s.code, s.name, s.release_date,
      (SELECT COUNT(*) FROM owned_printings op2
       JOIN printings p2 ON op2.printing_id = p2.id
       WHERE op2.user_id = ? AND p2.set_code = s.code) as owned_count
    FROM sets s
    WHERE s.code IN (
      SELECT DISTINCT p.set_code
      FROM owned_printings op
      JOIN printings p ON op.printing_id = p.id
      WHERE op.user_id = ?
    )
    ORDER BY s.release_date DESC, s.name
  `, [userId, userId]);
}

/**
 * Basic lands are exempt from availability accounting. Nobody tracks how many
 * Islands they own, and a deck asking for 24 of them is not over-allocated.
 */
const IS_BASIC_LAND = isBasicLandSql('c');


/**
 * The availability calculation, as a CTE other queries can build on.
 *
 * Ends with an `availability` table holding one row per printing-and-finish,
 * carrying enough card detail to render a list without a second query.
 * Expects nine leading parameters, in order:
 *   userId, userId, userId (borrowed keys), currentDeckId, currentDeckId, userId,
 *   userId (lent), userId (borrowed), userId
 */
const AVAILABILITY_CTE = `
  WITH keys AS (
    SELECT printing_id, is_foil FROM owned_printings WHERE user_id = ?
    UNION
    SELECT dc.printing_id, dc.is_foil
      FROM deck_cards dc
      JOIN decks d ON d.id = dc.deck_id
     WHERE d.user_id = ?
    UNION
    SELECT bp.id, cl.is_foil
      FROM card_loans cl
      JOIN printings bp ON bp.uuid = cl.printing_uuid
     WHERE cl.borrower_user_id = ?
       AND cl.status IN ${LIVE_LOANS}
  ),
  usage AS (
    SELECT dc.printing_id,
           dc.is_foil,
           SUM(CASE WHEN dc.deck_id =  ? THEN dc.quantity ELSE 0 END) AS in_this_deck,
           SUM(CASE WHEN dc.deck_id <> ? AND d.is_proxy = 0 THEN dc.quantity ELSE 0 END) AS committed
      FROM deck_cards dc
      JOIN decks d ON d.id = dc.deck_id
     WHERE d.user_id = ?
     GROUP BY dc.printing_id, dc.is_foil
  ),
  -- Copies lent out on a live loan. Still owned, but not in the box, so they
  -- come off \`free\` the same way copies in other decks do — otherwise the
  -- builder offers a card that is sitting in somebody else's deck.
  lent AS (
    SELECT lp.id AS printing_id, cl.is_foil, SUM(cl.quantity) AS lent
      FROM card_loans cl
      JOIN printings lp ON lp.uuid = cl.printing_uuid
     WHERE cl.lender_user_id = ?
       AND cl.status IN ${LIVE_LOANS}
     GROUP BY lp.id, cl.is_foil
  ),
  -- Copies borrowed on a live loan: in hand, so a deck can use them, but never
  -- added to \`owned\`. The lender's row is the only one that counts the card.
  borrowed AS (
    SELECT bp.id AS printing_id, cl.is_foil, SUM(cl.quantity) AS borrowed,
           GROUP_CONCAT(DISTINCT u.username) AS borrowed_from
      FROM card_loans cl
      JOIN printings bp ON bp.uuid = cl.printing_uuid
      JOIN users u ON u.id = cl.lender_user_id
     WHERE cl.borrower_user_id = ?
       AND cl.status IN ${LIVE_LOANS}
     GROUP BY bp.id, cl.is_foil
  ),
  availability AS (
    SELECT
      k.printing_id,
      k.is_foil,
      c.id   AS card_id,
      c.name AS card_name,
      c.name_normalized,
      c.mana_cost,
      c.cmc,
      c.colors,
      c.color_identity,
      c.type_line,
      c.subtypes,
      c.keywords,
      c.oracle_text,
      c.legalities,
      p.set_code,
      p.collector_number,
      p.rarity,
      p.image_url,
      COALESCE(o.quantity, 0)     AS owned,
      COALESCE(u.committed, 0)    AS committed,
      COALESCE(u.in_this_deck, 0) AS in_this_deck,
      COALESCE(l.lent, 0)         AS lent,
      COALESCE(b.borrowed, 0)     AS borrowed,
      b.borrowed_from,
      CASE WHEN ${IS_BASIC_LAND} THEN 1 ELSE 0 END AS is_basic_land
    FROM keys k
    -- CROSS JOIN pins the join order: start from the collection. Left to choose,
    -- SQLite may walk every card in name order to save a sort, scanning the whole
    -- collection for each one, which takes minutes and blocks the server.
    CROSS JOIN printings p ON p.id = k.printing_id
    CROSS JOIN cards c ON c.id = p.card_id
    -- Summed across conditions: joined raw, a printing held at two grades came
    -- back as two rows, each charged with every deck and loan.
    LEFT JOIN (
      SELECT printing_id, is_foil, SUM(quantity) AS quantity
        FROM owned_printings
       WHERE user_id = ?
       GROUP BY printing_id, is_foil
    ) o
      ON o.printing_id = k.printing_id AND o.is_foil = k.is_foil
    LEFT JOIN usage u
      ON u.printing_id = k.printing_id AND u.is_foil = k.is_foil
    LEFT JOIN lent l
      ON l.printing_id = k.printing_id AND l.is_foil = k.is_foil
    LEFT JOIN borrowed b
      ON b.printing_id = k.printing_id AND b.is_foil = k.is_foil
  )
`;

/** -1 never matches a real deck id, so a null deckId needs no NULL handling. */
function availabilityParams(userId, deckId) {
  const currentDeck = deckId ?? -1;
  return [userId, userId, userId, currentDeck, currentDeck, userId, userId, userId, userId];
}

/** Shape one availability row for callers. */
function toAvailability(row) {
  const unlimited = row.is_basic_land === 1;

  return {
    printingId: row.printing_id,
    isFoil: row.is_foil === 1,
    cardId: row.card_id,
    cardName: row.card_name,
    setCode: row.set_code,
    collectorNumber: row.collector_number,
    owned: row.owned,
    committed: row.committed,
    inThisDeck: row.in_this_deck,
    lent: row.lent || 0,
    borrowed: row.borrowed || 0,
    borrowedFrom: row.borrowed_from ? row.borrowed_from.split(',') : [],
    // Negative means over-allocated across decks — reported, never blocked.
    free: unlimited ? null : row.owned + (row.borrowed || 0) - row.committed - row.in_this_deck - (row.lent || 0),
    unlimited
  };
}

/** Stable key for one printing in one finish. */
export function availabilityKey(printingId, isFoil) {
  return `${printingId}:${isFoil ? 1 : 0}`;
}

/**
 * How many copies of each printing-and-finish the user can still spend.
 *
 * Allocation is advisory: `free` is allowed to go negative, and that is the
 * point. Listing the same card in three decks is normal collection behaviour,
 * not an error, so this reports the shortfall and leaves the decision to the
 * user rather than clamping quantities.
 *
 * `committed` deliberately excludes `deckId`, so the deck being edited is
 * counted once — as `inThisDeck` — instead of appearing to compete with
 * itself.
 *
 * Covers every printing the user owns, plus any the deck lists but they do not
 * own (which come back owned: 0 and free negative).
 */
export function getAvailability(userId, deckId = null, printingIds = null) {
  const filter = printingIds && printingIds.length > 0
    ? `WHERE printing_id IN (${printingIds.map(() => '?').join(', ')})`
    : '';

  const rows = db.all(
    `${AVAILABILITY_CTE}
     SELECT * FROM availability
     ${filter}
     ORDER BY card_name, set_code, collector_number, is_foil`,
    [...availabilityParams(userId, deckId), ...(filter ? printingIds : [])]
  );

  return rows.map(toAvailability);
}

/**
 * The same figures keyed by printing and finish, for callers rendering a list
 * and looking each row up as they go.
 */
export function getAvailabilityMap(userId, deckId = null, printingIds = null) {
  const map = new Map();

  for (const entry of getAvailability(userId, deckId, printingIds)) {
    map.set(availabilityKey(entry.printingId, entry.isFoil), entry);
  }

  return map;
}

const COLORS = ['W', 'U', 'B', 'R', 'G'];

/**
 * Cards in the collection within a typo's reach of the query, closest first.
 *
 * Scoped to the rows the panel's other filters already allow, so a fuzzy match
 * cannot smuggle in a card the user filtered out — or one they do not own.
 */
function fuzzyOwnedCardIds(baseParams, otherClauses, otherParams, normalizedName) {
  const { tolerance, minLength, likePatterns } = fuzzyPlan(normalizedName);
  const chunkFilter = likePatterns.map(() => 'name_normalized LIKE ?').join(' OR ');

  const clauses = [
    ...otherClauses,
    'LENGTH(name_normalized) >= ?',
    `(${chunkFilter})`
  ];

  const candidates = db.all(
    `${AVAILABILITY_CTE}
     SELECT DISTINCT card_id AS id, name_normalized AS text
       FROM availability
      WHERE ${clauses.join(' AND ')}
      LIMIT ?`,
    [...baseParams, ...otherParams, minLength, ...likePatterns, FUZZY_CANDIDATE_CAP]
  );

  return rankFuzzyCandidates(normalizedName, candidates, FUZZY_NAME_MATCHES, tolerance);
}

/** How many distinct cards a typo may resolve to before it stops being helpful. */
const FUZZY_NAME_MATCHES = 25;

/**
 * The feed behind the deck builder's inventory panel: owned printings, with
 * their availability and enough detail to render, narrowed by the filters the
 * builder offers.
 *
 * Filters here rather than in the client because the list is paginated — a
 * client-side filter would give the wrong totals and page through the wrong
 * rows.
 */
export function getBuilderInventory(userId, deckId, filters = {}) {
  const {
    name,
    type,
    subtype,
    text,
    ability,
    rarity,
    colors = [],
    colorMode = 'includes',
    colorIdentity,
    maxCmc,
    onlyFree = false,
    format,
    role,
    fitThemes = null,
    page = 1,
    limit = 60
  } = filters;

  const where = [];
  const params = [];

  // Only what they own or are borrowing — a deck card they have no copy of
  // belongs in the deck list, not in a panel offering cards to add.
  where.push('owned + borrowed > 0');

  // The name filter is kept out of `where` so the fuzzy fallback below can
  // swap it out for a card-id list while keeping every other filter intact.
  const normalizedName = name && name.trim() ? normalizeForSearch(name) : '';

  if (type && type.trim() && type !== 'all') {
    where.push('type_line LIKE ?');
    params.push(`%${type}%`);
  }

  // Rarity of the printing, so a card is offered at the rarity it is held in.
  if (rarity && rarity !== 'all') {
    where.push('rarity = ?');
    params.push(rarity);
  }

  const builderSubtypeFilter = subtypeFilterSql(subtype ? [subtype] : [], '');
  if (builderSubtypeFilter.clause) {
    where.push(builderSubtypeFilter.clause);
    params.push(...builderSubtypeFilter.params);
  }

  const builderTextFilter = cardTextFilterSql(text, ability ? [ability] : [], '');
  if (builderTextFilter.clause) {
    where.push(builderTextFilter.clause);
    params.push(...builderTextFilter.params);
  }

  // Colour filter, shared with the inventory page. A land counts as the colours
  // it produces rather than the colours it is, which is what makes "show me
  // blue lands" work at all.
  const builderColorFilter = colorFilterSql(colors, '', colorMode);
  if (builderColorFilter.clause) {
    where.push(builderColorFilter.clause);
    params.push(...builderColorFilter.params);
  }

  // Commander colour identity: every colour on the card must be one the
  // commander allows, so exclude any card carrying a colour outside the set.
  if (colorIdentity) {
    const allowed = String(colorIdentity).toUpperCase();
    for (const color of COLORS) {
      if (!allowed.includes(color)) {
        where.push(`(color_identity IS NULL OR color_identity NOT LIKE ?)`);
        params.push(`%${color}%`);
      }
    }
  }

  // Used by the curve suggestion to show what a top-heavy deck is short of.
  if (maxCmc !== undefined && maxCmc !== null && maxCmc !== '') {
    where.push('cmc <= ?');
    params.push(Number(maxCmc));
  }

  // What a card does, for the deck advisor's suggestions — "show me removal
  // that isn't creature removal" is not something the type and colour filters
  // can express. The SQL approximates the oracle-text predicate it is named
  // after; it only has to put plausible cards in front of someone.
  if (role && ROLE_FILTERS[role]) {
    where.push(ROLE_FILTERS[role].sql);
  }

  if (onlyFree) {
    where.push('(is_basic_land = 1 OR owned + borrowed - committed - in_this_deck - lent > 0)');
  }

  if (format && format.trim()) {
    // legalities is a JSON object built by the importer with lowercase format
    // keys and no whitespace, e.g. {"modern":"Legal",...}. Matching the pair as
    // text avoids depending on the JSON1 extension being compiled in.
    where.push('legalities LIKE ?');
    params.push(`%"${format.toLowerCase()}":"Legal"%`);
  }

  const baseParams = availabilityParams(userId, deckId);

  const buildWhere = (clauses) => (clauses.length ? `WHERE ${clauses.join(' AND ')}` : '');
  const countRows = (clauses, clauseParams) => db.get(
    `${AVAILABILITY_CTE} SELECT COUNT(*) AS total FROM availability ${buildWhere(clauses)}`,
    [...baseParams, ...clauseParams]
  ).total;

  const NAME_ORDER = 'card_name, set_code, collector_number, is_foil';

  // Substring match first, on the normalized name, so punctuation and accents
  // are optional.
  let clauses = normalizedName ? [...where, 'name_normalized LIKE ?'] : where;
  let queryParams = normalizedName ? [...params, `%${normalizedName}%`] : params;
  let order = NAME_ORDER;
  let total = countRows(clauses, queryParams);

  // Nothing contained what they typed, so assume a typo rather than a card
  // they do not own — matching how the card searches behave. The fallback
  // keeps every other filter, so it can only ever narrow.
  if (total === 0 && normalizedName) {
    const ids = fuzzyOwnedCardIds(baseParams, where, params, normalizedName);

    if (ids.length > 0) {
      const placeholders = ids.map(() => '?').join(', ');

      clauses = [...where, `card_id IN (${placeholders})`];
      queryParams = [...params, ...ids];
      // Closest match first, as the fuzzy pass ranked them.
      order = `CASE card_id ${ids.map((id, i) => `WHEN ${id} THEN ${i}`).join(' ')} ELSE ${ids.length} END, ${NAME_ORDER}`;
      total = countRows(clauses, queryParams);
    }
  }

  const whereSql = buildWhere(clauses);

  const offset = (page - 1) * limit;

  if (fitThemes && fitThemes.length > 0) {
    return fitFeed(db.all(
      `${AVAILABILITY_CTE} SELECT * FROM availability ${whereSql}`,
      [...baseParams, ...queryParams]
    ), fitThemes, { page, limit });
  }

  const rows = db.all(
    `${AVAILABILITY_CTE}
     SELECT * FROM availability
     ${whereSql}
     ORDER BY ${order}
     LIMIT ? OFFSET ?`,
    [...baseParams, ...queryParams, limit, offset]
  );

  return {
    items: rows.map(builderItem),
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit))
  };
}

/** The shape the builder panel renders one row as. */
function builderItem(row) {
  return {
    ...toAvailability(row),
    manaCost: row.mana_cost,
    cmc: row.cmc,
    colors: row.colors,
    colorIdentity: row.color_identity,
    typeLine: row.type_line,
    oracleText: row.oracle_text,
    rarity: row.rarity,
    imageUrl: row.image_url
  };
}

/**
 * The panel's "fits this deck" order: owned cards scored against the deck's
 * themes, best first.
 *
 * Scored the way the generator ranks a pool — the main theme counts double, so
 * a card serving both themes beats one serving either — and with the reason
 * spelled out per theme, because these are regular expressions over card text
 * and the person adding the card should be able to see what was matched.
 *
 * One row per card, not per printing: six printings of Thought Scour are one
 * suggestion. The printing kept is the one with the most copies free, so the
 * plus button spends a copy that is actually spare. Cards already in this deck
 * and cards fitting neither theme are left out — this is a list of what to
 * add. Paginated here rather than in SQL because the order is computed here.
 */
function fitFeed(rows, themes, { page, limit }) {
  const scored = new Map();

  for (const row of rows) {
    if (row.in_this_deck > 0 || row.is_basic_land) continue;

    const card = { ...row, name: row.card_name };
    const roles = themes.map((theme) => themeRole(card, theme));
    const score = roles.reduce((sum, role, i) => sum + (role ? FIT_WEIGHT[role] * (i === 0 ? 2 : 1) : 0), 0);
    if (score === 0) continue;

    const item = builderItem(row);
    const seen = scored.get(row.card_id);
    if (seen && seen.item.free >= item.free) continue;

    scored.set(row.card_id, {
      score,
      item: {
        ...item,
        fit: {
          score,
          reasons: themes
            .map((theme, i) => (roles[i] ? { label: theme.label, role: roles[i] } : null))
            .filter(Boolean)
        }
      }
    });
  }

  const ordered = [...scored.values()].sort((a, b) =>
    b.score - a.score
    // A card with a spare copy before one that would have to come out of
    // another deck.
    || Number(b.item.free > 0) - Number(a.item.free > 0)
    || (a.item.cmc ?? 0) - (b.item.cmc ?? 0)
    || String(a.item.cardName).localeCompare(String(b.item.cardName)));

  const total = ordered.length;
  return {
    items: ordered.slice((page - 1) * limit, page * limit).map((entry) => entry.item),
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit))
  };
}

/** Same weights as synergyScore: a card that is both is worth most. */
const FIT_WEIGHT = { both: 3, payoff: 2, enabler: 1 };

/**
 * What a collection wipe would take, without taking it.
 *
 * The confirmation is only meaningful if the person reading it is told the
 * size of the thing they are about to lose, so this is what the dialog quotes
 * back at them before they type anything.
 */
export function summarizeCollectionForClear(userId) {
  const totals = db.get(
    `SELECT COUNT(*) AS rows,
            COALESCE(SUM(op.quantity), 0) AS copies,
            COUNT(DISTINCT p.card_id) AS distinctCards,
            COALESCE(SUM(CASE WHEN op.is_foil = 1 THEN op.quantity ELSE 0 END), 0) AS foilCopies
       FROM owned_printings op
       JOIN printings p ON op.printing_id = p.id
      WHERE op.user_id = ?`,
    [userId]
  );

  // A wipe does not touch decks — they are lists, not ownership — but every
  // one of them is about to read as short of everything, and that surprise is
  // worth naming up front rather than discovering on the deck page.
  const decks = db.get(
    `SELECT COUNT(*) AS count FROM decks WHERE user_id = ?`,
    [userId]
  );

  const openTrades = db.get(
    `SELECT COUNT(*) AS count
       FROM trades
      WHERE status IN ('pending', 'awaiting_counter')
        AND (from_user_id = ? OR to_user_id = ?)`,
    [userId, userId]
  );

  return {
    rows: totals?.rows || 0,
    copies: totals?.copies || 0,
    distinctCards: totals?.distinctCards || 0,
    foilCopies: totals?.foilCopies || 0,
    deckCount: decks?.count || 0,
    openTrades: openTrades?.count || 0,
  };
}

/**
 * Empty a user's collection.
 *
 * Deliberately narrow: this removes owned copies and nothing else. Decks,
 * shopping list, found pile and audit history all survive, because none of
 * them is ownership — a deck is a list of cards you intend to play whether or
 * not you hold them today, and losing those alongside the collection would
 * make the wipe unrecoverable in the one way the audit log cannot fix.
 *
 * Every removed row is audited individually under a shared `batchId`, the same
 * way `bulkAddToInventory` stamps an import, so a wipe done in error can be
 * pulled back out of the history as one unit and re-entered. That is the point
 * of doing this row by row rather than as a single DELETE.
 *
 * Refused while a trade is open. An accepted trade moves both sides' rows
 * inside one transaction and would otherwise settle against a collection that
 * no longer holds what was promised; the person is asked to finish or cancel
 * the trade first rather than have it fail later for reasons they cannot see.
 */
export function clearCollection(userId, context = {}) {
  const summary = summarizeCollectionForClear(userId);

  if (summary.openTrades > 0) {
    const error = new Error(
      `You have ${summary.openTrades} open ${summary.openTrades === 1 ? 'trade' : 'trades'}. ` +
      'Finish or cancel them before clearing your collection.'
    );
    error.statusCode = 409;
    throw error;
  }

  const batchId = context.batchId
    || `clear-collection-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const source = context.source || 'bulk_remove';

  const rows = db.all(
    `SELECT id, printing_id, is_foil, quantity
       FROM owned_printings
      WHERE user_id = ?`,
    [userId]
  );

  db.transaction(() => {
    for (const row of rows) {
      db.run(`DELETE FROM owned_printings WHERE id = ?`, [row.id]);

      recordInventoryChange({
        userId,
        actorUserId: context.actorUserId ?? userId,
        printingId: row.printing_id,
        isFoil: !!row.is_foil,
        before: row.quantity,
        after: 0,
        source,
        detail: { batchId, reason: 'clear_collection' },
      });
    }

    // owned_cards is the legacy presence table and carries no quantity of its
    // own; with every printing gone there is nothing left for it to assert.
    db.run(`DELETE FROM owned_cards WHERE user_id = ?`, [userId]);
  });

  return { ...summary, batchId, removedRows: rows.length };
}

/**
 * Take every copy of the chosen cards out of the collection, in every
 * printing and finish — the "Remove" on the inventory page's select mode.
 *
 * Done here in one transaction, rather than as a loop of quantity-zero calls
 * from the browser, for two reasons. The loop set each printing without its
 * finish, so a card owned in foil and non-foil lost one row and kept the
 * other. And one removal is one mistake to undo: the rows share a `batchId`,
 * which is what lets the audit page hand them back as a single paste.
 */
export function removeCardsFromCollection(userId, cardIds, context = {}) {
  const ids = [...new Set(cardIds.map((id) => parseInt(id, 10)).filter(Number.isInteger))];

  const batchId = context.batchId
    || `remove-selected-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const source = context.source || 'bulk_remove';

  if (ids.length === 0) {
    return { removedCards: 0, removedCopies: 0, batchId };
  }

  const rows = db.all(
    `SELECT op.id, op.printing_id, op.is_foil, op.quantity, p.card_id
       FROM owned_printings op
       JOIN printings p ON p.id = op.printing_id
      WHERE op.user_id = ? AND p.card_id IN (${ids.map(() => '?').join(',')})`,
    [userId, ...ids]
  );

  let removedCopies = 0;

  db.transaction(() => {
    for (const row of rows) {
      db.run(`DELETE FROM owned_printings WHERE id = ?`, [row.id]);
      removedCopies += row.quantity;

      recordInventoryChange({
        userId,
        actorUserId: context.actorUserId ?? userId,
        printingId: row.printing_id,
        isFoil: !!row.is_foil,
        before: row.quantity,
        after: 0,
        source,
        detail: { batchId, reason: 'remove_selected' },
      });
    }

    db.run(
      `DELETE FROM owned_cards WHERE user_id = ? AND card_id IN (${ids.map(() => '?').join(',')})`,
      [userId, ...ids]
    );
  });

  return {
    removedCards: new Set(rows.map((row) => row.card_id)).size,
    removedCopies,
    batchId,
  };
}

/**
 * Every owned row with what can be sold from it, for an outside storefront
 * (ManaSlinger). One entry per printing, finish and condition, carrying the
 * Scryfall ID marketplaces key on. `sellable` is the row's share of the
 * printing's free copies — never cards a deck needs or a friend has on loan.
 */
export function getSellableInventory(userId) {
  const rows = db.all(`
    SELECT op.printing_id, op.is_foil, op.condition, op.quantity,
           c.name, p.set_code, s.name AS set_name, p.collector_number,
           p.rarity, p.scryfall_id, p.language, p.finishes, p.image_url
      FROM owned_printings op
      JOIN printings p ON p.id = op.printing_id
      JOIN cards c ON c.id = p.card_id
      LEFT JOIN sets s ON s.code = p.set_code
     WHERE op.user_id = ? AND op.quantity > 0
  `, [userId]);

  const availability = getAvailabilityMap(userId);
  const groups = new Map();
  for (const row of rows) {
    const key = availabilityKey(row.printing_id, row.is_foil === 1);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }

  const items = [];
  for (const [key, group] of groups) {
    const entry = availability.get(key);
    // Basic lands report free as null (unlimited); every owned copy is free.
    // Borrowed copies count as free to play but are somebody else's to sell.
    const free = entry?.free != null
      ? entry.free - entry.borrowed
      : group.reduce((n, r) => n + r.quantity, 0);
    for (const row of splitFreeAcrossConditions(group, free)) {
      items.push({
        printingId: row.printing_id,
        isFoil: row.is_foil === 1,
        condition: row.condition,
        quantity: row.quantity,
        sellable: row.sellable,
        name: row.name,
        setCode: row.set_code,
        setName: row.set_name,
        collectorNumber: row.collector_number,
        rarity: row.rarity,
        scryfallId: row.scryfall_id,
        language: row.language,
        finishes: row.finishes,
        imageUrl: row.image_url,
      });
    }
  }
  return items;
}

/**
 * Take sold copies out of the collection (ManaSlinger, after a Mana Pool
 * order). Each item names the printing by Scryfall ID with finish and the
 * condition it was listed at.
 *
 * Copies come from that condition first, then from unrecorded copies — an
 * unrecorded copy is what ManaSlinger lists under an assumed condition. Never
 * from another recorded condition: that would be a different card than the
 * one sold. Whatever cannot be found is reported as a shortfall rather than
 * failing the batch, because the sale has already happened.
 */
export function recordSales(userId, items, { reference = null } = {}) {
  const results = [];

  db.transaction(() => {
    for (const item of items) {
      const quantity = Math.max(0, parseInt(item.quantity, 10) || 0);
      const isFoil = Boolean(item.isFoil);
      const condition = normalizeCondition(item.condition || '', { strict: true });
      const printing = db.get(
        `SELECT p.id FROM printings p
          WHERE p.scryfall_id = ?
          ORDER BY EXISTS (SELECT 1 FROM owned_printings op
                            WHERE op.printing_id = p.id AND op.user_id = ? AND op.is_foil = ?) DESC, p.id
          LIMIT 1`,
        [item.scryfallId, userId, isFoil ? 1 : 0]
      );

      if (!printing) {
        results.push({ ...item, taken: 0, shortfall: quantity, error: 'Unknown Scryfall ID' });
        continue;
      }

      let left = quantity;
      const taken = [];
      for (const from of [...new Set([condition, ''])]) {
        if (left <= 0) break;
        const have = db.get(
          `SELECT quantity FROM owned_printings
            WHERE user_id = ? AND printing_id = ? AND is_foil = ? AND condition = ?`,
          [userId, printing.id, isFoil ? 1 : 0, from]
        )?.quantity || 0;
        const n = Math.min(have, left);
        if (!n) continue;
        taken.push(...takeOwnedCopies(userId, printing.id, isFoil, n, {
          condition: from,
          source: 'sale',
          detail: reference ? { reference } : null,
        }));
        left -= n;
      }

      results.push({ ...item, printingId: printing.id, taken: quantity - left, shortfall: left, from: taken });
    }
  });

  return {
    items: results,
    taken: results.reduce((n, r) => n + r.taken, 0),
    shortfall: results.reduce((n, r) => n + r.shortfall, 0),
  };
}
