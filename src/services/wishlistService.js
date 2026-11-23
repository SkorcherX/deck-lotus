/**
 * Wishlists — cards you are not ready to buy yet. See migration 055.
 *
 * Nothing here feeds readiness, deck shortfalls or the shopping list's
 * quantityNeeded. A wishlist reaches the Shopping page only when it is priced
 * on purpose (getShoppingList's `wishlistId`), or when its cards are moved to
 * the wanted list with moveToWanted — at which point they are a decision to
 * buy and behave like any other wanted card.
 */
import db from '../db/connection.js';
import { parseDeckList, findCard } from './importService.js';
import { cheapestPrintingOf } from './cheapestPrinting.js';
import { addWantedCard } from './shoppingService.js';

export class WishlistError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

const NAME_MAX = 80;

function cleanName(name) {
  const value = String(name ?? '').trim().slice(0, NAME_MAX);
  if (!value) throw new WishlistError('A wishlist needs a name');
  return value;
}

/** The list, or a 404 — never somebody else's. */
function ownList(userId, wishlistId) {
  const list = db.get('SELECT * FROM wishlists WHERE id = ? AND user_id = ?', [wishlistId, userId]);
  if (!list) throw new WishlistError('Wishlist not found', 404);
  return list;
}

/** Each list with its card count and market value (TCGplayer, foil → normal). */
export function getWishlists(userId) {
  return db.all(`
    SELECT w.id, w.name, w.note, w.created_at, w.updated_at,
           COALESCE(SUM(wi.quantity), 0) as total_cards,
           COUNT(wi.id) as line_count,
           COALESCE(SUM(wi.quantity * COALESCE(
             CASE WHEN wi.is_foil = 1 THEN (SELECT price FROM prices WHERE printing_uuid = p.uuid AND provider = 'tcgplayer' AND price_type = 'foil' LIMIT 1) END,
             (SELECT price FROM prices WHERE printing_uuid = p.uuid AND provider = 'tcgplayer' AND price_type = 'normal' LIMIT 1)
           )), 0) as total_value
      FROM wishlists w
      LEFT JOIN wishlist_items wi ON wi.wishlist_id = w.id
      LEFT JOIN printings p ON p.id = wi.printing_id
     WHERE w.user_id = ?
     GROUP BY w.id
     ORDER BY w.name COLLATE NOCASE
  `, [userId]).map((row) => ({
    id: row.id,
    name: row.name,
    note: row.note,
    totalCards: row.total_cards,
    lineCount: row.line_count,
    totalValue: Math.round(row.total_value * 100) / 100,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

/** One list with its cards, each priced and marked with how many you own. */
export function getWishlist(userId, wishlistId) {
  const list = ownList(userId, wishlistId);
  const items = db.all(`
    SELECT wi.id, wi.quantity, wi.is_foil, wi.note, wi.created_at,
           c.id as card_id, c.name, c.mana_cost, c.type_line,
           p.id as printing_id, p.set_code, p.collector_number, p.rarity, p.image_url,
           s.name as set_name,
           COALESCE(
             CASE WHEN wi.is_foil = 1 THEN (SELECT price FROM prices WHERE printing_uuid = p.uuid AND provider = 'tcgplayer' AND price_type = 'foil' LIMIT 1) END,
             (SELECT price FROM prices WHERE printing_uuid = p.uuid AND provider = 'tcgplayer' AND price_type = 'normal' LIMIT 1)
           ) as price,
           (SELECT COALESCE(SUM(op.quantity), 0) FROM owned_printings op
              JOIN printings op_p ON op_p.id = op.printing_id
             WHERE op.user_id = ? AND op_p.card_id = c.id) as owned
      FROM wishlist_items wi
      JOIN printings p ON p.id = wi.printing_id
      JOIN cards c ON c.id = p.card_id
      LEFT JOIN sets s ON s.code = p.set_code
     WHERE wi.wishlist_id = ?
     ORDER BY c.name COLLATE NOCASE
  `, [userId, list.id]).map((row) => ({
    id: row.id,
    cardId: row.card_id,
    printingId: row.printing_id,
    name: row.name,
    manaCost: row.mana_cost,
    typeLine: row.type_line,
    setCode: row.set_code,
    setName: row.set_name,
    collectorNumber: row.collector_number,
    rarity: row.rarity,
    imageUrl: row.image_url,
    quantity: row.quantity,
    isFoil: row.is_foil === 1,
    note: row.note,
    price: row.price != null ? Number(row.price) : null,
    owned: row.owned,
    addedAt: row.created_at,
  }));

  const totalValue = items.reduce((sum, i) => sum + (i.price || 0) * i.quantity, 0);
  return {
    id: list.id,
    name: list.name,
    note: list.note,
    items,
    totalCards: items.reduce((sum, i) => sum + i.quantity, 0),
    totalValue: Math.round(totalValue * 100) / 100,
    unpriced: items.filter((i) => i.price == null).length,
  };
}

export function createWishlist(userId, { name, note = null } = {}) {
  const result = db.run(
    'INSERT INTO wishlists (user_id, name, note) VALUES (?, ?, ?)',
    [userId, cleanName(name), note ? String(note).slice(0, 500) : null]
  );
  return { id: Number(result.lastInsertRowid), name: cleanName(name) };
}

export function updateWishlist(userId, wishlistId, { name, note } = {}) {
  const list = ownList(userId, wishlistId);
  db.run(
    'UPDATE wishlists SET name = ?, note = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
    [name !== undefined ? cleanName(name) : list.name, note !== undefined ? (note ? String(note).slice(0, 500) : null) : list.note, list.id]
  );
  return { id: list.id };
}

export function deleteWishlist(userId, wishlistId) {
  const list = ownList(userId, wishlistId);
  db.run('DELETE FROM wishlist_items WHERE wishlist_id = ?', [list.id]);
  db.run('DELETE FROM wishlists WHERE id = ?', [list.id]);
  return { deleted: true };
}

function touch(wishlistId) {
  db.run('UPDATE wishlists SET updated_at = CURRENT_TIMESTAMP WHERE id = ?', [wishlistId]);
}

/**
 * Add a printing (or a card, resolved to its cheapest English printing like
 * every other bare-name path). Additive, like the wanted list: two clicks
 * mean two copies.
 */
export function addWishlistItem(userId, wishlistId, { printingId, cardId, quantity = 1, isFoil = false, note = null } = {}) {
  const list = ownList(userId, wishlistId);
  let pid = printingId ? parseInt(printingId, 10) : null;
  if (!pid && cardId) pid = cheapestPrintingOf(parseInt(cardId, 10));
  if (!pid) throw new WishlistError('A printingId or cardId is required');

  const printing = db.get(
    'SELECT p.id, p.set_code, p.collector_number, c.name FROM printings p JOIN cards c ON c.id = p.card_id WHERE p.id = ?',
    [pid]
  );
  if (!printing) throw new WishlistError('Printing not found', 404);

  const qty = Math.max(1, parseInt(quantity, 10) || 1);
  db.run(
    `INSERT INTO wishlist_items (wishlist_id, printing_id, quantity, is_foil, note)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(wishlist_id, printing_id, is_foil) DO UPDATE SET
       quantity = quantity + excluded.quantity,
       note = COALESCE(excluded.note, note),
       updated_at = CURRENT_TIMESTAMP`,
    [list.id, printing.id, qty, isFoil ? 1 : 0, note]
  );
  touch(list.id);
  return { wishlistId: list.id, wishlistName: list.name, name: printing.name, setCode: printing.set_code, collectorNumber: printing.collector_number, quantity: qty };
}

/** Pasted lines, same parser as the deck import and Bulk Add. Never fails as a whole. */
export function addWishlistItemsBulk(userId, wishlistId, text) {
  ownList(userId, wishlistId);
  const parsed = parseDeckList(text || '');
  const added = [];
  const unresolved = [];
  for (const line of parsed) {
    const card = findCard(line.name, line.setCode, line.collectorNumber);
    if (!card) {
      unresolved.push({ line: line.line ?? null, name: line.name ?? null });
      continue;
    }
    const printingId = line.setCode ? card.printing_id : (cheapestPrintingOf(card.id) || card.printing_id);
    added.push(addWishlistItem(userId, wishlistId, { printingId, quantity: line.quantity, isFoil: !!line.isFoil }));
  }
  return { added, unresolved, parsed: parsed.length };
}

/** The item, checked through its list's owner. */
function ownItem(userId, itemId) {
  const item = db.get(
    `SELECT wi.* FROM wishlist_items wi JOIN wishlists w ON w.id = wi.wishlist_id
      WHERE wi.id = ? AND w.user_id = ?`,
    [itemId, userId]
  );
  if (!item) throw new WishlistError('Wishlist card not found', 404);
  return item;
}

/** Exact count, note, or both. Zero or less removes the row. */
export function updateWishlistItem(userId, itemId, { quantity, note } = {}) {
  const item = ownItem(userId, itemId);
  if (quantity !== undefined) {
    const next = parseInt(quantity, 10);
    if (!Number.isFinite(next) || next <= 0) return removeWishlistItem(userId, itemId);
    db.run('UPDATE wishlist_items SET quantity = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [next, item.id]);
  }
  if (note !== undefined) {
    db.run('UPDATE wishlist_items SET note = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [note ? String(note).slice(0, 500) : null, item.id]);
  }
  touch(item.wishlist_id);
  return { removed: false };
}

export function removeWishlistItem(userId, itemId) {
  const item = ownItem(userId, itemId);
  db.run('DELETE FROM wishlist_items WHERE id = ?', [item.id]);
  touch(item.wishlist_id);
  return { removed: true };
}

/**
 * Pull the trigger: copy items to the wanted list, and take them off the
 * wishlist unless `keep`. `itemIds` empty or absent means the whole list.
 * One transaction, so a failure part-way never leaves a card on both lists
 * or on neither.
 */
export function moveToWanted(userId, wishlistId, { itemIds = null, keep = false } = {}) {
  const list = ownList(userId, wishlistId);
  const ids = Array.isArray(itemIds) && itemIds.length ? new Set(itemIds.map(Number)) : null;
  const items = db.all('SELECT * FROM wishlist_items WHERE wishlist_id = ?', [list.id])
    .filter((i) => !ids || ids.has(i.id));

  db.transaction(() => {
    for (const item of items) {
      addWantedCard(userId, {
        printingId: item.printing_id,
        quantity: item.quantity,
        isFoil: item.is_foil === 1,
        note: item.note || `From wishlist: ${list.name}`,
      });
      if (!keep) db.run('DELETE FROM wishlist_items WHERE id = ?', [item.id]);
    }
    touch(list.id);
  });

  return { moved: items.length, copies: items.reduce((s, i) => s + i.quantity, 0), kept: !!keep };
}
