import test from 'node:test';
import assert from 'node:assert/strict';
import { commanderFormats } from '../src/shared/commanderFormats.js';

test('a common creature leads Pauper Commander only, not Commander', () => {
  assert.deepEqual(
    commanderFormats('{"brawl":false,"commander":false,"oathbreaker":false,"pauper_commander":true,"predh":false}'),
    ['Pauper Commander']
  );
});

test('a planeswalker that only leads Oathbreaker does not claim Commander', () => {
  assert.deepEqual(commanderFormats({ commander: false, oathbreaker: true }), ['Oathbreaker']);
});

test('every true flag is listed; nothing usable lists nothing', () => {
  assert.deepEqual(commanderFormats({ brawl: true, commander: true }), ['Commander', 'Brawl']);
  for (const none of [null, '', 'not json', 'null', '{"commander":false}']) {
    assert.deepEqual(commanderFormats(none), []);
  }
});
