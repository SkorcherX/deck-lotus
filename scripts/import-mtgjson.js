import https from 'https';
import http from 'http';
import fs from 'fs';
import { createBrotliDecompress } from 'zlib';
import { pipeline } from 'stream/promises';
import Database from 'better-sqlite3';
import path from 'path';
import { fileURLToPath } from 'url';
import { normalizeSealedName } from '../src/shared/sealedMatch.js';
import { normalizeForSearch } from '../src/utils/cardNameMatch.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MTGJSON_URL = process.env.MTGJSON_URL || 'https://mtgjson.com/api/v5/AllPrintings.sqlite.bz2';
const PRICES_URL = 'https://mtgjson.com/api/v5/AllPricesToday.json';
const DATA_DIR = path.join(__dirname, '../data');
const DOWNLOAD_PATH = path.join(DATA_DIR, 'AllPrintings.sqlite.bz2');
const EXTRACTED_PATH = path.join(DATA_DIR, 'AllPrintings.sqlite');
const PRICES_PATH = path.join(DATA_DIR, 'AllPricesToday.json');
const TARGET_DB_PATH = process.env.DATABASE_PATH || path.join(DATA_DIR, 'deck-lotus.db');

/**
 * Runs a targetDb.transaction() function over `items` in chunks instead of
 * one transaction for the whole array. This app's own writes (a card added
 * to inventory, a deck saved) share this same database file and block behind
 * whichever transaction currently holds the write lock — a single
 * multi-hundred-thousand-row transaction (e.g. prices) would starve them for
 * as long as the import takes. Chunking keeps each lock hold brief so live
 * traffic can interleave between batches.
 *
 * Sums numeric returns from transactionFn across chunks, for the call sites
 * that report a count back to the caller.
 */
function runBatched(transactionFn, items, batchSize = 1000) {
  let total = 0;
  let sawNumber = false;

  for (let i = 0; i < items.length; i += batchSize) {
    const result = transactionFn(items.slice(i, i + batchSize));
    if (typeof result === 'number') {
      total += result;
      sawNumber = true;
    }
  }

  return sawNumber ? total : undefined;
}

/**
 * Download file from URL
 */
async function downloadFile(url, dest) {
  return new Promise((resolve, reject) => {
    console.log(`Downloading from ${url}...`);

    const file = fs.createWriteStream(dest);
    const client = url.startsWith('https') ? https : http;

    client.get(url, (response) => {
      if (response.statusCode === 302 || response.statusCode === 301) {
        // Follow redirect
        file.close();
        fs.unlinkSync(dest);
        return downloadFile(response.headers.location, dest).then(resolve).catch(reject);
      }

      if (response.statusCode !== 200) {
        file.close();
        fs.unlinkSync(dest);
        return reject(new Error(`Failed to download: ${response.statusCode}`));
      }

      let downloaded = 0;
      const total = parseInt(response.headers['content-length'], 10);

      response.on('data', (chunk) => {
        downloaded += chunk.length;
        const percent = ((downloaded / total) * 100).toFixed(2);
        process.stdout.write(`\rProgress: ${percent}% (${(downloaded / 1024 / 1024).toFixed(2)} MB)`);
      });

      response.pipe(file);

      file.on('finish', () => {
        file.close();
        console.log('\n✓ Download complete');
        resolve();
      });
    }).on('error', (err) => {
      file.close();
      fs.unlinkSync(dest);
      reject(err);
    });
  });
}

/**
 * Decompress bz2 file
 */
async function decompressBz2(source, dest) {
  console.log('Decompressing file...');

  const { exec } = await import('child_process');
  const util = await import('util');
  const execPromise = util.promisify(exec);

  try {
    // Try using system bzip2
    await execPromise(`bzip2 -d -k -c "${source}" > "${dest}"`);
    console.log('✓ Decompression complete');
  } catch (error) {
    throw new Error('Failed to decompress. Please install bzip2: brew install bzip2 (macOS) or apt-get install bzip2 (Linux)');
  }
}

/**
 * Import cards from MTGJSON database
 */
/**
 * MTGJSON's sealed product catalog, into `sealed_products`.
 *
 * Rebuilt from scratch every run, like printings, and safe to be: owned
 * sealed lots hold the uuid with no foreign key (migration 046). The column
 * set of MTGJSON's sealedProducts table has moved between releases, so it is
 * read by what is actually there rather than a fixed SELECT, and a source or
 * target without the table is skipped rather than failing the sync.
 */
