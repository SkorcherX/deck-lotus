/**
 * What the collection was worth on Mana Pool that day, beside TCGplayer.
 *
 * Two numbers because Mana Pool never lists everything: `manapool_value` is
 * the copies priced on both sites at Mana Pool's cheapest Near Mint, and
 * `manapool_tcg_value` is those same copies at TCGplayer market. Together with
 * `total_value` they let the chart fill the unlisted cards in at TCGplayer, so
 * a card selling out does not read as the collection losing its value.
 *
 * NULL, not 0, on days before this existed: nothing was recorded, and a line
 * drawn from zero would be a lie.
 */
export function up(db) {
  const have = new Set(db.prepare(`PRAGMA table_info(collection_value_snapshots)`).all().map((c) => c.name));
  for (const column of ['manapool_value', 'manapool_tcg_value']) {
    if (!have.has(column)) db.exec(`ALTER TABLE collection_value_snapshots ADD COLUMN ${column} REAL`);
  }
  console.log('✓ Added Mana Pool value to collection_value_snapshots');
}

export function down() {
  // ⚠ The migration runner never calls down(), so this is documentation.
}
