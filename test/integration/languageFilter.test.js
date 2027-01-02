/**
 * The Collection page's language filter: only languages actually owned are
 * offered, and the old 'en' default counts as English.
 *
 * Run with `npm run test:integration`.
 */
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'deck-lotus-lang-')), 'test.db');

const { runMigrations } = await import('../../src/db/index.js');
const { default: db } = await import('../../src/db/connection.js');
const { addOwnedPrintingQuantity } = await import('../../src/services/cardService.js');
const { getInventory, getInventoryStats } = await import('../../src/services/inventoryService.js');

let user;
let other;

const names = (scope, language) => {
  const { cards, pagination } = getInventory(scope, { language });
  assert.equal(pagination.totalCards, cards.length);
  return cards.map((c) => c.name);
};

before(async () => {
  await runMigrations();
  const mk = (name) => {
    db.run(`INSERT INTO users (username, email, password_hash) VALUES (?, ?, 'x')`, [name, `${name}@example.com`]);
    return db.get(`SELECT id FROM users WHERE username = ?`, [name]).id;
  };
  user = mk('owner');
  other = mk('other');
  db.run(`INSERT INTO sets (code, name) VALUES ('WAR', 'War of the Spark')`);
  const printing = (name, num, language) => {
    db.run(`INSERT OR IGNORE INTO cards (name, name_normalized, type_line) VALUES (?, ?, 'Instant')`, [name, name.toLowerCase()]);
    const card = db.get(`SELECT id FROM cards WHERE name = ?`, [name]).id;
    db.run(
      `INSERT INTO printings (card_id, uuid, set_code, collector_number, rarity, language, image_url)
       VALUES (?, ?, 'WAR', ?, 'rare', ?, ?)`,
      [card, `u-${num}`, num, language, `img-${num}`]
    );
    return db.get(`SELECT id FROM printings WHERE uuid = ?`, [`u-${num}`]).id;
  };
  addOwnedPrintingQuantity(user, printing('Bolt', '1', 'English'), 3, false);
  addOwnedPrintingQuantity(user, printing('Bolt', '1★', 'Japanese'), 1, false);
  addOwnedPrintingQuantity(user, printing('Shock', '2', 'en'), 1, false);
  addOwnedPrintingQuantity(user, printing('Opt', '3', 'German'), 1, false);
  addOwnedPrintingQuantity(other, printing('Duress', '4', 'Korean'), 1, false);
  printing('Unowned', '5', 'Russian');
});

test('only owned languages are offered, per scope, English once and first', () => {
  assert.deepEqual(getInventoryStats(user).languages, ['English', 'German', 'Japanese']);
  assert.deepEqual(getInventoryStats(other).languages, ['Korean']);
  assert.deepEqual(getInventoryStats([user, other]).languages, ['English', 'German', 'Japanese', 'Korean']);
});

test('filters by language, by non-English, and not at all', () => {
  assert.deepEqual(names(user, 'Japanese'), ['Bolt']);
  assert.deepEqual(names(user, 'English'), ['Bolt', 'Shock']);
  assert.deepEqual(names(user, 'foreign'), ['Bolt', 'Opt']);
  assert.deepEqual(names(user, 'Korean'), []);
  assert.deepEqual(names([user, other], 'Korean'), ['Duress']);
  assert.equal(names(user, 'all').length, 3);
});

test('the row shows the art of the copy that matched', () => {
  assert.equal(getInventory(user, { language: 'Japanese' }).cards[0].image_url, 'img-1★');
  assert.equal(getInventory(user, {}).cards[0].image_url, 'img-1');
});