function importSealedProducts(srcDb, targetDb) {
  const hasTable = (db, name) => !!db.prepare(
    `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`
  ).get(name);

  if (!hasTable(targetDb, 'sealed_products')) return;
  if (!hasTable(srcDb, 'sealedProducts')) {
    console.log('Source has no sealedProducts table — sealed catalog left as it was');
    return;
  }

  const cols = new Set(srcDb.prepare(`SELECT name FROM pragma_table_info('sealedProducts')`).all().map((r) => r.name));
  const col = (name, alias = name) => (cols.has(name) ? `sp."${name}"` : 'NULL') + ` AS ${alias}`;

  // tcgplayerProductId lives on the product in some releases and in a
  // separate identifiers table in others.
  const identifiers = hasTable(srcDb, 'sealedProductIdentifiers')
    && srcDb.prepare(`SELECT 1 FROM pragma_table_info('sealedProductIdentifiers') WHERE name = 'tcgplayerProductId'`).get();
  const tcgCol = cols.has('tcgplayerProductId')
    ? 'sp.tcgplayerProductId'
    : identifiers ? 'spi.tcgplayerProductId' : 'NULL';

  const rows = srcDb.prepare(`
    SELECT sp.uuid AS uuid, sp.name AS name, ${col('setCode')}, ${col('category')},
           ${col('subtype')}, ${col('releaseDate')}, ${tcgCol} AS tcgplayerProductId
      FROM sealedProducts sp
      ${identifiers && !cols.has('tcgplayerProductId') ? 'LEFT JOIN sealedProductIdentifiers spi ON spi.uuid = sp.uuid' : ''}
     WHERE sp.uuid IS NOT NULL AND sp.name IS NOT NULL
  `).all();

  const insert = targetDb.prepare(`
    INSERT OR REPLACE INTO sealed_products
      (uuid, name, name_normalized, set_code, category, subtype, release_date, tcgplayer_product_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  targetDb.transaction(() => {
    targetDb.prepare('DELETE FROM sealed_products').run();
    for (const r of rows) {
      insert.run(
        r.uuid, r.name, normalizeSealedName(r.name), r.setCode, r.category, r.subtype,
        r.releaseDate, r.tcgplayerProductId == null ? null : String(r.tcgplayerProductId)
      );
    }
  })();

  console.log(`✓ Imported ${rows.length} sealed products`);
}

async function importCards(sourceDb, targetDb) {
  console.log('Importing cards...');

  // Open source database
  const srcDb = new Database(sourceDb, { readonly: true });

  // Get all unique cards with all metadata
  console.log('Importing atomic cards...');
  const sourceCards = srcDb.prepare(`
    SELECT DISTINCT
      c.name, c.manaCost, c.manaValue, c.colors, c.colorIdentity,
      c.type, c.text, c.power, c.toughness, c.loyalty, c.keywords,
      c.isReserved, c.edhrecRank, c.edhrecSaltiness, c.originalReleaseDate,
      c.subtypes, c.supertypes, c.types, c.leadershipSkills, c.layout,
      c.isGameChanger,
      cl.alchemy, cl.brawl, cl.commander, cl.duel, cl.future,
      cl.gladiator, cl.historic, cl.legacy, cl.modern, cl.oathbreaker,
      cl.oldschool, cl.pauper, cl.paupercommander, cl.penny, cl.pioneer,
      cl.predh, cl.premodern, cl.standard, cl.standardbrawl, cl.timeless,
      cl.vintage
    FROM cards c
    LEFT JOIN cardLegalities cl ON c.uuid = cl.uuid
    WHERE c.name IS NOT NULL
  `).all();

  const insertCard = targetDb.prepare(`
    INSERT OR REPLACE INTO cards (
      name, name_normalized, mana_cost, cmc, colors, color_identity,
      type_line, oracle_text, power, toughness, loyalty,
      keywords, legalities, is_reserved, edhrec_rank,
      subtypes, supertypes, types, leadership_skills,
      edhrec_saltiness, first_printing, layout, is_game_changer
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertMany = targetDb.transaction((cards) => {
    for (const card of cards) {
      // Parse JSON fields safely
      let colors = null;
      let colorIdentity = null;
      let keywords = null;

      try {
        if (card.colors) colors = typeof card.colors === 'string' ? card.colors : JSON.parse(card.colors).join(',');
      } catch (e) { colors = card.colors; }

      try {
        if (card.colorIdentity) colorIdentity = typeof card.colorIdentity === 'string' ? card.colorIdentity : JSON.parse(card.colorIdentity).join(',');
      } catch (e) { colorIdentity = card.colorIdentity; }

      try {
        if (card.keywords) keywords = typeof card.keywords === 'string' ? card.keywords : JSON.parse(card.keywords).join(',');
      } catch (e) { keywords = card.keywords; }

      // Parse type arrays
      let subtypes = null, supertypes = null, types = null;

      try {
        if (card.subtypes) {
          const arr = typeof card.subtypes === 'string' ? JSON.parse(card.subtypes) : card.subtypes;
          subtypes = Array.isArray(arr) ? arr.join(',') : card.subtypes;
        }
      } catch (e) { subtypes = card.subtypes; }

      try {
        if (card.supertypes) {
          const arr = typeof card.supertypes === 'string' ? JSON.parse(card.supertypes) : card.supertypes;
          supertypes = Array.isArray(arr) ? arr.join(',') : card.supertypes;
        }
      } catch (e) { supertypes = card.supertypes; }

      try {
        if (card.types) {
          const arr = typeof card.types === 'string' ? JSON.parse(card.types) : card.types;
          types = Array.isArray(arr) ? arr.join(',') : card.types;
        }
      } catch (e) { types = card.types; }

      // Parse leadership skills
      let leadershipSkills = null;
      if (card.leadershipSkills) {
        try {
          const skills = typeof card.leadershipSkills === 'string'
            ? JSON.parse(card.leadershipSkills)
            : card.leadershipSkills;
          leadershipSkills = JSON.stringify(skills);
        } catch (e) {
          leadershipSkills = card.leadershipSkills;
        }
      }

      // Build legalities JSON object from individual columns
      let legalities = null;
      if (card.alchemy || card.brawl || card.commander || card.duel || card.future ||
          card.gladiator || card.historic || card.legacy || card.modern || card.oathbreaker ||
          card.oldschool || card.pauper || card.paupercommander || card.penny || card.pioneer ||
          card.predh || card.premodern || card.standard || card.standardbrawl || card.timeless ||
          card.vintage) {
        const legalitiesObj = {
          alchemy: card.alchemy,
          brawl: card.brawl,
          commander: card.commander,
          duel: card.duel,
          future: card.future,
          gladiator: card.gladiator,
          historic: card.historic,
          legacy: card.legacy,
          modern: card.modern,
          oathbreaker: card.oathbreaker,
          oldschool: card.oldschool,
          pauper: card.pauper,
          paupercommander: card.paupercommander,
          penny: card.penny,
          pioneer: card.pioneer,
          predh: card.predh,
          premodern: card.premodern,
          standard: card.standard,
          standardbrawl: card.standardbrawl,
          timeless: card.timeless,
          vintage: card.vintage
        };
        legalities = JSON.stringify(legalitiesObj);
      }

      insertCard.run(
        card.name,
        // Search matches on this; nothing else maintains it.
        normalizeForSearch(card.name),
        card.manaCost,
        card.manaValue,
        colors,
        colorIdentity,
        card.type,
        card.text,
        card.power,
        card.toughness,
        card.loyalty,
        keywords,
        legalities,
        card.isReserved ? 1 : 0,
        card.edhrecRank,
        subtypes,
        supertypes,
        types,
        leadershipSkills,
        card.edhrecSaltiness,
        card.originalReleaseDate,
        card.layout,
        card.isGameChanger ? 1 : 0
      );
    }
  });

  runBatched(insertMany, sourceCards);
  console.log(`✓ Imported ${sourceCards.length} unique cards`);

  // Import printings
  console.log('Importing card printings...');
  const sourcePrintings = srcDb.prepare(`
    SELECT c.uuid, c.name, c.setCode, c.number, c.rarity, c.artist,
           c.flavorText, c.finishes, c.isPromo, c.isFullArt,
           c.frameVersion, c.borderColor, c.watermark, c.language,
           ci.scryfallId, ci.mtgoId, ci.mtgoFoilId,
           ci.tcgplayerProductId, ci.cardKingdomId,
           ci.cardKingdomFoilId, ci.cardKingdomEtchedId,
           ci.mtgArenaId, ci.multiverseId
    FROM cards c
    LEFT JOIN cardIdentifiers ci ON c.uuid = ci.uuid
    WHERE c.uuid IS NOT NULL
  `).all();

  const insertPrinting = targetDb.prepare(`
    INSERT OR REPLACE INTO printings (
      card_id, uuid, set_code, collector_number, rarity,
      artist, flavor_text, finishes, is_promo, is_full_art,
      frame_version, border_color, watermark, language, image_url,
      scryfall_id, mtgo_id, mtgo_foil_id, tcgplayer_product_id,
      cardkingdom_id, cardkingdom_foil_id, cardkingdom_etched_id,
      mtg_arena_id, multiverse_id
    ) VALUES (
      (SELECT id FROM cards WHERE name = ? LIMIT 1),
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?, ?, ?
    )
  `);

  const insertPrintingsMany = targetDb.transaction((printings) => {
    for (const p of printings) {
      let finishes = null;

      try {
        if (p.finishes) finishes = typeof p.finishes === 'string' ? p.finishes : JSON.parse(p.finishes).join(',');
      } catch (e) { finishes = p.finishes; }

      // Generate image URL if scryfallId is available
      let imageUrl = null;
      if (p.scryfallId) {
        const dir1 = p.scryfallId.charAt(0);
        const dir2 = p.scryfallId.charAt(1);
        imageUrl = `https://cards.scryfall.io/normal/front/${dir1}/${dir2}/${p.scryfallId}.jpg`;
      }

      insertPrinting.run(
        p.name,
        p.uuid,
        p.setCode,
        p.number,
        p.rarity,
        p.artist,
        p.flavorText,
        finishes,
        p.isPromo ? 1 : 0,
        p.isFullArt ? 1 : 0,
        p.frameVersion,
        p.borderColor,
        p.watermark,
        p.language || 'en',
        imageUrl,
        p.scryfallId,
        p.mtgoId,
        p.mtgoFoilId,
        p.tcgplayerProductId,
        p.cardKingdomId,
        p.cardKingdomFoilId,
        p.cardKingdomEtchedId,
        p.mtgArenaId,
        p.multiverseId
      );
    }
  });

  runBatched(insertPrintingsMany, sourcePrintings);
  console.log(`✓ Imported ${sourcePrintings.length} card printings`);

  // Import sets
  console.log('Importing sets...');
  const sourceSets = srcDb.prepare(`
    SELECT code, name, type, releaseDate, block, baseSetSize, totalSetSize,
           keyruneCode, tcgplayerGroupId, isOnlineOnly, isFoilOnly
    FROM sets
    WHERE code IS NOT NULL
  `).all();

  const insertSet = targetDb.prepare(`
    INSERT OR REPLACE INTO sets (
      code, name, type, release_date, block, base_set_size, total_set_size,
      keyrune_code, tcgplayer_group_id, is_online_only, is_foil_only
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertSetsMany = targetDb.transaction((sets) => {
    for (const s of sets) {
      insertSet.run(
        s.code,
        s.name,
        s.type,
        s.releaseDate,
        s.block,
        s.baseSetSize,
        s.totalSetSize,
        s.keyruneCode,
        s.tcgplayerGroupId,
        s.isOnlineOnly ? 1 : 0,
        s.isFoilOnly ? 1 : 0
      );
    }
  });

  insertSetsMany(sourceSets);
  console.log(`✓ Imported ${sourceSets.length} sets`);

  importSealedProducts(srcDb, targetDb);

  // Import purchase URLs
  console.log('Importing purchase URLs...');
  const purchaseUrls = srcDb.prepare(`
    SELECT uuid, tcgplayer, cardmarket, cardKingdom
    FROM cardPurchaseUrls
    WHERE uuid IS NOT NULL
  `).all();

  const updatePrintingUrls = targetDb.prepare(`
    UPDATE printings
    SET tcgplayer_url = ?, cardmarket_url = ?, cardkingdom_url = ?
    WHERE uuid = ?
  `);

  const updateUrlsMany = targetDb.transaction((urls) => {
    for (const u of urls) {
      updatePrintingUrls.run(u.tcgplayer, u.cardmarket, u.cardKingdom, u.uuid);
    }
  });

  runBatched(updateUrlsMany, purchaseUrls);
  console.log(`✓ Updated purchase URLs for ${purchaseUrls.length} printings`);

  // Import rulings
  console.log('Importing card rulings...');
  const rulings = srcDb.prepare(`
    SELECT uuid, date, text
    FROM cardRulings
    WHERE uuid IS NOT NULL
  `).all();

  const insertRuling = targetDb.prepare(`
    INSERT OR IGNORE INTO rulings (uuid, date, text)
    VALUES (?, ?, ?)
  `);

  const insertRulingsMany = targetDb.transaction((rulingsList) => {
    for (const r of rulingsList) {
      insertRuling.run(r.uuid, r.date, r.text);
    }
  });

  runBatched(insertRulingsMany, rulings);
  console.log(`✓ Imported ${rulings.length} card rulings`);

  // Import related cards
  console.log('Importing related cards...');
  const relatedCards = srcDb.prepare(`
    SELECT name, relatedCards
    FROM cards
    WHERE relatedCards IS NOT NULL
  `).all();

  const insertRelated = targetDb.prepare(`
    INSERT OR IGNORE INTO related_cards (card_name, related_name, relation_type)
    VALUES (?, ?, ?)
  `);

  const insertRelatedMany = targetDb.transaction((relations) => {
    let count = 0;
    for (const card of relations) {
      if (!card.relatedCards) continue;

      try {
        const relatedObj = typeof card.relatedCards === 'string'
          ? JSON.parse(card.relatedCards)
          : card.relatedCards;

        // Handle all relation types in the relatedCards object
        for (const [relationType, relatedNames] of Object.entries(relatedObj)) {
          if (Array.isArray(relatedNames)) {
            for (const relatedName of relatedNames) {
              insertRelated.run(card.name, relatedName, relationType);
              count++;
            }
          }
        }
      } catch (e) {
        console.error(`Failed to parse relatedCards for ${card.name}:`, e.message);
      }
    }
    return count;
  });

  const relatedCount = runBatched(insertRelatedMany, relatedCards);
  console.log(`✓ Imported ${relatedCount} related card relationships`);

  // Import foreign data
  console.log('Importing foreign card data...');
  const foreignData = srcDb.prepare(`
    SELECT c.name as english_name, fd.language, fd.name as faceName, fd.text, fd.type, fd.flavorText
    FROM cardForeignData fd
    JOIN cards c ON fd.uuid = c.uuid
    WHERE c.name IS NOT NULL AND fd.language IS NOT NULL
  `).all();

  const insertForeign = targetDb.prepare(`
    INSERT OR IGNORE INTO card_foreign_data
    (card_name, language, foreign_name, foreign_name_normalized,
     foreign_text, foreign_type, foreign_flavor_text)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const insertForeignMany = targetDb.transaction((data) => {
    let inserted = 0;
    for (const fd of data) {
      // Only insert if the card exists in our target database
      const cardExists = targetDb.prepare('SELECT 1 FROM cards WHERE name = ? LIMIT 1').get(fd.english_name);
      if (cardExists) {
        insertForeign.run(
          fd.english_name,  // card_name: English card name
          fd.language,
          fd.faceName,      // foreign_name: translated name
          fd.faceName ? normalizeForSearch(fd.faceName) : null,
          fd.text,
          fd.type,
          fd.flavorText
        );
        inserted++;
      }
    }
    return inserted;
  });

  const insertedCount = runBatched(insertForeignMany, foreignData);
  console.log(`✓ Imported ${insertedCount} foreign card translations`);

  srcDb.close();
  console.log('✓ Import complete');
}

/**
 * Import pricing data from MTGJSON
 */
async function importPricing(targetDb, { pruneStale = false } = {}) {
  console.log('Importing pricing data...');

  // Download pricing data if not exists
  if (!fs.existsSync(PRICES_PATH)) {
    await downloadFile(PRICES_URL, PRICES_PATH);
  }

  // When the table was not cleared first - a prices-only run - this is what
  // separates the rows this feed refreshed from the ones it no longer carries.
  // Read before the inserts, so nothing written by this run can fall under it.
  const startedAt = targetDb.prepare(`SELECT datetime('now') AS t`).get().t;

  const pricesData = JSON.parse(fs.readFileSync(PRICES_PATH, 'utf8'));
  const data = pricesData.data;

  const insertPrice = targetDb.prepare(`
    INSERT OR REPLACE INTO prices (
      printing_uuid, provider, price_type, price, updated_at
    ) VALUES (?, ?, ?, ?, datetime('now'))
  `);

  // Check which UUIDs exist in our printings table
  const checkUuid = targetDb.prepare(`SELECT 1 FROM printings WHERE uuid = ? LIMIT 1`);

  // Sealed product uuids get their own table: `prices` has a foreign key to
  // printings. Where the feed carries a sealed price it becomes that
  // product's live value (see sealedService.js).
  const hasSealed = !!targetDb.prepare(
    `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sealed_prices'`
  ).get();
  const checkSealed = hasSealed
    ? targetDb.prepare(`SELECT 1 FROM sealed_products WHERE uuid = ? LIMIT 1`)
    : null;
  const insertSealedPrice = hasSealed
    ? targetDb.prepare(`
        INSERT INTO sealed_prices (sealed_uuid, price, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(sealed_uuid) DO UPDATE SET price = excluded.price, updated_at = CURRENT_TIMESTAMP`)
    : null;
  let sealedPriced = 0;

  // Which providers this feed actually carried. Not decoration: on the day this
  // was written AllPricesToday had tcgplayer and cardkingdom and no cardmarket
  // at all, and a prune that did not ask would have deleted 158,000 cardmarket
  // prices because MTGJSON's file was short one provider that morning.
  const providersSeen = new Set();

  const insertPricesMany = targetDb.transaction((entries) => {
    let count = 0;
    let skipped = 0;
    for (const [uuid, prices] of entries) {
      // Skip if UUID doesn't exist in printings table
      if (!checkUuid.get(uuid)) {
        if (checkSealed?.get(uuid)) {
          const retail = prices.paper?.tcgplayer?.retail?.normal;
          const dates = retail && typeof retail === 'object' ? Object.keys(retail).sort() : [];
          const price = typeof retail === 'number' ? retail : dates.length ? retail[dates[dates.length - 1]] : null;
          if (price) {
            insertSealedPrice.run(uuid, price);
            sealedPriced++;
          }
          continue;
        }
        skipped++;
        continue;
      }

      // Helper function to extract price from date-based object
      const extractPrice = (priceObj) => {
        if (!priceObj) return null;
        // If it's already a number, return it (backward compatibility)
        if (typeof priceObj === 'number') return priceObj;
        // If it's an object with date keys, get the first/latest price
        if (typeof priceObj === 'object') {
          const dates = Object.keys(priceObj);
          if (dates.length > 0) {
            // Get the most recent date's price
            const latestDate = dates.sort().reverse()[0];
            return priceObj[latestDate];
          }
        }
        return null;
      };

      // TCGPlayer prices
      if (prices.paper?.tcgplayer) {
        const tcp = prices.paper.tcgplayer;
        if (tcp.retail) {
          const normalPrice = extractPrice(tcp.retail.normal);
          const foilPrice = extractPrice(tcp.retail.foil);
          if (normalPrice || foilPrice) providersSeen.add('tcgplayer');
          if (normalPrice) insertPrice.run(uuid, 'tcgplayer', 'normal', normalPrice);
          if (foilPrice) insertPrice.run(uuid, 'tcgplayer', 'foil', foilPrice);
        }
      }

      // Cardmarket prices
      if (prices.paper?.cardmarket) {
        const cm = prices.paper.cardmarket;
        if (cm.retail) {
          const normalPrice = extractPrice(cm.retail.normal);
          const foilPrice = extractPrice(cm.retail.foil);
          if (normalPrice || foilPrice) providersSeen.add('cardmarket');
          if (normalPrice) insertPrice.run(uuid, 'cardmarket', 'normal', normalPrice);
          if (foilPrice) insertPrice.run(uuid, 'cardmarket', 'foil', foilPrice);
        }
      }

      // Card Kingdom prices
      if (prices.paper?.cardkingdom) {
        const ck = prices.paper.cardkingdom;
        if (ck.retail) {
          const normalPrice = extractPrice(ck.retail.normal);
          const foilPrice = extractPrice(ck.retail.foil);
          if (normalPrice || foilPrice) providersSeen.add('cardkingdom');
          if (normalPrice) insertPrice.run(uuid, 'cardkingdom', 'normal', normalPrice);
          if (foilPrice) insertPrice.run(uuid, 'cardkingdom', 'foil', foilPrice);
        }
      }

      count++;
      if (count % 5000 === 0) {
        process.stdout.write(`\rProcessed ${count} cards...`);
      }
    }
    if (skipped > 0) {
      console.log(`\nSkipped ${skipped} prices for UUIDs not in printings table`);
    }
    if (sealedPriced > 0) {
      console.log(`Priced ${sealedPriced} sealed products`);
    }
  });

  runBatched(insertPricesMany, Object.entries(data));
  console.log(`\n✓ Imported pricing for ${Object.keys(data).length} printings`);

  // A card that has sold out everywhere drops out of the feed, and its last
  // known price would otherwise sit in the table indefinitely, quoted as
  // current. Dropped after the new rows are in rather than before, so a failed
  // download leaves the old prices standing instead of leaving none at all.
  if (pruneStale && providersSeen.size) {
    const providers = [...providersSeen];
    const dropped = targetDb
      .prepare(
        `DELETE FROM prices
          WHERE updated_at < ?
            AND provider IN (${providers.map(() => '?').join(', ')})`
      )
      .run(startedAt, ...providers).changes;
    if (dropped > 0) {
      console.log(`  Dropped ${dropped} prices ${providers.join(', ')} no longer carry`);
    }
  }
}

/**
 * Refresh prices and nothing else.
 *
 * The weekly sync rebuilds `printings` and everything hanging off it, which is
 * why it needs a maintenance notice, a safety backup and several minutes.
 * Prices need none of that: they key on `printing_uuid`, which the rebuild is
 * the only thing that changes, the feed is one JSON file, and MTGJSON
 * publishes a new one every day. Quoting a week-old price when a day-old one
 * is free is just a stale number.
 *
 * Deliberately refuses to run against an empty database. A prices-only pass on
 * an instance that has never imported would insert nothing, report success and
 * leave someone wondering why nothing has a price.
 */
async function refreshPrices() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

  const targetDb = new Database(TARGET_DB_PATH);
  targetDb.pragma('journal_mode = WAL');

  try {
    const printingCount = targetDb.prepare('SELECT COUNT(*) AS count FROM printings').get();
    if (!printingCount.count) {
      throw new Error('No printings imported yet - run the full import before refreshing prices');
    }

    // Yesterday's file is not today's prices, and this is the one path that
    // would otherwise happily reuse it.
    if (fs.existsSync(PRICES_PATH)) fs.unlinkSync(PRICES_PATH);

    await importPricing(targetDb, { pruneStale: true });
  } finally {
    targetDb.close();
    if (fs.existsSync(PRICES_PATH)) fs.unlinkSync(PRICES_PATH);
  }

  console.log('\nPrices refreshed.');
}

/**
 * Main import process
 */
async function main() {
  try {
    // Prices only: no rebuild, no backup, no maintenance window, no cleared
    // tables. See refreshPrices.
    if (process.env.PRICES_ONLY === 'true') {
      await refreshPrices();
      return;
    }

    // Ensure data directory exists
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }

    // Open target database to check if we need force reimport
    console.log('Opening target database...');
    const targetDb = new Database(TARGET_DB_PATH);
    targetDb.pragma('journal_mode = WAL');

    // Check if cards table exists, if not run migrations
    const tableCheck = targetDb.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='cards'`).get();

    if (!tableCheck) {
      console.log('Running migrations...');
      // Import and run migrations
      const { runMigrations } = await import('../src/db/index.js');
      await runMigrations();
    }

    // Check if cards already imported
    const cardCount = targetDb.prepare('SELECT COUNT(*) as count FROM cards').get();
    const forceReimport = process.env.FORCE_REIMPORT === 'true';

    if (cardCount.count > 0 && !forceReimport) {
      console.log(`✓ Database already contains ${cardCount.count} cards`);
      console.log('Skipping import. Delete the database to re-import.');
      console.log('Or set FORCE_REIMPORT=true to force a fresh import.');
      targetDb.close();
      return;
    }

    if (cardCount.count > 0 && forceReimport) {
      console.log(`\n⚠️  FORCE_REIMPORT=true detected`);
      console.log(`Clearing existing MTGJSON data (preserving user data)...`);

      // STEP 1: CRITICAL - Save user data to disk BEFORE deleting anything
      console.log('  📦 Creating safety backup before sync...');

      const deckCardsBackup = targetDb.prepare(`
        SELECT dc.deck_id, dc.quantity, dc.is_sideboard, dc.is_commander, dc.board_type,
               dc.is_foil, p.uuid
        FROM deck_cards dc
        JOIN printings p ON dc.printing_id = p.id
      `).all();

      const ownedCardsBackup = targetDb.prepare(`
        SELECT oc.user_id, oc.quantity, c.name as card_name
        FROM owned_cards oc
        JOIN cards c ON oc.card_id = c.id
      `).all();

      // is_foil is part of an owned row's identity — owned_printings is keyed
      // UNIQUE(user_id, printing_id, is_foil). Dropping it here would collapse
      // a user's foil and non-foil copies onto the same key on restore, and the
      // INSERT OR IGNORE would discard the second one.
      // Condition is part of the key too (migration 045), for the same reason.
      // Older databases have no column; they read as unrecorded.
      const hasCondition = targetDb.prepare(
        `SELECT 1 FROM pragma_table_info('owned_printings') WHERE name = 'condition'`
      ).get();
      const ownedPrintingsBackup = targetDb.prepare(`
        SELECT op.user_id, op.quantity, op.is_foil,
               ${hasCondition ? 'op.condition' : "'' AS condition"},
               op.created_at, op.updated_at,
               p.uuid as printing_uuid
        FROM owned_printings op
        JOIN printings p ON op.printing_id = p.id
      `).all();

      // Trade rows reference printings, so clearing printings cascades them
      // away. The trades themselves survive (they key on users), which would
      // leave a pending trade with no cards in it — and an unacknowledged
      // "you traded this away" notice would vanish before its owner ever saw
      // it, which is the one thing that feature exists to prevent. Both carry
      // is_foil for the same reason owned_printings does.
      // This script can be run directly against a database that predates the
      // trade tables, so ask before reading them rather than failing a sync
      // over a feature that instance has not migrated to yet.
      const hasTable = (name) => !!targetDb.prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`
      ).get(name);

      // `declined` is part of what a trade item is, not decoration: restoring
      // it as 0 would silently put every card someone refused back into the
      // trade. The column check keeps this working on a database that has
      // trade_items but has not migrated that far.
      const hasColumn = (table, column) => targetDb.prepare(
        `SELECT COUNT(*) as count FROM pragma_table_info(?) WHERE name = ?`
      ).get(table, column).count > 0;

      const tradeItemsDeclined = hasTable('trade_items') && hasColumn('trade_items', 'declined');

      const tradeItemsBackup = hasTable('trade_items')
        ? targetDb.prepare(`
            SELECT ti.trade_id, ti.quantity, ti.is_foil, ti.direction,
                   ${tradeItemsDeclined ? 'ti.declined' : '0 as declined'},
                   p.uuid as printing_uuid
            FROM trade_items ti
            JOIN printings p ON ti.printing_id = p.id
          `).all()
        : [];

      const disruptionsBackup = hasTable('deck_card_disruptions')
        ? targetDb.prepare(`
            SELECT dcd.deck_id, dcd.trade_id, dcd.is_foil, dcd.board_type, dcd.quantity,
                   dcd.card_name, dcd.created_at, dcd.acknowledged_at, dcd.resolution,
                   p.uuid as printing_uuid
            FROM deck_card_disruptions dcd
            JOIN printings p ON dcd.printing_id = p.id
          `).all()
        : [];

      // The shopping list points at printings too, and its rows are the only
      // record that somebody wanted a card — nothing else in the database
      // implies them the way a deck implies its cards. Losing them every
      // Sunday would be losing user data outright.
      const shoppingListBackup = hasTable('shopping_list_items')
        ? targetDb.prepare(`
            SELECT sli.user_id, sli.quantity, sli.is_foil, sli.note,
                   sli.created_at, sli.updated_at,
                   p.uuid as printing_uuid
            FROM shopping_list_items sli
            JOIN printings p ON sli.printing_id = p.id
          `).all()
        : [];

      // Wishlist cards (migration 055) cascade away with printings the same
      // way. The lists themselves hang off users and survive; only the items
      // need carrying across, by uuid, back onto the same wishlist_id.
      const wishlistItemsBackup = hasTable('wishlist_items')
        ? targetDb.prepare(`
            SELECT wi.wishlist_id, wi.quantity, wi.is_foil, wi.note,
                   wi.created_at, wi.updated_at,
                   p.uuid as printing_uuid
            FROM wishlist_items wi
            JOIN printings p ON wi.printing_id = p.id
          `).all()
        : [];

      // Create backup directory if it doesn't exist
      const BACKUP_DIR = path.join(DATA_DIR, 'backups');
      if (!fs.existsSync(BACKUP_DIR)) {
        fs.mkdirSync(BACKUP_DIR, { recursive: true });
      }

      // Save to disk with timestamp
      const timestamp = new Date().toISOString().replace(/:/g, '-').split('.')[0];
      const safetyBackupPath = path.join(BACKUP_DIR, `pre-sync-safety-backup-${timestamp}.json`);

      const safetyBackup = {
        version: '1.0',
        timestamp: new Date().toISOString(),
        type: 'pre-sync-safety',
        data: {
          deck_cards: deckCardsBackup,
          owned_cards: ownedCardsBackup,
          owned_printings: ownedPrintingsBackup,
          trade_items: tradeItemsBackup,
          deck_card_disruptions: disruptionsBackup,
          shopping_list_items: shoppingListBackup,
          wishlist_items: wishlistItemsBackup
        }
      };

      fs.writeFileSync(safetyBackupPath, JSON.stringify(safetyBackup, null, 2), 'utf8');
      console.log(`  ✓ Safety backup saved to: ${path.basename(safetyBackupPath)}`);
      console.log(`  ✓ Backed up ${deckCardsBackup.length} deck card entries`);
      console.log(`  ✓ Backed up ${ownedCardsBackup.length} owned card entries`);
      console.log(`  ✓ Backed up ${ownedPrintingsBackup.length} owned printing entries`);

      // Delete stale MTGJSON source files to force fresh download
      if (fs.existsSync(EXTRACTED_PATH)) {
        console.log('  🗑️  Deleting stale AllPrintings.sqlite...');
        fs.unlinkSync(EXTRACTED_PATH);
      }
      if (fs.existsSync(DOWNLOAD_PATH)) {
        console.log('  🗑️  Deleting stale AllPrintings.sqlite.bz2...');
        fs.unlinkSync(DOWNLOAD_PATH);
      }
      if (fs.existsSync(PRICES_PATH)) {
        console.log('  🗑️  Deleting stale AllPricesToday.json...');
        fs.unlinkSync(PRICES_PATH);
      }

      // STEP 2: Delete MTGJSON-sourced data in correct order (preserve user data)
      targetDb.prepare('DELETE FROM prices').run();
      console.log('  ✓ Cleared prices');

      targetDb.prepare('DELETE FROM rulings').run();
      console.log('  ✓ Cleared rulings');

      targetDb.prepare('DELETE FROM related_cards').run();
      console.log('  ✓ Cleared related cards');

      targetDb.prepare('DELETE FROM card_foreign_data').run();
      console.log('  ✓ Cleared foreign data');

      // This will cascade delete deck_cards due to foreign key constraint
      targetDb.prepare('DELETE FROM printings').run();
      console.log('  ✓ Cleared printings');

      targetDb.prepare('DELETE FROM sets').run();
      console.log('  ✓ Cleared sets');

      targetDb.prepare('DELETE FROM cards').run();
      console.log('  ✓ Cleared cards');

      console.log(`\n✓ Database cleared. Starting fresh import...\n`);

      // STEP 3: Store backup data for restoration after import
      // Keep in memory for immediate use AND save path for recovery
      targetDb._deckCardsBackup = deckCardsBackup;
      targetDb._ownedCardsBackup = ownedCardsBackup;
      targetDb._ownedPrintingsBackup = ownedPrintingsBackup;
      targetDb._tradeItemsBackup = tradeItemsBackup;
      targetDb._disruptionsBackup = disruptionsBackup;
      targetDb._shoppingListBackup = shoppingListBackup;
      targetDb._wishlistItemsBackup = wishlistItemsBackup;
      targetDb._safetyBackupPath = safetyBackupPath;
    }

    // Download MTGJSON database if not exists
    if (!fs.existsSync(EXTRACTED_PATH)) {
      if (!fs.existsSync(DOWNLOAD_PATH)) {
        await downloadFile(MTGJSON_URL, DOWNLOAD_PATH);
      }

      await decompressBz2(DOWNLOAD_PATH, EXTRACTED_PATH);

      // Clean up compressed file
      fs.unlinkSync(DOWNLOAD_PATH);
    } else {
      console.log('✓ MTGJSON database already exists, skipping download');
    }

    // Import cards and sets
    await importCards(EXTRACTED_PATH, targetDb);

    // Import pricing data
    await importPricing(targetDb);

    // STEP 4: Restore user deck data if we backed it up
    if (targetDb._deckCardsBackup && targetDb._deckCardsBackup.length > 0) {
      console.log('\n🔄 Restoring user deck data...');
      const backup = targetDb._deckCardsBackup;

      const insertDeckCard = targetDb.prepare(`
        INSERT INTO deck_cards (deck_id, printing_id, quantity, is_sideboard, is_commander, board_type, is_foil)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      const getPrintingId = targetDb.prepare(`
        SELECT id FROM printings WHERE uuid = ? LIMIT 1
      `);

      const restoreMany = targetDb.transaction((entries) => {
        let restored = 0;
        let notFound = 0;

        for (const entry of entries) {
          const printing = getPrintingId.get(entry.uuid);
          if (printing) {
            try {
              insertDeckCard.run(
                entry.deck_id,
                printing.id,
                entry.quantity,
                entry.is_sideboard,
                entry.is_commander,
                entry.board_type || 'mainboard',
                entry.is_foil ?? 0
              );
              restored++;
            } catch (e) {
              // Might fail if deck was deleted, that's ok
              notFound++;
            }
          } else {
            // Printing doesn't exist in new import (rare but possible)
            notFound++;
          }
        }

        return { restored, notFound };
      });

      const result = restoreMany(backup);
      console.log(`✓ Restored ${result.restored} deck card entries`);
      if (result.notFound > 0) {
        console.log(`  ⚠️  ${result.notFound} cards not found in new import (may have been removed from MTGJSON)`);
      }
    }

    // STEP 5: Restore owned cards data if we backed it up
    if (targetDb._ownedCardsBackup && targetDb._ownedCardsBackup.length > 0) {
      console.log('\n🔄 Restoring owned cards data...');
      const backup = targetDb._ownedCardsBackup;

      const insertOwnedCard = targetDb.prepare(`
        INSERT OR IGNORE INTO owned_cards (user_id, card_id, quantity)
        VALUES (?, ?, ?)
      `);

      const getCardId = targetDb.prepare(`
        SELECT id FROM cards WHERE name = ? LIMIT 1
      `);

      const restoreOwnedMany = targetDb.transaction((entries) => {
        let restored = 0;
        let notFound = 0;

        for (const entry of entries) {
          const card = getCardId.get(entry.card_name);
          if (card) {
            try {
              insertOwnedCard.run(
                entry.user_id,
                card.id,
                entry.quantity
              );
              restored++;
            } catch (e) {
              // Might fail if user was deleted, that's ok
              notFound++;
            }
          } else {
            // Card doesn't exist in new import (rare but possible)
            notFound++;
          }
        }

        return { restored, notFound };
      });

      const ownedResult = restoreOwnedMany(backup);
      console.log(`✓ Restored ${ownedResult.restored} owned card entries`);
      if (ownedResult.notFound > 0) {
        console.log(`  ⚠️  ${ownedResult.notFound} cards not found in new import (may have been removed from MTGJSON)`);
      }
    }

    // STEP 6: Restore owned printings data if we backed it up
    if (targetDb._ownedPrintingsBackup && targetDb._ownedPrintingsBackup.length > 0) {
      console.log('\n🔄 Restoring owned printings data...');
      const backup = targetDb._ownedPrintingsBackup;

      const restoreCondition = !!targetDb.prepare(
        `SELECT 1 FROM pragma_table_info('owned_printings') WHERE name = 'condition'`
      ).get();
      const insertOwnedPrinting = targetDb.prepare(`
        INSERT OR IGNORE INTO owned_printings
          (user_id, printing_id, quantity, is_foil, ${restoreCondition ? 'condition, ' : ''}created_at, updated_at)
        VALUES (?, ?, ?, ?, ${restoreCondition ? '?, ' : ''}COALESCE(?, CURRENT_TIMESTAMP), COALESCE(?, CURRENT_TIMESTAMP))
      `);

      const getPrintingIdByUuid = targetDb.prepare(`
        SELECT id FROM printings WHERE uuid = ? LIMIT 1
      `);

      const restoreOwnedPrintingsMany = targetDb.transaction((entries) => {
        let restored = 0;
        let notFound = 0;

        for (const entry of entries) {
          const printing = getPrintingIdByUuid.get(entry.printing_uuid);
          if (printing) {
            try {
              insertOwnedPrinting.run(
                entry.user_id,
                printing.id,
                entry.quantity,
                entry.is_foil ?? 0,
                ...(restoreCondition ? [entry.condition ?? ''] : []),
                // Carried through so "when did this enter the collection"
                // survives the weekly rebuild instead of resetting to sync day.
                entry.created_at ?? null,
                entry.updated_at ?? null
              );
              restored++;
            } catch (e) {
              // Might fail if user was deleted, that's ok
              notFound++;
            }
          } else {
            // Printing doesn't exist in new import (rare but possible)
            notFound++;
          }
        }

        return { restored, notFound };
      });

      const ownedPrintingsResult = restoreOwnedPrintingsMany(backup);
      console.log(`✓ Restored ${ownedPrintingsResult.restored} owned printing entries`);
      if (ownedPrintingsResult.notFound > 0) {
        console.log(`  ⚠️  ${ownedPrintingsResult.notFound} printings not found in new import (may have been removed from MTGJSON)`);
      }
    }

    // STEP 7: Restore trade data if we backed it up
    if (targetDb._tradeItemsBackup && targetDb._tradeItemsBackup.length > 0) {
      console.log('\n🔄 Restoring trade data...');

      const insertTradeItem = targetDb.prepare(`
        INSERT INTO trade_items (trade_id, printing_id, is_foil, quantity, direction, declined)
        VALUES (?, ?, ?, ?, ?, ?)
      `);

      const getTradePrintingId = targetDb.prepare(`
        SELECT id FROM printings WHERE uuid = ? LIMIT 1
      `);

      const restoreTradeItems = targetDb.transaction((entries) => {
        let restored = 0;
        let notFound = 0;

        for (const entry of entries) {
          const printing = getTradePrintingId.get(entry.printing_uuid);
          if (printing) {
            try {
              insertTradeItem.run(
                entry.trade_id,
                printing.id,
                entry.is_foil ?? 0,
                entry.quantity,
                entry.direction,
                entry.declined ?? 0
              );
              restored++;
            } catch (e) {
              // The trade itself may have gone with a deleted user
              notFound++;
            }
          } else {
            notFound++;
          }
        }

        return { restored, notFound };
      });

      const tradeResult = restoreTradeItems(targetDb._tradeItemsBackup);
      console.log(`✓ Restored ${tradeResult.restored} trade card entries`);

      if (tradeResult.notFound > 0) {
        console.log(`  ⚠️  ${tradeResult.notFound} traded cards not found in new import`);

        // A pending trade that lost cards would ask someone to accept a
        // different trade than the one they were offered, so cancel it rather
        // than let it stand in a shape nobody agreed to.
        const orphaned = targetDb.prepare(`
          UPDATE trades SET status = 'cancelled', resolved_at = CURRENT_TIMESTAMP
           WHERE status IN ('pending', 'awaiting_counter')
             AND (SELECT COUNT(*) FROM trade_items WHERE trade_id = trades.id) = 0
        `).run();

        if (orphaned.changes > 0) {
          console.log(`  ⚠️  Cancelled ${orphaned.changes} pending trade(s) left with no cards`);
        }
      }
    }

    // STEP 8: Restore the "traded away, still in your deck" notices
    if (targetDb._disruptionsBackup && targetDb._disruptionsBackup.length > 0) {
      console.log('\n🔄 Restoring traded-away deck notices...');

      const insertDisruption = targetDb.prepare(`
        INSERT INTO deck_card_disruptions
          (deck_id, trade_id, printing_id, is_foil, board_type, quantity, card_name,
           created_at, acknowledged_at, resolution)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const getDisruptionPrintingId = targetDb.prepare(`
        SELECT id FROM printings WHERE uuid = ? LIMIT 1
      `);

      const restoreDisruptions = targetDb.transaction((entries) => {
        let restored = 0;
        let notFound = 0;

        for (const entry of entries) {
          const printing = getDisruptionPrintingId.get(entry.printing_uuid);
          if (printing) {
            try {
              insertDisruption.run(
                entry.deck_id,
                entry.trade_id,
                printing.id,
                entry.is_foil ?? 0,
                entry.board_type || 'mainboard',
                entry.quantity,
                entry.card_name,
                entry.created_at,
                entry.acknowledged_at,
                entry.resolution
              );
              restored++;
            } catch (e) {
              // Deck may have been deleted since the trade
              notFound++;
            }
          } else {
            notFound++;
          }
        }

        return { restored, notFound };
      });

      const disruptionResult = restoreDisruptions(targetDb._disruptionsBackup);
      console.log(`✓ Restored ${disruptionResult.restored} traded-away notices`);
      if (disruptionResult.notFound > 0) {
        console.log(`  ⚠️  ${disruptionResult.notFound} notices could not be restored`);
      }
    }

    // STEP 9: Restore the wanted-cards shopping list
    if (targetDb._shoppingListBackup && targetDb._shoppingListBackup.length > 0) {
      console.log('\n🔄 Restoring shopping lists...');

      const insertShoppingItem = targetDb.prepare(`
        INSERT INTO shopping_list_items
          (user_id, printing_id, quantity, is_foil, note, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      const getShoppingPrintingId = targetDb.prepare(`
        SELECT id FROM printings WHERE uuid = ? LIMIT 1
      `);

      const restoreShoppingList = targetDb.transaction((entries) => {
        let restored = 0;
        let notFound = 0;

        for (const entry of entries) {
          const printing = getShoppingPrintingId.get(entry.printing_uuid);
          if (printing) {
            try {
              // is_foil is carried through rather than defaulted: it is part
              // of the unique key, and dropping it would collapse a user's
              // foil and non-foil rows for one printing onto the same key,
              // where the second insert is discarded.
              insertShoppingItem.run(
                entry.user_id,
                printing.id,
                entry.quantity,
                entry.is_foil ?? 0,
                entry.note ?? null,
                entry.created_at,
                entry.updated_at
              );
              restored++;
            } catch (e) {
              // The user may have been deleted since the list was made
              notFound++;
            }
          } else {
            notFound++;
          }
        }

        return { restored, notFound };
      });

      const shoppingResult = restoreShoppingList(targetDb._shoppingListBackup);
      console.log(`✓ Restored ${shoppingResult.restored} shopping list entries`);

      if (shoppingResult.notFound > 0) {
        // Unlike a trade, a list that lost a row is still a coherent list —
        // it just has fewer cards on it. Nothing is cancelled here.
        console.log(`  ⚠️  ${shoppingResult.notFound} wanted cards not found in new import`);
      }
    }

    // STEP 9b: Restore wishlist cards. is_foil travels for the same reason
    // as above — it is half the unique key.
    if (targetDb._wishlistItemsBackup && targetDb._wishlistItemsBackup.length > 0) {
      console.log('\n🔄 Restoring wishlists...');
      const insertWishlistItem = targetDb.prepare(`
        INSERT OR IGNORE INTO wishlist_items
          (wishlist_id, printing_id, quantity, is_foil, note, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const getWishlistPrintingId = targetDb.prepare('SELECT id FROM printings WHERE uuid = ? LIMIT 1');
      const wishlistResult = targetDb.transaction((entries) => {
        let restored = 0;
        let notFound = 0;
        for (const entry of entries) {
          const printing = getWishlistPrintingId.get(entry.printing_uuid);
          if (!printing) { notFound++; continue; }
          try {
            insertWishlistItem.run(entry.wishlist_id, printing.id, entry.quantity, entry.is_foil ?? 0,
              entry.note ?? null, entry.created_at, entry.updated_at);
            restored++;
          } catch (e) {
            notFound++;
          }
        }
        return { restored, notFound };
      })(targetDb._wishlistItemsBackup);
      console.log(`✓ Restored ${wishlistResult.restored} wishlist entries`);
      if (wishlistResult.notFound > 0) {
        console.log(`  ⚠️  ${wishlistResult.notFound} wishlist cards not found in new import`);
      }
    }

    // Statistics last, once the tables are in their final shape.
    //
    // This import clears and rebuilds `printings` and `cards` wholesale, which
    // leaves whatever `sqlite_stat1` held describing a database that no longer
    // exists. Stale statistics are how the two-minute deck list (S7-1) comes
    // back: without a plausible row count for `owned_printings` the planner
    // drives the readiness query's correlated subquery from the collection and
    // scans all of it per deck-card row. Migration 037 fixes that once; this
    // is what stops the weekly sync silently undoing it.
    //
    // Around half a second, against the many minutes the import already took.
    console.log('\n📊 Updating query planner statistics...');
    targetDb.exec('ANALYZE;');
    console.log('  ✓ ANALYZE complete');

    targetDb.close();

    // Clean up temporary MTGJSON files to save disk space
    console.log('\n🧹 Cleaning up temporary files...');
    if (fs.existsSync(EXTRACTED_PATH)) {
      fs.unlinkSync(EXTRACTED_PATH);
      console.log('  ✓ Deleted AllPrintings.sqlite (~485MB saved)');
    }
    if (fs.existsSync(PRICES_PATH)) {
      fs.unlinkSync(PRICES_PATH);
      console.log('  ✓ Deleted AllPricesToday.json');
    }

    console.log('\n✓ All done! Card data imported successfully.');
  } catch (error) {
    console.error('Error:', error.message);
    process.exit(1);
  }
}

main();
