import db from '../db/connection.js';
import crypto from 'crypto';
import { getDisruptionCounts, getDisruptions } from './tradeService.js';
import { recordDeckEvent, AUDIT_ACTIONS } from './auditService.js';
import { getBorrowedByCard } from './loanService.js';
import { getDeckRecords, getDeckRecord } from './deckGameService.js';
import { getDeckReadinessSummaries, getDeckReadiness } from './deckReadinessService.js';
import { parsePlan } from './deckPlanService.js';
import { computeBracket, BRACKET_LABELS } from '../shared/commanderBrackets.js';
import { bracketFromPower } from '../shared/powerScore.js';
import { getCachedCombos } from './comboService.js';
import { scoreDeckCards } from './powerScoreService.js';

/**
 * What the owner says the deck is for. Deliberately not the vocabulary the
 * derived readiness states use — the two are shown side by side, and a manual
 * "Needs Buying" next to a computed "Ready" would read as a contradiction
 * rather than as intent versus fact. See 034-add-deck-status.js.
 */
export const DECK_STATUSES = ['ready', 'building', 'idea', 'retired'];

/**
 * Validation lives here rather than in a CHECK constraint, so adding a fifth
 * status later does not mean rebuilding a table four other tables reference.
 * Undefined means "not being changed" and passes through; an unrecognised
 * value throws rather than silently landing the deck in a status nothing
 * filters on.
 */
function validateStatus(status) {
  if (status === undefined) return undefined;
  if (!DECK_STATUSES.includes(status)) {
    throw new Error(`Unknown deck status: ${status}`);
  }
  return status;
}

/**
 * Get all decks for a user
 */
export function getUserDecks(userId) {
  const decks = db.all(
    `SELECT d.*,
      (SELECT COALESCE(SUM(quantity), 0) FROM deck_cards WHERE deck_id = d.id AND (board_type = 'mainboard' OR (board_type IS NULL AND is_sideboard = 0))) as mainboard_count,
      (SELECT COALESCE(SUM(quantity), 0) FROM deck_cards WHERE deck_id = d.id AND (board_type = 'sideboard' OR (board_type IS NULL AND is_sideboard = 1))) as sideboard_count,
      (SELECT COALESCE(SUM(quantity), 0) FROM deck_cards WHERE deck_id = d.id AND board_type = 'maybeboard') as maybeboard_count,
      -- For pickers that match a deck by commander (the EDHREC page's "Add to deck").
      (SELECT c.name FROM deck_cards dc JOIN printings p ON p.id = dc.printing_id JOIN cards c ON c.id = p.card_id
        WHERE dc.deck_id = d.id AND dc.is_commander = 1 ORDER BY dc.id LIMIT 1) as commander_name
     FROM decks d
     WHERE user_id = ?
     ORDER BY updated_at DESC`,
    [userId]
  );

  // Cards traded away that the owner has not dealt with yet, so the deck list
  // can badge the decks that need attention. One query for every deck rather
  // than one per deck.
  const disruptions = getDisruptionCounts(userId);

  // Match records for every deck in one query, so the list page does not fan
  // out into one lookup per card shown.
  const records = getDeckRecords(userId);

  // Whether each deck can actually be sleeved up, and if not whether that is a
  // shop trip or a teardown. One query for every deck, same reason as above.
  const readiness = getDeckReadinessSummaries(userId);

  // Get a random card image for each deck (prefer creatures)
  return decks.map(deck => {
    const randomCard = db.get(
      `SELECT p.image_url, p.uuid, c.name
       FROM deck_cards dc
       JOIN printings p ON dc.printing_id = p.id
       JOIN cards c ON p.card_id = c.id
       WHERE dc.deck_id = ? AND (dc.board_type = 'mainboard' OR (dc.board_type IS NULL AND dc.is_sideboard = 0)) AND p.image_url IS NOT NULL
       ORDER BY
         CASE WHEN c.type_line LIKE '%Creature%' THEN 0 ELSE 1 END,
         RANDOM()
       LIMIT 1`,
      [deck.id]
    );

    return {
      ...deck,
      preview_image: randomCard?.image_url || null,
      // Named so the deck tile's magnifying glass can caption the card it
      // enlarges. The preview is a random mainboard card, not the commander,
      // so without this the viewer would title itself with the deck's name.
      preview_name: randomCard?.name || null,
      traded_away_count: disruptions.get(deck.id)?.cards || 0,
      record: records.get(deck.id) || {
        wins: 0, losses: 0, draws: 0, played: 0, winRate: null
      },
      readiness: readiness.get(deck.id) || null
    };
  });
}

/**
 * Get deck by ID (only if owned by user)
 */
