import express from 'express';
import {
  searchCards,
  getCardById,
  getCardByName,
  getCardPrintings,
  getPrintingByUuid,
  getRandomCards,
  getCardStats,
  getAllSubtypes,
  browseCards,
  toggleCardOwnership,
  getUserOwnedCards,
  getCardOwnershipStatus,
  getCardOwnedPrintings,
  setOwnedPrintingQuantity,
  changeOwnedCondition,
  getCardOwnershipAndUsage,
} from '../services/cardService.js';
import { getOtherOwners } from '../services/loanService.js';
import { authenticate } from '../middleware/auth.js';
import { AUDIT_SOURCES } from '../services/auditService.js';
import { RARITIES } from '../shared/rarities.js';

const router = express.Router();

/**
 * GET /api/cards/browse
 * Browse cards with filters, sorting, and pagination
 */
router.get('/browse', authenticate, (req, res, next) => {
  try {
    const { name, colors, type, rarities, sort, sets, subtypes, cmcMin, cmcMax, page = 1, limit = 50, onlyOwned, missingFromSet, seed, colorMode, text, ability, commander } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    const result = browseCards({
      name,
      colors: colors ? colors.split(',') : [],
      type,
      rarities: rarities ? rarities.split(',') : [],
      sort: sort || 'random',
      seed: seed ? parseInt(seed, 10) : null,
      sets: sets ? sets.split(',') : [],
      subtypes: subtypes ? subtypes.split(',') : [],
      cmcMin: cmcMin ? parseInt(cmcMin) : null,
      cmcMax: cmcMax ? parseInt(cmcMax) : null,
      colorMode: colorMode || 'includes',
      text: text || '',
      ability: ability || '',
      commander: commander || 'all',
      onlyOwned: onlyOwned === 'true',
      missingFromSet: missingFromSet || null,
      userId: req.user.id,
      limit: parseInt(limit),
      offset
    });

    res.json(result);
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/cards/search
 * Search cards by name (autocomplete)
 */
router.get('/search', authenticate, (req, res, next) => {
  try {
    const { q, limit, type, rarity } = req.query;

    if (!q || q.length < 2) {
      return res.json({ cards: [] });
    }

    const cards = searchCards(
      q,
      limit ? parseInt(limit) : 20,
      type || null,
      RARITIES.includes(rarity) ? rarity : null
    );
    res.json({ cards });
  } catch (error) {
    next(error);
  }
});


/**
 * GET /api/cards/random
 * Get random cards
 */
router.get('/random', authenticate, (req, res, next) => {
  try {
    const { count } = req.query;
    const cards = getRandomCards(count ? parseInt(count) : 10);
    res.json({ cards });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/cards/stats
 * Get card statistics
 */
router.get('/stats', authenticate, (req, res, next) => {
  try {
    const stats = getCardStats();
    res.json(stats);
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/cards/subtypes
 * Get all unique subtypes
 */
router.get('/subtypes', authenticate, (req, res, next) => {
  try {
    const subtypes = getAllSubtypes();
    res.json({ subtypes });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/cards/:id
 * Get card by ID with all printings
 */
router.get('/:id', authenticate, (req, res, next) => {
  try {
    const cardId = parseInt(req.params.id);
    const card = getCardById(cardId);

    if (!card) {
      return res.status(404).json({ error: 'Card not found' });
    }

    res.json({ card });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/cards/:id/printings
 * Get all printings for a card
 */
router.get('/:id/printings', authenticate, (req, res, next) => {
  try {
    const cardId = parseInt(req.params.id);
    const printings = getCardPrintings(cardId);
    res.json({ printings });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/cards/name/:name
 * Get card by exact name
 */
router.get('/name/:name', authenticate, (req, res, next) => {
  try {
    const card = getCardByName(req.params.name);

    if (!card) {
      return res.status(404).json({ error: 'Card not found' });
    }

    res.json({ card });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/cards/printing/:uuid
 * Get specific printing by UUID
 */
router.get('/printing/:uuid', authenticate, (req, res, next) => {
  try {
    const printing = getPrintingByUuid(req.params.uuid);

    if (!printing) {
      return res.status(404).json({ error: 'Printing not found' });
    }

    res.json({ printing });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/cards/:id/owned
 * Toggle card ownership for the authenticated user
 *
 * Marking a card as not-owned deletes every printing and finish of it, which
 * on the browse grid is one press of a 32px icon. So the removal half asks
 * first: unless the request carries `confirmRemoveAll: true`, a card owned in
 * more than a single non-foil copy comes back untouched with
 * `requiresConfirmation` and the counts to show the user.
 */
router.post('/:id/owned', authenticate, (req, res, next) => {
  try {
    const cardId = parseInt(req.params.id);
    const userId = req.user.id;
    const { confirmRemoveAll = false, removeOne = false, addOne = false, printingId, isFoil } = req.body || {};

    const result = toggleCardOwnership(userId, cardId, {
      source: 'card_page',
      confirmRemoveAll: confirmRemoveAll === true,
      removeOne: removeOne === true,
      addOne: addOne === true,
      printingId: Number.isInteger(printingId) ? printingId : null,
      isFoil: isFoil === true,
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/cards/owned
 * Get all owned cards for the authenticated user
 */
router.get('/owned/all', authenticate, (req, res, next) => {
  try {
    const userId = req.user.id;
    const ownedCards = getUserOwnedCards(userId);
    res.json({ ownedCards });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/cards/:id/owned
 * Check if a specific card is owned by the authenticated user
 */
router.get('/:id/owned', authenticate, (req, res, next) => {
  try {
    const cardId = parseInt(req.params.id);
    const userId = req.user.id;

    const status = getCardOwnershipStatus(userId, cardId);
    res.json(status);
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/cards/:id/ownership-usage
 * Get comprehensive ownership and deck usage info for a card, plus who else
 * holds it and how many copies they could trade or lend
 */
router.get('/:id/ownership-usage', authenticate, (req, res, next) => {
  try {
    const cardId = parseInt(req.params.id);
    const userId = req.user.id;

    const data = getCardOwnershipAndUsage(userId, cardId);
    res.json({ ...data, otherOwners: getOtherOwners(userId, cardId) });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/cards/printings/:printingId/quantity
 * Set owned quantity for a specific printing
 *
 * `expectedQuantity` is optional and is what the caller believed the row held
 * when it worked out the number it is sending. Send it and a row that has
 * moved since answers 409 with `currentQuantity`, rather than overwriting
 * somebody else's edit and reporting success. Omit it and the write is
 * unconditional, which is what a restore or a trade needs.
 */
router.post('/printings/:printingId/quantity', authenticate, (req, res, next) => {
  try {
    const printingId = parseInt(req.params.printingId);
    const userId = req.user.id;
    const { quantity, isFoil = false, expectedQuantity, source } = req.body;
    // Optional. Present (even as '') means "this condition's row"; absent
    // means the total across conditions, which is what the page always sent.
    const hasCondition = Object.prototype.hasOwnProperty.call(req.body, 'condition');

    if (quantity === undefined || quantity === null) {
      return res.status(400).json({ error: 'Quantity is required' });
    }

    const result = setOwnedPrintingQuantity(userId, printingId, parseInt(quantity), isFoil, {
      // The Inventory page's Undo comes through here too; it says so, so the
      // history shows a quick add and its undo side by side.
      source: AUDIT_SOURCES.includes(source) ? source : 'card_page',
      expectedQuantity,
      ...(hasCondition ? { condition: req.body.condition ?? '' } : {}),
    });
    res.json(result);
  } catch (error) {
    // The conflict carries the number the row actually holds, so the page can
    // show it without a second round trip.
    if (error.statusCode === 409) {
      return res.status(409).json({ error: error.message, currentQuantity: error.currentQuantity });
    }
    next(error);
  }
});

/**
 * POST /api/cards/printings/:printingId/condition
 * Regrade one row: every copy of this printing and finish held at `from`
 * moves to `to`, merging with a row already there. '' is "not recorded".
 * Optional `quantity` moves only that many of them.
 */
router.post('/printings/:printingId/condition', authenticate, (req, res, next) => {
  try {
    const { isFoil = false, from = '', to = '', quantity } = req.body || {};
    res.json(changeOwnedCondition(req.user.id, parseInt(req.params.printingId, 10), !!isFoil, from, to,
      quantity === undefined || quantity === null ? {} : { quantity }));
  } catch (error) {
    if (/condition|Nothing to/i.test(error.message)) return res.status(400).json({ error: error.message });
    next(error);
  }
});

export default router;
