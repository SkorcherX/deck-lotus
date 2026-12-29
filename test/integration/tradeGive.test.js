/**
 * Answering a trade request by giving the card, with nothing asked in return.
 *
 * Run with `npm run test:integration`.
 */
import test, { beforeEach, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'deck-lotus-give-')), 'test.db');
process.env.JWT_SECRET ||= 'test-only-secret-'.padEnd(48, 'x');

const { runMigrations } = await import('../../src/db/index.js');
const { default: db } = await import('../../src/db/connection.js');
const {
  createTrade, createTradeRequest, acceptTrade, declineTrade, giveTrade, getTradeById, getDisruptions, countPendingIncoming,
} = await import('../../src/services/tradeService.js');

let asker, owner, bolt, brainstorm;

const rows = (userId, printingId) => db.all(
  `SELECT quantity, is_foil, condition FROM owned_printings
    WHERE user_id = ? AND printing_id = ? AND quantity > 0 ORDER BY is_foil`, [userId, printingId]
).map((r) => ({ ...r }));

const ask = (...items) => createTradeRequest(asker, owner, items);

before(async () => {
  await runMigrations();
  for (const name of ['asker', 'owner']) {
    db.run(`INSERT INTO users (username, email, password_hash) VALUES (?, ?, 'x')`, [name, `${name}@example.com`]);
  }
  asker = db.get(`SELECT id FROM users WHERE username = 'asker'`).id;
  owner = db.get(`SELECT id FROM users WHERE username = 'owner'`).id;
  db.run(`INSERT INTO sets (code, name) VALUES ('AAA','Set A')`);
  const add = (name) => {
    db.run(`INSERT INTO cards (name, name_normalized, type_line) VALUES (?, ?, 'Instant')`, [name, name.toLowerCase()]);
    const id = db.get(`SELECT id FROM cards WHERE name = ?`, [name]).id;
    db.run(`INSERT INTO printings (card_id, uuid, set_code, collector_number) VALUES (?, ?, 'AAA', '1')`, [id, `uuid-${name}`]);
    return db.get(`SELECT id FROM printings WHERE uuid = ?`, [`uuid-${name}`]).id;
  };
  bolt = add('Bolt');
  brainstorm = add('Brainstorm');
});

beforeEach(() => {
  for (const table of ['trades', 'decks', 'owned_printings']) db.run(`DELETE FROM ${table}`);
  const own = (printing, foil, condition) => db.run(
    `INSERT INTO owned_printings (user_id, printing_id, quantity, is_foil, condition) VALUES (?, ?, 1, ?, ?)`,
    [owner, printing, foil, condition]
  );
  own(bolt, 0, '');
  own(bolt, 1, 'LP');
  own(brainstorm, 0, '');
});

test('giving moves the exact copy and finishes the trade with nothing back', () => {
  const request = ask({ printingId: bolt, isFoil: true, quantity: 1 });
  const trade = giveTrade(request.id, owner);

  assert.equal(trade.status, 'accepted');
  assert.equal(trade.isGift, true);
  assert.deepEqual(trade.receiving, []);
  assert.deepEqual(rows(owner, bolt), [{ quantity: 1, is_foil: 0, condition: '' }]);
  assert.deepEqual(rows(asker, bolt), [{ quantity: 1, is_foil: 1, condition: 'LP' }]);
  assert.equal(countPendingIncoming(owner), 0);
  assert.equal(countPendingIncoming(asker), 0);
  assert.throws(() => giveTrade(request.id, owner), /already accepted/);
});

test('cards kept back stay put and are shown as declined', () => {
  const request = ask({ printingId: bolt, quantity: 1 }, { printingId: brainstorm, quantity: 1 });
  const kept = request.receiving.find((i) => i.printingId === brainstorm).id;
  const trade = giveTrade(request.id, owner, [kept]);

  assert.deepEqual(trade.declinedItems.map((i) => i.cardName), ['Brainstorm']);
  assert.equal(rows(owner, brainstorm).length, 1);
  assert.equal(rows(asker, brainstorm).length, 0);
  assert.equal(rows(asker, bolt).length, 1);
});

test('only the person asked can give, and not by keeping everything', () => {
  const request = ask({ printingId: bolt, quantity: 1 });

  assert.throws(() => giveTrade(request.id, asker), /not waiting on you/);
  assert.throws(() => giveTrade(request.id, owner, [request.receiving[0].id]), /decline the whole trade/);
  assert.equal(rows(asker, bolt).length, 0);
});

test('a give that cannot go through leaves the request open', () => {
  const request = ask({ printingId: bolt, quantity: 1 }, { printingId: brainstorm, quantity: 1 });
  db.run(`DELETE FROM owned_printings WHERE user_id = ? AND printing_id = ?`, [owner, brainstorm]);

  assert.throws(() => giveTrade(request.id, owner), /only 0 copies left/);
  assert.equal(getTradeById(request.id, owner).canCounter, true);
  assert.equal(rows(asker, bolt).length, 0);
});

test('a request to keep is a plain yes or no for the owner', () => {
  const keep = () => createTrade(asker, owner, [{ printingId: bolt, quantity: 1, direction: 'receive' }]);

  const refused = keep();
  const seen = getTradeById(refused.id, owner);
  assert.deepEqual([seen.canAccept, seen.canDecline, seen.canCounter], [true, true, false]);
  assert.throws(() => acceptTrade(refused.id, asker), /not waiting on you/);
  declineTrade(refused.id, owner);
  assert.equal(rows(asker, bolt).length, 0);

  acceptTrade(keep().id, owner);
  assert.equal(rows(asker, bolt).length, 1);
  assert.equal(rows(owner, bolt).filter((r) => r.is_foil === 0).length, 0);
});

test('a deck that listed the given card is told', () => {
  db.run(`INSERT INTO decks (user_id, name, format, status) VALUES (?, 'Storm', 'legacy', 'ready')`, [owner]);
  const deckId = db.get(`SELECT id FROM decks WHERE name = 'Storm'`).id;
  db.run(`INSERT INTO deck_cards (deck_id, printing_id, quantity) VALUES (?, ?, 1)`, [deckId, brainstorm]);

  giveTrade(ask({ printingId: brainstorm, quantity: 1 }).id, owner);

  assert.deepEqual(getDisruptions(owner).map((d) => [d.deckName, d.cardName]), [['Storm', 'Brainstorm']]);
});
