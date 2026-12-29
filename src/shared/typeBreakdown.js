/**
 * The deck stats' "Card Types" section: how many of each type, what they cost
 * and one extra fact worth knowing per type.
 *
 * Import-free, so the deck page, the shared deck page and the tests read one
 * copy of the rules.
 */

/** Same order and same first-match rule as the deck list's own type groups. */
export const TYPE_ORDER = ['Creature', 'Planeswalker', 'Instant', 'Sorcery', 'Enchantment', 'Artifact', 'Land', 'Other'];

export function cardTypeOf(card) {
  const typeLine = card.type_line || '';
  return TYPE_ORDER.find((type) => typeLine.includes(type)) || 'Other';
}

export function pluralType(type, count = 2) {
  if (count === 1 || type === 'Other') return type;
  return type === 'Sorcery' ? 'Sorceries' : `${type}s`;
}

/**
 * Mana value as cast. A card with two faces can be stored with a combined
 * value, so those are counted from the printed cost instead.
 */
export function actualManaValue(card) {
  if (card.name && card.name.includes(' // ') && card.mana_cost) {
    const symbols = card.mana_cost.match(/\{[^}]+\}/g) || [];
    return symbols.reduce((sum, symbol) => {
      const inner = symbol.slice(1, -1);
      if (/^\d+$/.test(inner)) return sum + parseInt(inner, 10);
      return inner === 'X' ? sum : sum + 1;
    }, 0);
  }
  return card.cmc || 0;
}

/** Average of `value(card)` per copy, over cards where it is a number. */
function averagePerCopy(cards, value) {
  let total = 0;
  let copies = 0;
  for (const card of cards) {
    const n = value(card);
    if (n == null || !Number.isFinite(n)) continue;
    total += n * card.quantity;
    copies += card.quantity;
  }
  return copies ? total / copies : null;
}

/** "3" is a size; "*" and "1+*" depend on the game, and null is no size. */
const fixedSize = (value) => (/^-?\d+(\.\d+)?$/.test(String(value ?? '')) ? Number(value) : null);

/**
 * One entry per type the cards contain, in TYPE_ORDER. `costs` holds only
 * mana values that occur. Lands have no cost worth averaging, so they report
 * basics instead.
 */
export function typeBreakdown(cards) {
  const groups = new Map();
  for (const card of cards) {
    const type = cardTypeOf(card);
    if (!groups.has(type)) groups.set(type, []);
    groups.get(type).push(card);
  }

  const copies = (list) => list.reduce((sum, card) => sum + card.quantity, 0);
  const total = copies(cards);

  return TYPE_ORDER.filter((type) => groups.has(type)).map((type) => {
    const list = groups.get(type);
    const count = copies(list);
    const entry = { type, count, percent: total ? (count / total) * 100 : 0 };

    if (type === 'Land') {
      const basics = copies(list.filter((card) => /\bBasic\b/.test(card.type_line)));
      return { ...entry, basics, nonbasics: count - basics };
    }

    const costs = new Map();
    for (const card of list) {
      const value = actualManaValue(card);
      costs.set(value, (costs.get(value) || 0) + card.quantity);
    }
    entry.average = averagePerCopy(list, actualManaValue);
    entry.costs = [...costs].map(([cmc, n]) => ({ cmc, count: n })).sort((a, b) => a.cmc - b.cmc);

    if (type === 'Creature') {
      const sized = list.filter((card) => fixedSize(card.power) != null && fixedSize(card.toughness) != null);
      entry.averagePower = averagePerCopy(sized, (card) => fixedSize(card.power));
      entry.averageToughness = averagePerCopy(sized, (card) => fixedSize(card.toughness));
    }
    return entry;
  });
}
