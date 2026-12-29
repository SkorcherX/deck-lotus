import test from 'node:test';
import assert from 'node:assert/strict';
import { typeBreakdown, cardTypeOf, actualManaValue, pluralType } from '../src/shared/typeBreakdown.js';

const card = (type_line, cmc, quantity = 1, extra = {}) => ({ name: 'X', type_line, cmc, quantity, ...extra });

test('averages and cost rows count copies, not rows', () => {
  const [creature] = typeBreakdown([
    card('Creature — Elf', 1, 1, { power: '1', toughness: '1' }),
    card('Creature — Bear', 2, 3, { power: '2', toughness: '2' }),
    card('Artifact Creature — Golem', 5, 1, { power: '*', toughness: '4' }),
  ]);
  assert.equal(creature.count, 5);
  assert.equal(creature.average, 12 / 5);
  assert.deepEqual(creature.costs, [{ cmc: 1, count: 1 }, { cmc: 2, count: 3 }, { cmc: 5, count: 1 }]);
  // The * creature is left out of both halves of the size.
  assert.equal(creature.averagePower, 7 / 4);
  assert.equal(creature.averageToughness, 7 / 4);
});

test('lands report basics, not a mana cost', () => {
  const [land] = typeBreakdown([card('Basic Land — Island', 0, 10), card('Land', 0, 4)]);
  assert.deepEqual([land.basics, land.nonbasics, land.average, land.costs], [10, 4, undefined, undefined]);
});

test('types follow the deck list order and an empty deck has none', () => {
  assert.deepEqual(typeBreakdown([card('Land', 0), card('Battle — Siege', 3), card('Instant', 1)]).map((t) => t.type), ['Instant', 'Land', 'Other']);
  assert.deepEqual(typeBreakdown([]), []);
  assert.equal(cardTypeOf({}), 'Other');
});

test('two-faced cards cost their printed mana, with X as nothing', () => {
  assert.equal(actualManaValue({ name: 'A // B', mana_cost: '{X}{2}{U/B}', cmc: 9 }), 3);
  assert.equal(actualManaValue({ name: 'A', mana_cost: '{2}', cmc: 2 }), 2);
  assert.equal(actualManaValue({ name: 'A' }), 0);
});

test('plurals', () => {
  assert.deepEqual([pluralType('Sorcery'), pluralType('Creature', 1), pluralType('Other')], ['Sorceries', 'Creature', 'Other']);
});
