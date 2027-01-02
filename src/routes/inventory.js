import express from 'express';
import {
  getInventory,
  getInventoryStats,
  parseCmcBound,
  searchCardsForInventoryAdd,
  bulkAddToInventory,
  bulkRemoveFromInventory,
  resolveBulkAddItems,
  resolveBulkRemoveItems,
  getAvailability,
  getSellableInventory,
  recordSales,
  getBuilderInventory,
  getOwnedSets,
  exportInventory,
  setConditionForCards,
  regradeFromList,
  clearCollection,
  removeCardsFromCollection,
  summarizeCollectionForClear,
  describeAddedPrinting,
} from '../services/inventoryService.js';
import { addOwnedPrintingQuantity } from '../services/cardService.js';
import { importCardCastleSingles } from '../services/cardCastleImport.js';
import { AUDIT_SOURCES } from '../services/auditService.js';
import { normalizeCondition } from '../shared/conditions.js';
import { authenticate } from '../middleware/auth.js';
import { RARITIES } from '../shared/rarities.js';
import { deckFitThemes } from '../services/deckProposalService.js';


// 'all', 'unrecorded', or a condition code; anything else reads as 'all'
// rather than an error, the way an unknown sort does.
function normalizeConditionFilter(value) {
  if (!value || value === 'all') return 'all';
  if (value === 'unrecorded') return 'unrecorded';
  const code = normalizeCondition(value);
  return code || 'all';
}

const router = express.Router();

/**
 * Where the client says a change came from, for the audit log.
 *
 * Checked against the known list rather than stored as sent: the value ends
 * up in a filter dropdown, and letting a caller invent one turns that
 * dropdown into a list of whatever anybody has ever posted. An unrecognised
 * value falls back to the endpoint's own default rather than being rejected —
 * a mislabelled audit row is better than a refused inventory add.
 */
function auditSource(requested, fallback) {
  return AUDIT_SOURCES.includes(requested) ? requested : fallback;
}

/**
 * How many lines one bulk add may carry.
 *
 * A paste is human-sized and a scan session is a box of cards, so this is set
 * well above either. It is here because the loop is one write per item with no
 * transaction around it, and the body parser's 10mb ceiling is the only other
 * thing bounding how long a single request can hold the database.
 */
const BULK_ITEM_LIMIT = 1000;

/**
 * GET /api/inventory
 * Get paginated inventory list with filters
 */
