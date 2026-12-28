/**
 * "Other Collections" on the card popup: who else holds a card, and how many
 * copies could be traded or lent — without giving away what is in a deck.
 *
 * Run with `npm run test:integration`.
 */
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'deck-lotus-owners-')), 'test.db');

const { runMigrations } = await import('../../src/db/index.js');
const { default: db } = await import('../../src/db/connection.js');
const { getOtherOwners, requestLoans, approveLoan, markReturned } = await import('../../src/services/loanService.js');

let viewer, owner, cardId, printingId;

before(async () => {
  await runMigrations();
  for (const name of ['viewer', 'owner']) {
    db.run(`INSERT INTO users (username, email, password_hash) VALUES (?, ?, 'x')`, [name, `${name}@example.com`]);
  }
  viewer = db.get(`SELECT id FROM users WHERE username = 'viewer'`).id;
  owner = db.get(`SELECT id FROM users WHERE username = 'owner'`).id;

  db.run(`INSERT INTO sets (code, name) VALUES ('AAA','Set A')`);
  db.run(`INSERT INTO cards (name, name_normalized, type_line) VALUES ('Force of Will','force of will','Instant')`);
  cardId = db.get(`SELECT id FROM cards`).id;
  db.run(`INSERT INTO printings (card_id, uuid, set_code, collector_number, rarity) VALUES (?, 'uuid-fow', 'AAA', '1', 'rare')`, [cardId]);
  printingId = db.get(`SELECT id FROM printings`).id;

  const own = (userId, quantity, isFoil, condition) => db.run(
    `INSERT INTO owned_printings (user_id, printing_id, quantity, is_foil, condition) VALUES (?, ?, ?, ?, ?)`,
    [userId, printingId, quantity, isFoil, condition]
  );
  own(viewer, 4, 0, '');
  own(owner, 1, 0, '');
  own(owner, 1, 0, 'NM');
  own(owner, 1, 1, '');
});

test('lists other owners only, with conditions summed and finishes apart', () => {
  const [entry, ...rest] = getOtherOwners(viewer, cardId);
  assert.equal(rest.length, 0);
  assert.equal(entry.username, 'owner');
  assert.equal(entry.totalOwned, 3);
  assert.equal(entry.available, 3);
  assert.deepEqual(entry.printings.map((p) => [p.is_foil, p.quantity]), [[0, 2], [1, 1]]);
});

test('a copy in a deck is not available, and nothing says a deck is why', () => {
  db.run(`INSERT INTO decks (user_id, name, format, status) VALUES (?, 'Secret', 'casual', 'ready')`, [owner]);
  db.run(
    `INSERT INTO deck_cards (deck_id, printing_id, quantity, is_sideboard, is_foil, board_type)
     VALUES ((SELECT id FROM decks), ?, 2, 0, 0, 'mainboard')`,
    [printingId]
  );
  const [entry] = getOtherOwners(viewer, cardId);
  assert.equal(entry.totalOwned, 3);
  assert.equal(entry.available, 1);
  assert.deepEqual(entry.printings.map((p) => p.available), [0, 1], 'the finish the deck lists goes first');
  assert.ok(!JSON.stringify(entry).toLowerCase().includes('deck'));

  // Three in the deck and only two non-foils: the foil covers the third.
  db.run(`UPDATE deck_cards SET quantity = 3`);
  assert.equal(getOtherOwners(viewer, cardId)[0].available, 0);
  db.run(`UPDATE deck_cards SET quantity = 2`);
});

test('a lent copy is owned but not available until it comes back', () => {
  const { loans: [loan] } = requestLoans(viewer, owner, [{ printingId, quantity: 1, isFoil: true }]);
  assert.equal(getOtherOwners(viewer, cardId)[0].available, 1, 'asking changes nothing');

  approveLoan(loan.id, owner);
  const [entry] = getOtherOwners(viewer, cardId);
  assert.equal(entry.totalOwned, 3);
  assert.equal(entry.available, 0);
  assert.deepEqual(entry.printings.map((p) => p.available), [0, 0]);

  markReturned(loan.id, owner);
  assert.equal(getOtherOwners(viewer, cardId)[0].available, 1);
});

test("the popup's own count skips proxy decks and takes off lent copies", async () => {
  const { getCardOwnershipAndUsage } = await import('../../src/services/cardService.js');
  const { getInventory } = await import('../../src/services/inventoryService.js');

  // The owner holds 3, with 2 in the deck above.
  db.run(`INSERT INTO decks (user_id, name, format, status, is_proxy) VALUES (?, 'Proxies', 'casual', 'ready', 1)`, [owner]);
  db.run(
    `INSERT INTO deck_cards (deck_id, printing_id, quantity, is_sideboard, is_foil, board_type)
     VALUES ((SELECT id FROM decks WHERE name = 'Proxies'), ?, 4, 0, 0, 'mainboard')`,
    [printingId]
  );
  assert.equal(getOtherOwners(viewer, cardId)[0].available, 1, 'a proxy deck uses nothing');
  let usage = getCardOwnershipAndUsage(owner, cardId);
  assert.deepEqual([usage.totalOwned, usage.totalInDecks, usage.available], [3, 2, 1]);
  assert.equal(usage.deckUsage.length, 2, 'the proxy deck is still listed');

  const { loans: [loan] } = requestLoans(viewer, owner, [{ printingId, quantity: 1, isFoil: true }]);
  approveLoan(loan.id, owner);
  usage = getCardOwnershipAndUsage(owner, cardId);
  assert.deepEqual([usage.totalLentOut, usage.available], [1, 0]);
  assert.equal(getInventory(owner, {}).cards[0].available, usage.available, 'same as the Inventory page');
});