export function getDeckById(deckId, userId) {
  const deck = db.get(
    `SELECT * FROM decks WHERE id = ? AND user_id = ?`,
    [deckId, userId]
  );

  if (!deck) {
    return null;
  }

  // Get all cards in deck with full details
  const cards = db.all(
    `SELECT
      dc.id as deck_card_id,
      dc.quantity,
      dc.is_sideboard,
      COALESCE(dc.board_type, CASE WHEN dc.is_sideboard = 1 THEN 'sideboard' ELSE 'mainboard' END) as board_type,
      dc.is_commander,
      dc.is_foil,
      p.id as printing_id,
      p.card_id,
      p.set_code,
      p.collector_number,
      p.rarity,
      p.artist,
      p.image_url,
      p.uuid,
      s.name as set_name,
      c.name,
      c.mana_cost,
      c.cmc,
      c.colors,
      c.color_identity,
      c.type_line,
      c.oracle_text,
      c.power,
      c.toughness,
      c.loyalty,
      c.is_game_changer,
      (SELECT CASE WHEN oc.id IS NOT NULL THEN 1 ELSE 0 END FROM owned_cards oc WHERE oc.user_id = ? AND oc.card_id = c.id LIMIT 1) as is_owned
     FROM deck_cards dc
     JOIN printings p ON dc.printing_id = p.id
     JOIN cards c ON p.card_id = c.id
     LEFT JOIN sets s ON p.set_code = s.code
     WHERE dc.deck_id = ?
     ORDER BY
       CASE board_type
         WHEN 'mainboard' THEN 0
         WHEN 'sideboard' THEN 1
         WHEN 'maybeboard' THEN 2
         ELSE 3
       END,
       c.cmc, c.name`,
    [userId, deckId]
  );

  // Derived, never stored: a cached readiness count and the collection it
  // came from can disagree, and then neither can be trusted.
  const readiness = getDeckReadiness(userId, deckId);

  // The deck builder's dot means "I can put this in the deck without taking
  // it from another one", not merely "I own one somewhere". A card is short
  // when readiness says copies are missing or held by a deck at least as
  // committed as this one. Basic lands are never short. Maybeboard cards are
  // not claims, so readiness does not judge them and having a copy, owned or
  // borrowed, is enough.
  const short = new Set(
    (readiness?.shortfalls || []).map((c) => c.cardId)
  );
  const borrowed = getBorrowedByCard(userId);
  for (const card of cards) {
    const loan = borrowed.get(card.card_id);
    card.borrowed = loan?.quantity || 0;
    card.borrowed_from = loan?.from || [];
    card.is_available = card.board_type === 'maybeboard'
      ? (card.is_owned || loan ? 1 : 0)
      : (short.has(card.card_id) ? 0 : 1);
  }

  return {
    ...deck,
    // Parsed, so no caller ever handles the stored JSON.
    plan: parsePlan(deck.plan),
    cards,
    // Cards that left this collection in a trade while the deck still lists
    // them. The deck is returned exactly as it stands — nothing is filtered
    // out — because the owner has not yet said whether it should shrink.
    disruptions: getDisruptions(userId, deckId),
    record: getDeckRecord(deckId, userId),
    readiness,
    bracket: deck.format === 'commander' ? getDeckBracket(deckId, cards) : null,
  };
}

/**
 * The Commander bracket floor, derived from the cards already loaded.
 *
 * `gameChangersKnown` is false until a card sync has filled
 * `cards.is_game_changer` — without it a deck full of Game Changers would
 * read as bracket 1–2, which is worse than saying nothing.
 *
 * Combos come from the Spellbook cache only — reading a deck never waits on
 * an outside service. `combosStatus` tells the page whether to ask for a
 * fresh lookup (see comboService.js).
 */
export function getDeckBracket(deckId, cards) {
  const known = Boolean(db.get(`SELECT 1 AS x FROM cards WHERE is_game_changer = 1 LIMIT 1`));
  const { status, combos } = getCachedCombos(deckId, cards);
  const floor = computeBracket(cards, { combos });

  // The score can only raise the bracket: it catches decks that dodge every
  // listed requirement and still play at a high level. Never below the floor.
  const power = scoreDeckCards(cards);
  const suggested = bracketFromPower(power.powerLevel);
  const recommended = suggested && suggested > floor.minBracket ? suggested : floor.minBracket;

  return {
    ...floor,
    recommended,
    recommendedLabel: recommended === floor.minBracket
      ? floor.label
      : `Bracket ${recommended} · ${BRACKET_LABELS[recommended]}`,
    power: {
      powerLevel: power.powerLevel,
      score: power.score,
      impact: power.impact,
      avgCmc: power.avgCmc,
      tippingPoint: power.tippingPoint,
      efficiency: power.efficiency,
      // What is carrying the number; the full list is the deck itself.
      topCards: power.cards.slice(0, 10),
    },
    gameChangersKnown: known,
    combosStatus: status,
  };
}