router.get('/', authenticate, (req, res, next) => {
  try {
    const {
      name,
      colors,
      type,
      subtypes,
      text,
      abilities,
      sets,
      sort,
      availability,
      commander,
      condition,
      rarity,
      page = 1,
      limit = 50
    } = req.query;

    const filters = {
      // The inventory filter bar sends one `name` param per chip, so express
      // hands us either a string or an array. Both collapse to a list here.
      names: name ? [].concat(name) : [],
      colors: colors ? colors.split(',') : [],
      colorMode: req.query.colorMode || 'includes',
      type,
      subtypes: subtypes ? String(subtypes).split(',') : [],
      text: text ? String(text) : '',
      abilities: abilities ? String(abilities).split(',') : [],
      sets: sets ? sets.split(',') : [],
      sort: sort || 'name',
      availability: availability || 'all',
      commander: commander || 'all',
      condition: normalizeConditionFilter(condition),
      language: String(req.query.language || 'all'),
      // A comma list, like the Browse page's rarity boxes; any of them matches.
      rarities: String(rarity || '').split(',').filter((r) => RARITIES.includes(r)),
      cmcMin: parseCmcBound(req.query.cmcMin),
      cmcMax: parseCmcBound(req.query.cmcMax),
      minCopies: Math.max(0, parseInt(req.query.minCopies, 10) || 0),
      page: parseInt(page),
      limit: parseInt(limit)
    };

    const result = getInventory(req.user.id, filters);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/inventory/stats
 * Get collection statistics
 */
router.get('/stats', authenticate, (req, res, next) => {
  try {
    const stats = getInventoryStats(req.user.id);
    res.json(stats);
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/inventory/search
 * Quick-add search
 */
router.get('/search', authenticate, (req, res, next) => {
  try {
    const { q, limit = 10, rarity } = req.query;

    if (!q || q.length < 2) {
      return res.json({ cards: [] });
    }

    const cards = searchCardsForInventoryAdd(
      req.user.id,
      q,
      parseInt(limit),
      RARITIES.includes(rarity) ? rarity : null
    );
    res.json({ cards });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/inventory/sets
 * Get sets that the user owns cards from
 */
router.get('/sets', authenticate, (req, res, next) => {
  try {
    const sets = getOwnedSets(req.user.id);
    res.json({ sets });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/inventory/export
 * The collection as a list that pastes back into bulk add.
 *
 * Returns the text as JSON rather than as a file download, because every
 * authenticated call here carries a bearer token in a header and a plain
 * `<a download>` cannot send one. The client makes the file from this.
 *
 * Own collection only. `getInventory` takes an array of ids for the admin
 * cross-user views; this deliberately does not, because a list of exactly what
 * somebody owns is the thing the partner-browse rules exist to withhold.
 */
router.get('/export', authenticate, (req, res, next) => {
  try {
    const shape = ['simple', 'moxfield', 'manabox'].includes(req.query.shape) ? req.query.shape : 'precise';
    res.json(exportInventory(req.user.id, {
      shape,
      condition: normalizeConditionFilter(req.query.condition),
      availableOnly: req.query.scope === 'available',
    }));
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/inventory/bulk-add
 * Bulk import cards to inventory
 */
router.post('/bulk-add', authenticate, (req, res, next) => {
  try {
    const { items, source } = req.body;

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Items array is required' });
    }

    if (items.length > BULK_ITEM_LIMIT) {
      return res.status(400).json({
        error: `At most ${BULK_ITEM_LIMIT} items per request`,
      });
    }

    const result = bulkAddToInventory(req.user.id, items, {
      source: auditSource(source, 'bulk_add'),
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/inventory/import-cardcastle
 * A CardCastle singles export, as `{ csv, dryRun }`. Condition and finish are
 * kept. Not held to BULK_ITEM_LIMIT: a whole collection is the point, and the
 * writes run inside one transaction. `dryRun` reports without writing.
 */
router.post('/import-cardcastle', authenticate, (req, res, next) => {
  try {
    const { csv, dryRun = false } = req.body || {};
    if (!csv) return res.status(400).json({ error: 'csv is required' });
    res.json(importCardCastleSingles(req.user.id, csv, { dryRun: !!dryRun, actorUserId: req.user.id }));
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/inventory/bulk-remove
 * Take cards back out of the inventory — the undo for a paste that went in
 * wrong. Same line formats as bulk-add; the confirmation lives in the UI.
 */
router.post('/bulk-remove', authenticate, (req, res, next) => {
  try {
    const { items, source } = req.body;

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Items array is required' });
    }

    const result = bulkRemoveFromInventory(req.user.id, items, {
      source: auditSource(source, 'bulk_remove'),
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/inventory/bulk-remove-resolve
 * Resolve bulk-remove lines without writing anything, so the preview can
 * show which printing each line lands on and how many copies are owned.
 */
router.post('/bulk-remove-resolve', authenticate, (req, res, next) => {
  try {
    const { items } = req.body;

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Items array is required' });
    }

    res.json({ items: resolveBulkRemoveItems(req.user.id, items) });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/inventory/regrade-list
 * Body: { items, includeGraded?, dryRun? }. Bulk Add's "Update condition
 * only": regrades copies already owned, never adds (see regradeFromList).
 */
router.post('/regrade-list', authenticate, (req, res, next) => {
  try {
    const { items, includeGraded = false, dryRun = false } = req.body || {};
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Items array is required' });
    }
    if (items.length > BULK_ITEM_LIMIT) {
      return res.status(400).json({ error: `At most ${BULK_ITEM_LIMIT} items per request` });
    }
    res.json(regradeFromList(req.user.id, items, { includeGraded: !!includeGraded, dryRun: !!dryRun }));
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/inventory/set-condition
 * Body: { to, cardIds?, all?, overwrite? }. `all: true` regrades the whole
 * collection; otherwise `cardIds` is required. Without `overwrite`, only
 * copies with no condition recorded change (see setConditionForCards).
 */
router.post('/set-condition', authenticate, (req, res, next) => {
  try {
    const { to, cardIds, all = false, overwrite = false } = req.body || {};
    if (!all && (!Array.isArray(cardIds) || cardIds.length === 0)) {
      return res.status(400).json({ error: 'cardIds array is required unless all is set' });
    }
    res.json({ success: true, ...setConditionForCards(req.user.id, { cardIds: all ? null : cardIds, to, overwrite: !!overwrite }) });
  } catch (error) {
    if (/condition/i.test(error.message)) return res.status(400).json({ error: error.message });
    next(error);
  }
});

/**
 * POST /api/inventory/remove-cards
 * Take every copy of the chosen cards out. Body: { cardIds, confirm: "CONFIRM" }
 *
 * The typed word is checked here as well as in the dialog, for the reason
 * DELETE /collection checks its own: the request has to carry the
 * confirmation to mean what the dialog claimed it meant.
 */
router.post('/remove-cards', authenticate, (req, res, next) => {
  try {
    const { cardIds, confirm } = req.body || {};

    if (!Array.isArray(cardIds) || cardIds.length === 0) {
      return res.status(400).json({ error: 'cardIds array is required' });
    }

    if (String(confirm ?? '').trim() !== 'CONFIRM') {
      return res.status(400).json({ error: 'Type CONFIRM to remove these cards' });
    }

    res.json({ success: true, ...removeCardsFromCollection(req.user.id, cardIds, { source: 'bulk_remove' }) });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/inventory/collection/summary
 * What clearing the collection would take. Read-only; the confirmation
 * dialog quotes these numbers back before asking anyone to type anything.
 */
router.get('/collection/summary', authenticate, (req, res, next) => {
  try {
    res.json(summarizeCollectionForClear(req.user.id));
  } catch (error) {
    next(error);
  }
});

/**
 * DELETE /api/inventory/collection
 * Empty the caller's collection. Body: { confirm: "<your username>" }
 *
 * The typed confirmation is checked here and not only in the browser. A
 * dialog can be skipped — this endpoint is one call away from anything
 * holding an API key — so the phrase has to be part of the request itself
 * for the request to mean what the dialog claimed it meant.
 */
router.delete('/collection', authenticate, (req, res, next) => {
  try {
    const confirm = String(req.body?.confirm ?? '').trim();

    if (confirm !== req.user.username) {
      return res.status(400).json({
        error: 'Type your username exactly to confirm clearing your collection',
      });
    }

    res.json({ success: true, ...clearCollection(req.user.id, { source: 'bulk_remove' }) });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/inventory/availability
 * How many copies of each printing and finish are still free to spend.
 * Pass deckId to exclude the deck being edited from the committed count.
 */
router.get('/availability', authenticate, (req, res, next) => {
  try {
    const { deckId, printingIds } = req.query;

    const ids = printingIds
      ? String(printingIds).split(',').map((id) => parseInt(id, 10)).filter(Number.isInteger)
      : null;

    const items = getAvailability(
      req.user.id,
      deckId ? parseInt(deckId, 10) : null,
      ids
    );

    res.json({ items });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/inventory/sellable
 * Owned rows with the copies free to sell, for ManaSlinger.
 */
router.get('/sellable', authenticate, (req, res, next) => {
  try {
    res.json({ items: getSellableInventory(req.user.id) });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/inventory/sold
 * Take sold copies out of the collection. Body: { items: [{ scryfallId,
 * isFoil, condition, quantity }], reference }.
 */
router.post('/sold', authenticate, (req, res, next) => {
  try {
    const { items, reference } = req.body || {};
    if (!Array.isArray(items) || items.length === 0 || items.length > BULK_ITEM_LIMIT) {
      return res.status(400).json({ error: `items must be an array of 1-${BULK_ITEM_LIMIT}` });
    }
    res.json(recordSales(req.user.id, items, { reference: reference ? String(reference).slice(0, 200) : null }));
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/inventory/builder
 * Owned printings with availability, for the deck builder's inventory panel.
 */
router.get('/builder', authenticate, (req, res, next) => {
  try {
    const { deckId, name, type, subtype, text, ability, rarity, colors, colorIdentity, maxCmc, onlyFree, format, role, page, limit } = req.query;

    // "Fits this deck": rank by the deck's themes instead of by name. The
    // themes are read from the deck unless named, and travel back with the
    // feed so the panel can say what it ranked for.
    const fit = req.query.fit === 'true' && deckId
      ? deckFitThemes(req.user.id, parseInt(deckId, 10), {
        themeKey: req.query.fitTheme || null,
        secondaryThemeKey: req.query.fitSecondary === undefined ? null : String(req.query.fitSecondary),
      })
      : null;

    const result = getBuilderInventory(
      req.user.id,
      deckId ? parseInt(deckId, 10) : null,
      {
        name,
        type,
        subtype,
        text,
        ability,
        rarity: RARITIES.includes(rarity) ? rarity : 'all',
        colors: colors ? String(colors).split(',').filter(Boolean) : [],
        colorMode: req.query.colorMode || 'includes',
        // Fit mode stays inside the deck's colours and format unless the
        // panel's own filters already narrowed further.
        colorIdentity: colorIdentity ?? (fit ? fit.identity : undefined),
        maxCmc,
        onlyFree: onlyFree === 'true' || onlyFree === '1',
        format: format || (fit ? fit.format : undefined),
        role,
        fitThemes: fit ? fit.themes : null,
        page: page ? parseInt(page, 10) : 1,
        limit: limit ? Math.min(parseInt(limit, 10), 200) : 60
      }
    );

    res.json(fit
      ? {
        ...result,
        fit: {
          themes: fit.themes.map((t) => ({ key: t.key, label: t.label })),
          options: fit.options,
          fromPlan: fit.fromPlan,
        },
      }
      : result);
  } catch (error) {
    if (/not one of yours/i.test(error.message)) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

/**
 * POST /api/inventory/bulk-resolve
 * Resolve bulk-add lines to printings without writing anything, so the
 * preview can show which card each line maps to.
 */
router.post('/bulk-resolve', authenticate, (req, res, next) => {
  try {
    const { items } = req.body;

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Items array is required' });
    }

    res.json({ items: resolveBulkAddItems(items) });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/inventory/quick-add
 * Quick-add a single card to inventory
 *
 * `quantity` is how many copies to ADD, not what the row should end up
 * holding. It used to be passed straight to setOwnedPrintingQuantity, so
 * quick-adding one copy of a card you owned five of left you owning one — and
 * answered 200. The name of this endpoint is "add"; it now adds.
 *
 * The response carries `quantity` (the row's new total) and `added`, so a
 * caller can tell the user what they now have rather than guessing.
 */
router.post('/quick-add', authenticate, (req, res, next) => {
  try {
    const { printingId, quantity = 1, isFoil = false, source, condition } = req.body;

    if (!printingId) {
      return res.status(400).json({ error: 'printingId is required' });
    }

    // Rejected here rather than silently coerced: a client sending 0 or -1
    // means something this endpoint cannot do, and quietly adding 1 instead
    // would be the same class of surprise this fix exists to remove.
    if (!Number.isInteger(quantity) || quantity < 1) {
      return res.status(400).json({ error: 'quantity must be a whole number of at least 1' });
    }

    const result = addOwnedPrintingQuantity(req.user.id, printingId, quantity, isFoil, {
      source: auditSource(source, 'quick_add'),
      condition,
    });
    // The card and its price ride along so the page can say what was added
    // and what it is worth — the price is the part of adding a card people
    // actually wait for.
    res.json({ ...result, card: describeAddedPrinting(printingId, isFoil, quantity) });
  } catch (error) {
    next(error);
  }
});

export default router;
