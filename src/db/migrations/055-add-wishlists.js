/**
 * Wishlists: cards you might buy one day but are not ready to.
 *
 * Deliberately separate from `shopping_list_items` (the wanted list). The
 * wanted list is "ready to buy" and feeds the shopping list, readiness's
 * neighbours and the Mana Pool cart; a wishlist feeds nothing. A card moves
 * from a wishlist to the wanted list only when somebody presses the button.
 *
 * Several named lists rather than tags: the unit you price is a group, and a
 * named list already is one. A card may sit on more than one list — one row
 * per list.
 *
 * `printing_id` references `printings`, which the MTGJSON import clears, so
 * scripts/import-mtgjson.js backs these rows up and restores them by printing
 * uuid, same as the wanted list. backupService carries both tables.
 */
export function up(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS wishlists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      note TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_wishlists_user ON wishlists(user_id);

    CREATE TABLE IF NOT EXISTS wishlist_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wishlist_id INTEGER NOT NULL,
      printing_id INTEGER NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1,
      is_foil INTEGER NOT NULL DEFAULT 0,
      note TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (wishlist_id) REFERENCES wishlists(id) ON DELETE CASCADE,
      FOREIGN KEY (printing_id) REFERENCES printings(id) ON DELETE CASCADE,
      UNIQUE(wishlist_id, printing_id, is_foil)
    );

    CREATE INDEX IF NOT EXISTS idx_wishlist_items_list ON wishlist_items(wishlist_id);
  `);
  console.log('✓ Added wishlists and wishlist_items');
}

export function down(db) {
  db.exec(`
    DROP TABLE IF EXISTS wishlist_items;
    DROP TABLE IF EXISTS wishlists;
  `);
}