/**
 * Create a new deck
 */
export function createDeck(userId, name, format, description, context = {}) {
  // A deck being created is being built, unless the caller says otherwise —
  // the column default says the same thing, but cloneDeck and the importers
  // pass a status through and should not have to know what the default is.
  const status = validateStatus(context.status) || 'building';
  // A proxy deck claims nothing from the real collection. See 054-add-deck-is-proxy.js.
  const isProxy = context.isProxy ? 1 : 0;

  const result = db.run(
    `INSERT INTO decks (user_id, name, format, description, status, is_proxy) VALUES (?, ?, ?, ?, ?, ?)`,
    [userId, name, format || null, description || null, status, isProxy]
  );

  recordDeckEvent({
    userId,
    action: AUDIT_ACTIONS.DECK_CREATE,
    source: context.source || 'deck_builder',
    deckId: result.lastInsertRowid,
    deckName: name,
    detail: { format: format || null, status, ...(isProxy ? { isProxy: true } : {}) },
  });

  return {
    id: result.lastInsertRowid,
    user_id: userId,
    name,
    format,
    description,
    is_proxy: isProxy,
  };
}

/**
 * Update deck
 */
export function updateDeck(deckId, userId, updates) {
  const { name, format, description } = updates;
  const status = validateStatus(updates.status);
  const isProxy = updates.isProxy === undefined ? undefined : (updates.isProxy ? 1 : 0);

  // Check if deck belongs to user. The current values come along so the audit
  // row can say what a rename was *from* — "deck renamed" on its own does not
  // help anybody find the deck they are looking for.
  const deck = db.get(
    `SELECT id, name, format, description, status, is_proxy FROM decks WHERE id = ? AND user_id = ?`,
    [deckId, userId]
  );

  if (!deck) {
    throw new Error('Deck not found or access denied');
  }

  const fields = [];
  const params = [];

  if (name !== undefined) {
    fields.push('name = ?');
    params.push(name);
  }
  if (format !== undefined) {
    fields.push('format = ?');
    params.push(format);
  }
  if (description !== undefined) {
    fields.push('description = ?');
    params.push(description);
  }
  if (status !== undefined) {
    fields.push('status = ?');
    params.push(status);
  }
  if (isProxy !== undefined) {
    fields.push('is_proxy = ?');
    params.push(isProxy);
  }

  fields.push('updated_at = CURRENT_TIMESTAMP');

  if (fields.length === 1) {
    // Only updated_at, no changes
    return getDeckById(deckId, userId);
  }

  params.push(deckId, userId);

  db.run(
    `UPDATE decks SET ${fields.join(', ')} WHERE id = ? AND user_id = ?`,
    params
  );

  recordDeckEvent({
    userId,
    action: AUDIT_ACTIONS.DECK_UPDATE,
    deckId,
    deckName: name !== undefined ? name : deck.name,
    detail: {
      from: {
        name: deck.name,
        format: deck.format,
        description: deck.description,
        status: deck.status,
        isProxy: !!deck.is_proxy,
      },
      to: {
        name: name !== undefined ? name : deck.name,
        format: format !== undefined ? format : deck.format,
        description: description !== undefined ? description : deck.description,
        status: status !== undefined ? status : deck.status,
        isProxy: isProxy !== undefined ? !!isProxy : !!deck.is_proxy,
      },
    },
  });

  return getDeckById(deckId, userId);
}

/**
 * Delete deck
 */
export function deleteDeck(deckId, userId) {
  // Read the name before the row goes: a delete that logs only an id is a
  // dead end once the deck it pointed at no longer exists.
  const deck = db.get(
    `SELECT name, format FROM decks WHERE id = ? AND user_id = ?`,
    [deckId, userId]
  );

  const cardCount = deck
    ? db.get(
      `SELECT COALESCE(SUM(quantity), 0) as count FROM deck_cards WHERE deck_id = ?`,
      [deckId]
    ).count
    : 0;

  const result = db.run(
    `DELETE FROM decks WHERE id = ? AND user_id = ?`,
    [deckId, userId]
  );

  if (result.changes > 0) {
    recordDeckEvent({
      userId,
      action: AUDIT_ACTIONS.DECK_DELETE,
      deckId,
      deckName: deck?.name || null,
      detail: { format: deck?.format || null, cardCount },
    });
  }

  return result.changes > 0;
}

/**
 * The three boards, and the one place that decides what a board is.
 *
 * `is_sideboard` predates `board_type` and is kept in step rather than passed
 * alongside it: callers used to send `boardType: 'sideboard'` without
 * `isSideboard: true` and write a row that said two different things. Migration
 * 038 makes that disagreement a CHECK violation, so deriving it here is what
 * keeps the writes legal as well as honest.
 */
