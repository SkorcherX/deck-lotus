/**
 * Wishlists: never a need until moved, priced on demand, never another user's.
 */
import test, { before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'deck-lotus-wish-')), 'test.db');
process.env.DATABASE_PATH = DB_PATH;

const { runMigrations, closeDb } = await import('../../src/db/index.js');
const { default: db } = await import('../../src/db/connection.js');
const wish = await import('../../src/services/wishlistService.js');
const { getShoppingList } = await import('../../src/services/shoppingService.js');

let me;
let other;
const printing = {};

before(async () => {
  await runMigrations();
  db.run(`INSERT INTO users (username, email, password_hash) VALUES ('me','m@example.test','x')`);
  db.run(`INSERT INTO users (username, email, password_hash) VALUES ('other','o@example.test','x')`);
  me = db.get(`SELECT id FROM users WHERE username='me'`).id;
  other = db.get(`SELECT id FROM users WHERE username='other'`).id;
  db.run(`INSERT INTO sets (code, name) VALUES ('TST','Test Set')`);
  for (const [i, name] of ['Mox Diamond', 'Force of Will'].entries()) {
    db.run(`INSERT INTO cards (name, name_normalized, type_line, color_identity) VALUES (?,?,?,?)`,
      [name, name.toLowerCase(), 'Artifact', '']);
    const cardId = db.get(`SELECT id FROM cards WHERE name = ?`, [name]).id;
    db.run(`INSERT INTO printings (card_id, set_code, collector_number, uuid, rarity) VALUES (?,?,?,?,?)`,
      [cardId, 'TST', String(i + 1), `uuid-${i}`, 'rare']);
    printing[name] = db.get(`SELECT id FROM printings WHERE uuid = ?`, [`uuid-${i}`]).id;
    db.run(`INSERT INTO prices (printing_uuid, provider, price_type, price) VALUES (?, 'tcgplayer', 'normal', ?)`,
      [`uuid-${i}`, i === 0 ? 400 : 80]);
  }
});

after(() => {
  try { closeDb(); } catch { /* closed */ }
  try { fs.rmSync(path.dirname(DB_PATH), { recursive: true, force: true }); } catch { /* temp */ }
});

describe('wishlists', () => {
  let listId;

  test('a list totals its cards and value', () => {
    listId = wish.createWishlist(me, { name: 'Reserved List someday' }).id;
    wish.addWishlistItem(me, listId, { printingId: printing['Mox Diamond'] });
    wish.addWishlistItem(me, listId, { printingId: printing['Force of Will'], quantity: 2 });
    const [summary] = wish.getWishlists(me);
    assert.equal(summary.totalCards, 3);
    assert.equal(summary.totalValue, 560);
    assert.equal(wish.getWishlist(me, listId).items.length, 2);
  });

  test('is not on the shopping list until priced on purpose', () => {
    assert.equal(getShoppingList(me, []).totalWanted, 0);
    const priced = getShoppingList(me, [], { wishlistId: listId });
    assert.equal(priced.totalWanted, 2); // lines, not copies
  });

  test("somebody else's list cannot be read, priced or edited", () => {
    assert.throws(() => wish.getWishlist(other, listId), /not found/);
    assert.equal(getShoppingList(other, [], { wishlistId: listId }).totalWanted, 0);
    const itemId = wish.getWishlist(me, listId).items[0].id;
    assert.throws(() => wish.updateWishlistItem(other, itemId, { quantity: 9 }), /not found/);
    assert.throws(() => wish.addWishlistItem(other, listId, { printingId: printing['Mox Diamond'] }), /not found/);
  });

  test('moving picked cards to the wanted list takes them off the wishlist', () => {
    const fow = wish.getWishlist(me, listId).items.find((i) => i.name === 'Force of Will');
    const result = wish.moveToWanted(me, listId, { itemIds: [fow.id] });
    assert.equal(result.copies, 2);
    assert.equal(db.get(`SELECT quantity FROM shopping_list_items WHERE user_id = ?`, [me]).quantity, 2);
    assert.deepEqual(wish.getWishlist(me, listId).items.map((i) => i.name), ['Mox Diamond']);
  });

  test('keep leaves the wishlist intact', () => {
    wish.moveToWanted(me, listId, { keep: true });
    assert.equal(wish.getWishlist(me, listId).items.length, 1);
    assert.equal(getShoppingList(me, []).totalWanted, 2);
  });

  test('deleting a list removes its cards', () => {
    wish.deleteWishlist(me, listId);
    assert.equal(db.get(`SELECT COUNT(*) c FROM wishlist_items`).c, 0);
  });
});
