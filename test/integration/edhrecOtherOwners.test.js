/**
 * EDHREC's Collection column: who else holds a recommended card. Copies lent out
 * or in a deck are not available, and nothing says which it was.
 *
 * Run with `npm run test:integration`.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'deck-lotus-edhrec-owners-')), 'test.db');

const names = ['Sol Ring', 'Arcane Signet', 'Island'];
const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({
    container: { json_dict: {
      card: { name: 'Test Commander', num_decks: 10 },
      cardlists: [{ tag: 'top', header: 'Top', cardviews: names.map((name) => ({ name, num_decks: 5, potential_decks: 10, synergy: 0.1 })) }],
    } },
  }));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
process.env.EDHREC_URL = `http://127.0.0.1:${server.address().port}`;

const { runMigrations, closeDb } = await import('../../src/db/index.js');
const { default: db } = await import('../../src/db/connection.js');
const { getCommanderRecommendations } = await import('../../src/services/edhrecService.js');

const users = {};
const printing = {};

before(async () => {
  await runMigrations();
  for (const u of ['me', 'lender', 'zoe']) {
    db.run(`INSERT INTO users (username, email, password_hash) VALUES (?, ?, 'x')`, [u, `${u}@example.test`]);
    users[u] = db.get(`SELECT id FROM users WHERE username = ?`, [u]).id;
  }
  db.run(`INSERT INTO sets (code, name) VALUES ('AAA','Set A')`);
  for (const name of names) {
    db.run(`INSERT INTO cards (name, name_normalized, type_line) VALUES (?, ?, ?)`,
      [name, name.toLowerCase(), name === 'Island' ? 'Basic Land — Island' : 'Artifact']);
    db.run(`INSERT INTO printings (card_id, uuid, set_code, collector_number, rarity)
            VALUES ((SELECT id FROM cards WHERE name = ?), ?, 'AAA', '1', 'common')`, [name, name]);
    printing[name] = db.get(`SELECT id FROM printings WHERE uuid = ?`, [name]).id;
  }
  const own = (u, name, n) => db.run(
    `INSERT INTO owned_printings (user_id, printing_id, quantity, is_foil) VALUES (?, ?, ?, 0)`, [users[u], printing[name], n]);
  own('lender', 'Sol Ring', 1);
  own('zoe', 'Sol Ring', 2);
  own('zoe', 'Island', 9);
  own('me', 'Arcane Signet', 1);

  // The lender's only Sol Ring is out; one of zoe's is in a deck.
  db.run(`INSERT INTO card_loans (lender_user_id, borrower_user_id, printing_uuid, card_name, quantity, is_foil, status)
          VALUES (?, ?, 'Sol Ring', 'Sol Ring', 1, 0, 'active')`, [users.lender, users.zoe]);
  db.run(`INSERT INTO decks (user_id, name, format, status) VALUES (?, 'Secret', 'casual', 'ready')`, [users.zoe]);
  db.run(`INSERT INTO deck_cards (deck_id, printing_id, quantity, board_type)
          VALUES ((SELECT id FROM decks), ?, 1, 'mainboard')`, [printing['Sol Ring']]);
});

after(() => { server.close(); closeDb(); });

test('names other owners, those with a copy to spare first, deck copies taken off', async () => {
  const { cards } = await getCommanderRecommendations(users.me, 'Test Commander');
  const card = (name) => cards.find((c) => c.name === name);

  assert.deepEqual(card('Sol Ring').otherOwners, [
    { userId: users.zoe, username: 'zoe', totalOwned: 2, available: 1 },
    { userId: users.lender, username: 'lender', totalOwned: 1, available: 0 },
  ]);
  assert.equal(card('Sol Ring').owned, 0);
  assert.deepEqual(card('Arcane Signet').otherOwners, [], 'the caller is never listed');
  assert.deepEqual(card('Island').otherOwners, [], 'basics are free, so nobody is named');
});