export const BOARD_TYPES = ['mainboard', 'sideboard', 'maybeboard'];

function resolveBoard(boardType, isSideboard) {
  const board = boardType || (isSideboard ? 'sideboard' : 'mainboard');

  if (!BOARD_TYPES.includes(board)) {
    // Named, not silently corrected. A typo'd board that quietly became the
    // mainboard would put a card in a deck the user did not put it in.
    const error = new Error(`Unknown board "${board}" - expected one of ${BOARD_TYPES.join(', ')}`);
    error.statusCode = 400;
    throw error;
  }

  return { board, sideboardFlag: board === 'sideboard' ? 1 : 0 };
}

/**
 * Add card to deck
 */
export function addCardToDeck(deckId, userId, printingId, quantity = 1, isSideboard = false, isCommander = false, boardType = null, isFoil = false) {
  // Verify deck ownership
  const deck = db.get(
    `SELECT id, name FROM decks WHERE id = ? AND user_id = ?`,
    [deckId, userId]
  );

  if (!deck) {
    throw new Error('Deck not found or access denied');
  }

  // Determine board type. The sideboard flag is derived from it, never taken
  // from the caller alongside it — see resolveBoard.
  const { board: finalBoardType, sideboardFlag } = resolveBoard(boardType, isSideboard);
  const foilFlag = isFoil ? 1 : 0;

  // Check if card already exists in deck. Finish is part of the identity: a
  // foil copy is a different row from a non-foil one, matching how the
  // collection stores them.
  const existing = db.get(
    `SELECT id, quantity FROM deck_cards
     WHERE deck_id = ? AND printing_id = ? AND board_type = ? AND is_foil = ?`,
    [deckId, printingId, finalBoardType, foilFlag]
  );

  if (existing) {
    // Update quantity
    db.run(
      `UPDATE deck_cards SET quantity = quantity + ?, is_commander = ?
       WHERE id = ?`,
      [quantity, isCommander ? 1 : 0, existing.id]
    );
  } else {
    // Insert new
    db.run(
      `INSERT INTO deck_cards (deck_id, printing_id, quantity, is_sideboard, is_commander, board_type, is_foil)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [deckId, printingId, quantity, sideboardFlag, isCommander ? 1 : 0, finalBoardType, foilFlag]
    );
  }

  // Update deck timestamp
  db.run(`UPDATE decks SET updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [deckId]);

  recordDeckEvent({
    userId,
    action: AUDIT_ACTIONS.DECK_CARD_ADD,
    deckId,
    deckName: deck.name,
    printingId,
    isFoil,
    quantityBefore: existing?.quantity || 0,
    quantityAfter: (existing?.quantity || 0) + quantity,
    detail: { boardType: finalBoardType, isCommander: !!isCommander },
  });

  return getDeckById(deckId, userId);
}

/**
 * Update card quantity in deck
 */
export function updateDeckCard(deckId, userId, deckCardId, updates) {
  // Verify deck ownership
  const deck = db.get(
    `SELECT id, name FROM decks WHERE id = ? AND user_id = ?`,
    [deckId, userId]
  );

  if (!deck) {
    throw new Error('Deck not found or access denied');
  }

  const { quantity, isSideboard, isCommander, printingId, boardType, isFoil } = updates;

  // Read before the write. Swapping a card's printing is one of the ways a
  // collection quietly ends up holding the wrong version, and the audit row
  // is only useful if it says which printing was swapped out.
  const before = db.get(
    `SELECT quantity, printing_id, is_foil, board_type FROM deck_cards WHERE id = ? AND deck_id = ?`,
    [deckCardId, deckId]
  );

  // No such row is a 404, not a silent success.
  //
  // This endpoint takes a `deck_cards` row id while the sibling that adds a
  // card takes a `printingId`, so passing the wrong one is an easy mistake —
  // and it used to answer 200 having changed nothing. A write that reports
  // success and does nothing is the shape of bug that gets diagnosed as "the
  // app lost my edit", days later, by somebody looking in the wrong place.
  if (!before) {
    const error = new Error(`No card ${deckCardId} in this deck`);
    error.statusCode = 404;
    throw error;
  }

  const fields = [];
  const params = [];

  if (quantity !== undefined) {
    if (quantity <= 0) {
      // Remove card if quantity is 0 or less
      return removeCardFromDeck(deckId, userId, deckCardId);
    }
    fields.push('quantity = ?');
    params.push(quantity);
  }
  // Either name for the board is accepted, and both columns are written from
  // whichever arrived. They are one fact, and migration 038 now refuses a row
  // where they disagree.
  if (boardType !== undefined || isSideboard !== undefined) {
    const { board, sideboardFlag } = resolveBoard(boardType, isSideboard);
    fields.push('board_type = ?');
    params.push(board);
    fields.push('is_sideboard = ?');
    params.push(sideboardFlag);
  }
  if (isCommander !== undefined) {
    fields.push('is_commander = ?');
    params.push(isCommander ? 1 : 0);
  }
  if (printingId !== undefined) {
    fields.push('printing_id = ?');
    params.push(printingId);
  }
  if (isFoil !== undefined) {
    fields.push('is_foil = ?');
    params.push(isFoil ? 1 : 0);
  }

  if (fields.length === 0) {
    return getDeckById(deckId, userId);
  }

  // Moving a card onto a board it is already on is a merge, not a collision.
  //
  // The row's identity is (deck, printing, board, finish), so an edit that
  // changes any of those can land on top of a row that already exists — moving
  // a maybeboard copy to the sideboard where a sideboard copy is already
  // listed, or swapping a printing to one the deck already names. The user
  // means "put it there", and the honest result is one row holding both
  // quantities. Left to the database this was a UNIQUE violation, which
  // reached the user as a 500.
  const target = {
    printingId: printingId !== undefined ? printingId : before.printing_id,
    board: boardType !== undefined || isSideboard !== undefined
      ? resolveBoard(boardType, isSideboard).board
      : before.board_type,
    foil: isFoil !== undefined ? (isFoil ? 1 : 0) : before.is_foil,
  };

  const collides = db.get(
    `SELECT id, quantity FROM deck_cards
      WHERE deck_id = ? AND printing_id = ? AND board_type = ? AND is_foil = ? AND id != ?`,
    [deckId, target.printingId, target.board, target.foil, deckCardId]
  );

  if (collides) {
    const moved = quantity !== undefined ? quantity : before.quantity;

    db.run(
      `UPDATE deck_cards SET quantity = quantity + ? WHERE id = ?`,
      [moved, collides.id]
    );
    db.run(`DELETE FROM deck_cards WHERE id = ? AND deck_id = ?`, [deckCardId, deckId]);
    db.run(`UPDATE decks SET updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [deckId]);

    recordDeckEvent({
      userId,
      action: AUDIT_ACTIONS.DECK_CARD_UPDATE,
      deckId,
      deckName: deck.name,
      printingId: before.printing_id,
      isFoil: before.is_foil === 1,
      quantityBefore: collides.quantity,
      quantityAfter: collides.quantity + moved,
      detail: { mergedInto: collides.id, boardType: target.board, via: 'board_move' },
    });

    return getDeckById(deckId, userId);
  }

  params.push(deckCardId, deckId);

  db.run(
    `UPDATE deck_cards SET ${fields.join(', ')}
     WHERE id = ? AND deck_id = ?`,
    params
  );

  // Update deck timestamp
  db.run(`UPDATE decks SET updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [deckId]);

  recordDeckEvent({
    userId,
    action: AUDIT_ACTIONS.DECK_CARD_UPDATE,
    deckId,
    deckName: deck.name,
    // Logged against the printing the row held going in, so a printing swap
    // reads as "this one was replaced" rather than appearing under the new
    // card as if it had always been there.
    printingId: before?.printing_id ?? printingId ?? null,
    isFoil: before ? before.is_foil === 1 : (isFoil ?? null),
    quantityBefore: before?.quantity ?? null,
    quantityAfter: quantity !== undefined ? quantity : (before?.quantity ?? null),
    detail: {
      changed: Object.keys(updates).filter((key) => updates[key] !== undefined),
      printingFrom: before?.printing_id ?? null,
      printingTo: printingId !== undefined ? printingId : (before?.printing_id ?? null),
      boardFrom: before?.board_type ?? null,
      boardTo: boardType !== undefined ? boardType : (before?.board_type ?? null),
    },
  });

  return getDeckById(deckId, userId);
}

/**
 * Remove card from deck
 */
export function removeCardFromDeck(deckId, userId, deckCardId) {
  // Verify deck ownership
  const deck = db.get(
    `SELECT id, name FROM decks WHERE id = ? AND user_id = ?`,
    [deckId, userId]
  );

  if (!deck) {
    throw new Error('Deck not found or access denied');
  }

  // Captured before the delete — afterwards there is nothing left to name.
  const removed = db.get(
    `SELECT quantity, printing_id, is_foil, board_type FROM deck_cards WHERE id = ? AND deck_id = ?`,
    [deckCardId, deckId]
  );

  db.run(
    `DELETE FROM deck_cards WHERE id = ? AND deck_id = ?`,
    [deckCardId, deckId]
  );

  // Update deck timestamp
  db.run(`UPDATE decks SET updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [deckId]);

  if (removed) {
    recordDeckEvent({
      userId,
      action: AUDIT_ACTIONS.DECK_CARD_REMOVE,
      deckId,
      deckName: deck.name,
      printingId: removed.printing_id,
      isFoil: removed.is_foil === 1,
      quantityBefore: removed.quantity,
      quantityAfter: 0,
      detail: { boardType: removed.board_type },
    });
  }

  return getDeckById(deckId, userId);
}

/**
 * Remove every copy of a card from a deck — all printings, all boards
 * (mainboard/sideboard/maybeboard). Mirrors the "Add to Deck" quick action's
 * simplicity: that adds one copy of a chosen printing without asking which
 * board; this removes however many deck_cards rows exist for the card
 * without asking the user to pick a printing/board first.
 */
export function removeCardFromDeckByCardId(deckId, userId, cardId) {
  // Verify deck ownership
  const deck = db.get(
    `SELECT id, name FROM decks WHERE id = ? AND user_id = ?`,
    [deckId, userId]
  );

  if (!deck) {
    throw new Error('Deck not found or access denied');
  }

  // This removes every row for the card across printings, finishes and
  // boards, so it gets one audit row per row removed rather than a single
  // "card removed" that hides how many copies actually went.
  const removed = db.all(
    `SELECT quantity, printing_id, is_foil, board_type FROM deck_cards
      WHERE deck_id = ? AND printing_id IN (
        SELECT id FROM printings WHERE card_id = ?
      )`,
    [deckId, cardId]
  );

  db.run(
    `DELETE FROM deck_cards WHERE deck_id = ? AND printing_id IN (
       SELECT id FROM printings WHERE card_id = ?
     )`,
    [deckId, cardId]
  );

  // Update deck timestamp
  db.run(`UPDATE decks SET updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [deckId]);

  for (const row of removed) {
    recordDeckEvent({
      userId,
      action: AUDIT_ACTIONS.DECK_CARD_REMOVE,
      deckId,
      deckName: deck.name,
      printingId: row.printing_id,
      isFoil: row.is_foil === 1,
      quantityBefore: row.quantity,
      quantityAfter: 0,
      detail: { boardType: row.board_type, via: 'remove_by_card' },
    });
  }

  return getDeckById(deckId, userId);
}

/**
 * Get deck statistics
 */
export function getDeckStats(deckId, userId) {
  const deck = getDeckById(deckId, userId);

  if (!deck) {
    return null;
  }

  // Calculate mana curve
  const manaCurve = db.all(
    `SELECT
      CAST(c.cmc AS INTEGER) as cmc,
      COUNT(*) as count,
      SUM(dc.quantity) as total_cards
     FROM deck_cards dc
     JOIN printings p ON dc.printing_id = p.id
     JOIN cards c ON p.card_id = c.id
     WHERE dc.deck_id = ? AND (dc.board_type = 'mainboard' OR (dc.board_type IS NULL AND dc.is_sideboard = 0))
     GROUP BY CAST(c.cmc AS INTEGER)
     ORDER BY cmc`,
    [deckId]
  );

  // Calculate color distribution
  const colorDistribution = db.all(
    `SELECT
      c.colors,
      COUNT(*) as count,
      SUM(dc.quantity) as total_cards
     FROM deck_cards dc
     JOIN printings p ON dc.printing_id = p.id
     JOIN cards c ON p.card_id = c.id
     WHERE dc.deck_id = ? AND (dc.board_type = 'mainboard' OR (dc.board_type IS NULL AND dc.is_sideboard = 0))
     GROUP BY c.colors`,
    [deckId]
  );

  // Calculate type distribution
  const typeDistribution = db.all(
    `SELECT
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
      COUNT(*) as count,
      SUM(dc.quantity) as total_cards
     FROM deck_cards dc
     JOIN printings p ON dc.printing_id = p.id
     JOIN cards c ON p.card_id = c.id
     WHERE dc.deck_id = ? AND (dc.board_type = 'mainboard' OR (dc.board_type IS NULL AND dc.is_sideboard = 0))
     GROUP BY type`,
    [deckId]
  );

  return {
    deck: {
      id: deck.id,
      name: deck.name,
      format: deck.format,
    },
    manaCurve,
    colorDistribution,
    typeDistribution,
    // The figures above count the deck as it is listed, which is still the
    // right thing to show: the owner has not decided to remove these cards
    // yet. Reporting a shrunken deck before they choose would describe a deck
    // that does not exist. The caller shows this as a caveat over the stats.
    disruptions: deck.disruptions,
  };
}

/**
 * Create a share link for a deck
 */
export function createDeckShare(deckId, userId) {
  // Verify deck ownership
  const deck = db.get(
    `SELECT id, name FROM decks WHERE id = ? AND user_id = ?`,
    [deckId, userId]
  );

  if (!deck) {
    throw new Error('Deck not found or access denied');
  }

  // Check if share already exists
  const existingShare = db.get(
    `SELECT share_token FROM deck_shares WHERE deck_id = ? AND user_id = ? AND is_active = 1`,
    [deckId, userId]
  );

  if (existingShare) {
    return existingShare.share_token;
  }

  // Generate unique share token
  const shareToken = crypto.randomBytes(16).toString('hex');

  db.run(
    `INSERT INTO deck_shares (deck_id, user_id, share_token)
     VALUES (?, ?, ?)`,
    [deckId, userId, shareToken]
  );

  return shareToken;
}

/**
 * Get deck by share token (public access, no authentication required)
 */
export function getDeckByShareToken(shareToken) {
  // Get share info
  const share = db.get(
    `SELECT ds.deck_id, ds.is_active, ds.expires_at, d.user_id
     FROM deck_shares ds
     JOIN decks d ON ds.deck_id = d.id
     WHERE ds.share_token = ?`,
    [shareToken]
  );

  if (!share) {
    return null;
  }

  // Check if share is active
  if (!share.is_active) {
    return null;
  }

  // Check if share is expired
  if (share.expires_at && new Date(share.expires_at) < new Date()) {
    return null;
  }

  // Get deck with cards (similar to getDeckById but without user ownership check)
  const deck = db.get(
    `SELECT id, name, format, description, created_at, updated_at FROM decks WHERE id = ?`,
    [share.deck_id]
  );

  if (!deck) {
    return null;
  }

  // Get all cards in deck with full details
  const cards = db.all(
    `SELECT
      dc.id as deck_card_id,
      dc.quantity,
      dc.is_sideboard,
      COALESCE(dc.board_type, CASE WHEN dc.is_sideboard = 1 THEN 'sideboard' ELSE 'mainboard' END) as board_type,
      dc.is_commander,
      dc.is_foil,
      p.id as printing_id,
      p.card_id,
      p.set_code,
      p.collector_number,
      p.rarity,
      p.artist,
      p.image_url,
      p.uuid,
      s.name as set_name,
      c.name,
      c.mana_cost,
      c.cmc,
      c.colors,
      c.color_identity,
      c.type_line,
      c.oracle_text,
      c.power,
      c.toughness,
      c.loyalty
     FROM deck_cards dc
     JOIN printings p ON dc.printing_id = p.id
     JOIN cards c ON p.card_id = c.id
     LEFT JOIN sets s ON p.set_code = s.code
     WHERE dc.deck_id = ?
       AND COALESCE(dc.board_type, CASE WHEN dc.is_sideboard = 1 THEN 'sideboard' ELSE 'mainboard' END) != 'maybeboard'
     ORDER BY dc.is_sideboard, c.cmc, c.name`,
    [share.deck_id]
  );

  return {
    ...deck,
    cards,
    is_shared: true,
  };
}

/**
 * Delete/deactivate a deck share
 */
export function deleteDeckShare(deckId, userId) {
  const result = db.run(
    `UPDATE deck_shares SET is_active = 0
     WHERE deck_id = ? AND user_id = ?`,
    [deckId, userId]
  );

  return result.changes > 0;
}

/**
 * Import a shared deck to user's collection
 */
export function importSharedDeck(shareToken, userId) {
  // Get the shared deck
  const sharedDeck = getDeckByShareToken(shareToken);

  if (!sharedDeck) {
    throw new Error('Shared deck not found or no longer available');
  }

  // Create new deck for the user
  const newDeck = createDeck(
    userId,
    `${sharedDeck.name} (imported)`,
    sharedDeck.format,
    sharedDeck.description,
    { source: 'deck_import' }
  );

  // A shared import is another bulk write — a deck's worth of specific
  // printings arriving at once, chosen by somebody else — so it is logged
  // per card like the other import paths.
  const batchId = `share-import-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  // Copy all cards to the new deck
  for (const card of sharedDeck.cards) {
    db.run(
      `INSERT INTO deck_cards (deck_id, printing_id, quantity, is_sideboard, is_commander, board_type, is_foil)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      // The board is the fact; the flag follows it. Reading them independently
      // off the source row is what let a copy arrive claiming both.
      [newDeck.id, card.printing_id, card.quantity,
       (card.board_type || (card.is_sideboard ? 'sideboard' : 'mainboard')) === 'sideboard' ? 1 : 0,
       card.is_commander,
       card.board_type || (card.is_sideboard ? 'sideboard' : 'mainboard'), card.is_foil ? 1 : 0]
    );

    recordDeckEvent({
      userId,
      action: AUDIT_ACTIONS.DECK_CARD_ADD,
      source: 'deck_import',
      deckId: newDeck.id,
      deckName: newDeck.name,
      printingId: card.printing_id,
      quantityBefore: 0,
      quantityAfter: card.quantity,
      detail: {
        batchId,
        via: 'shared_deck',
        boardType: card.is_sideboard ? 'sideboard' : 'mainboard',
      },
    });
  }

  return getDeckById(newDeck.id, userId);
}

