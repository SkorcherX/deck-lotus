/** Mana Pool prices in the real schema: storing, value comparison, deck totals. */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'deck-lotus-mpprices-')), 'test.db');
process.env.DATABASE_PATH = DB_PATH;
process.env.JWT_SECRET ||= 'test-only-secret-'.padEnd(48, 'x');

const { runMigrations, closeDb } = await import('../../src/db/index.js');
const { default: db } = await import('../../src/db/connection.js');
const { storeManaPoolPrices } = await import('../../src/services/manaPoolPrices.js');
const { getDeckPrice } = await import('../../src/services/pricingService.js');
const analytics = await import('../../src/services/analyticsService.js');

let userId;
let raw;
const ids = {};
const price = (uuid, provider, type, amount) => db.run(
  `INSERT INTO prices (printing_uuid, provider, price_type, price) VALUES (?,?,?,?)`, [uuid, provider, type, amount]);

before(async () => {
  await runMigrations();
  const { default: Database } = await import('better-sqlite3');
  raw = new Database(DB_PATH);
  db.run(`INSERT INTO users (username, email, password_hash) VALUES ('u','u@example.test','h')`);
  userId = db.get(`SELECT id FROM users`).id;
  for (const name of ['A', 'B', 'C']) {
    db.run(`INSERT INTO cards (name, name_normalized) VALUES (?,?)`, [name, name.toLowerCase()]);
    db.run(`INSERT INTO printings (card_id, uuid, set_code, collector_number, scryfall_id)
            VALUES ((SELECT id FROM cards WHERE name = ?), ?, 'AAA', '1', ?)`, [name, `u-${name}`, `s-${name}`]);
    ids[name] = db.get(`SELECT id FROM printings WHERE uuid = ?`, [`u-${name}`]).id;
  }
  price('u-A', 'tcgplayer', 'normal', 10);
  price('u-B', 'tcgplayer', 'normal', 5);
  price('u-C', 'cardmarket', 'normal', 99); // euros, and the only price it has
  db.run(`INSERT INTO owned_printings (user_id, printing_id, quantity, is_foil) VALUES (?,?,2,0),(?,?,1,0)`,
    [userId, ids.A, userId, ids.B]);
});

after(() => {
  try { raw.close(); closeDb(); } catch { /* already closed */ }
  try { fs.rmSync(path.dirname(DB_PATH), { recursive: true, force: true }); } catch { /* temp */ }
});

test('without Mana Pool prices the comparison is unknown, not zero', () => {
  assert.equal(analytics.getSummary(userId).comparison, null);
  analytics.recordValueSnapshots();
  assert.equal(analytics.getValueHistory(userId)[0].manaPoolValue, null);
});

test('the two totals cover the same cards, and the chart fills the rest in', () => {
  const { stored } = storeManaPoolPrices(raw, [
    { scryfall_id: 's-A', price_cents_nm: 400, price_market: 450 },
    { scryfall_id: 's-unknown', price_cents_nm: 999 },
  ]);
  assert.equal(stored, 1);

  const s = analytics.getSummary(userId);
  assert.equal(s.totalValue, 25, 'the headline is still TCGplayer');
  assert.deepEqual(s.comparison, { manaPool: 8, tcgplayer: 20, copies: 2, unlistedCopies: 1, unlistedValue: 5 });
  assert.ok(s.pricesAsOf.manaPool);

  analytics.recordValueSnapshots();
  const [day] = analytics.getValueHistory(userId);
  assert.equal(day.value, 25);
  assert.equal(day.manaPoolValue, 13);

  assert.deepEqual(analytics.getPriceCheck(userId).rows.map((r) => r.name), ['A']);
});

test('a refresh drops what sold out, but an empty feed drops nothing', () => {
  db.run(`UPDATE prices SET updated_at = datetime('now', '-1 day')`);
  storeManaPoolPrices(raw, []);
  assert.equal(db.get(`SELECT COUNT(*) AS n FROM prices WHERE provider = 'manapool'`).n, 2);

  storeManaPoolPrices(raw, [{ scryfall_id: 's-B', price_cents_nm: 500 }]);
  assert.deepEqual(db.all(`SELECT printing_uuid AS u FROM prices WHERE provider = 'manapool'`), [{ u: 'u-B' }]);
  assert.equal(db.get(`SELECT COUNT(*) AS n FROM prices WHERE provider = 'tcgplayer'`).n, 2);
});

test('a deck total never adds euros as dollars', () => {
  db.run(`INSERT INTO decks (user_id, name) VALUES (?, 'D')`, [userId]);
  const deckId = db.get(`SELECT id FROM decks`).id;
  for (const name of ['A', 'C']) {
    db.run(`INSERT INTO deck_cards (deck_id, printing_id, quantity) VALUES (?,?,1)`, [deckId, ids[name]]);
  }
  assert.equal(getDeckPrice(deckId).total, 10);
  price('u-C', 'cardkingdom', 'normal', 3);
  assert.equal(getDeckPrice(deckId).total, 13);
});