/**
 * Copy a deck, cards and all, into a new deck owned by the same user.
 *
 * A half-finished deck is a useful starting point — the lands and the staples
 * that every build shares — so cloning has to keep partial decks intact rather
 * than validate them. The copy is written in one transaction: a clone that
 * stopped halfway would look like a deck its owner had built that way.
 */
export function cloneDeck(deckId, userId, newName = null) {
  const source = getDeckById(deckId, userId);

  if (!source) {
    throw new Error('Deck not found or access denied');
  }

  const name = (newName && newName.trim()) || `${source.name} (copy)`;

  const newDeckId = db.transaction(() => {
    // Status is deliberately not copied — the clone takes the column default
    // of 'building'. A copy of a Ready deck is not itself ready: its cards are
    // now claimed twice over, and readiness will report every one of them as
    // contested. Inheriting 'ready' here would state the opposite.
    const result = db.run(
      `INSERT INTO decks (user_id, name, format, description) VALUES (?, ?, ?, ?)`,
      [userId, name, source.format || null, source.description || null]
    );

    const clonedId = result.lastInsertRowid;

    for (const card of source.cards) {
      db.run(
        `INSERT INTO deck_cards (deck_id, printing_id, quantity, is_sideboard, is_commander, board_type, is_foil)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          clonedId,
          card.printing_id,
          card.quantity,
          (card.board_type || (card.is_sideboard ? 'sideboard' : 'mainboard')) === 'sideboard' ? 1 : 0,
          card.is_commander ? 1 : 0,
          card.board_type || (card.is_sideboard ? 'sideboard' : 'mainboard'),
          card.is_foil ? 1 : 0,
        ]
      );
    }

    return clonedId;
  });

  // Logged like the other bulk deck writes, so a copy can be told apart from a
  // deck somebody typed in card by card.
  const batchId = `deck-clone-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  recordDeckEvent({
    userId,
    action: AUDIT_ACTIONS.DECK_CREATE,
    source: 'deck_clone',
    deckId: newDeckId,
    deckName: name,
    detail: {
      batchId,
      format: source.format || null,
      clonedFromDeckId: source.id,
      clonedFromDeckName: source.name,
      cards: source.cards.length,
    },
  });

  for (const card of source.cards) {
    recordDeckEvent({
      userId,
      action: AUDIT_ACTIONS.DECK_CARD_ADD,
      source: 'deck_clone',
      deckId: newDeckId,
      deckName: name,
      printingId: card.printing_id,
      quantityBefore: 0,
      quantityAfter: card.quantity,
      detail: {
        batchId,
        via: 'deck_clone',
        boardType: card.board_type || (card.is_sideboard ? 'sideboard' : 'mainboard'),
      },
    });
  }

  return getDeckById(newDeckId, userId);
}

/**
 * Check deck legality for a specific format
 */
export function checkDeckLegality(deckId, userId, format) {
  // Verify deck ownership
  const deck = db.get(
    `SELECT id, name FROM decks WHERE id = ? AND user_id = ?`,
    [deckId, userId]
  );

  if (!deck) {
    throw new Error('Deck not found or access denied');
  }

  // Get all unique cards in the mainboard with their legalities
  const cards = db.all(
    `SELECT DISTINCT
      c.id,
      c.name,
      c.legalities,
      c.type_line,
      p.image_url,
      SUM(dc.quantity) as total_quantity
     FROM deck_cards dc
     JOIN printings p ON dc.printing_id = p.id
     JOIN cards c ON p.card_id = c.id
     WHERE dc.deck_id = ? AND (dc.board_type = 'mainboard' OR (dc.board_type IS NULL AND dc.is_sideboard = 0))
     GROUP BY c.id
     ORDER BY c.name`,
    [deckId]
  );

  const illegalCards = [];

  for (const card of cards) {
    if (!card.legalities) continue;

    try {
      const legalities = JSON.parse(card.legalities);
      const status = legalities[format];

      // Card is illegal if: not in format (null/undefined), banned, or restricted
      if (!status || status === 'null' || status === 'Banned' || status === 'Restricted') {
        illegalCards.push({
          id: card.id,
          name: card.name,
          type_line: card.type_line,
          image_url: card.image_url,
          quantity: card.total_quantity,
          status: status || 'Not Legal',
          reason: status === 'Banned' ? 'Banned' :
                  status === 'Restricted' ? 'Restricted' :
                  'Not legal in this format'
        });
      }
    } catch (e) {
      console.error(`Error parsing legalities for card ${card.name}:`, e);
    }
  }

  return {
    format,
    isLegal: illegalCards.length === 0,
    illegalCardCount: illegalCards.length,
    illegalCards
  };
}
