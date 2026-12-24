import { getDb } from '../db/index.js';
import fs from 'fs';
import path from 'path';
import cron from 'node-cron';
import { getSettings, updateSettings } from './settingsService.js';
import { fileURLToPath } from 'url';
import { normalizeCondition } from '../shared/conditions.js';
import { dirname } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Backup configuration
const DATA_DIR = process.env.DATA_PATH || path.join(__dirname, '../../data');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');

// node-cron reads a bare cron expression in the *process's* timezone, which in
// a container with no TZ set is UTC. "Daily at 2 AM" therefore fired at 2 AM
// UTC — 6 or 7 PM the previous day on the US west coast — so the schedule did
// not mean what the settings page said it meant.
//
// Same fix and same env vars as the weekly MTGJSON sync (syncService.js), so
// one setting governs both and they cannot drift into different days.
// BACKUP_TIMEZONE overrides, SYNC_TIMEZONE and TZ are the fallbacks.
const BACKUP_TIMEZONE =
  process.env.BACKUP_TIMEZONE || process.env.SYNC_TIMEZONE || process.env.TZ || 'UTC';

/**
 * Today's date in the backup schedule's own timezone, as YYYY-MM-DD.
 *
 * The filename used `toISOString().split('T')[0]`, which is UTC. A backup
 * taken at 9:43 PM Pacific was therefore stamped with tomorrow's date, while
 * the page beside it rendered the same moment in local time — so "Last backup:
 * 8/24" sat directly above a file called `...-2026-08-25-...`. Both were
 * right; they were just answering in different timezones, which reads as the
 * app having lost track of a day.
 *
 * en-CA because its short date format is already YYYY-MM-DD, which sorts.
 */
export function backupDateStamp(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: BACKUP_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

// Ensure backup directory exists
if (!fs.existsSync(BACKUP_DIR)) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
}

// Scheduled backup state. The config itself is persisted in app-settings.json —
// holding it only in memory meant every container rebuild silently turned the
// schedule off — and is loaded back here at startup by initScheduledBackups().
let scheduledBackupJob = null;
let backupConfig = { ...getSettings().scheduledBackups };

function persistBackupConfig() {
  try {
    updateSettings({ scheduledBackups: backupConfig });
  } catch (err) {
    // A schedule that is running but unsaved beats refusing to schedule at all.
    console.error('Failed to persist backup config:', err.message);
  }
}

/**
 * A backup of everything a user would lose.
 *
 * Two rules govern what is in here, and both come from the weekly MTGJSON
 * sync (scripts/import-mtgjson.js), which wipes and rebuilds `cards` and
 * `printings`:
 *
 *   1. The card tables are NOT backed up. They are reference data, rebuilt
 *      from MTGJSON on every sync, and they are the overwhelming bulk of the
 *      database.
 *   2. Nothing may be stored as a `printing_id` or a `card_id`, because those
 *      integers are reassigned by that rebuild. A printing is identified by
 *      its `uuid` and a card by its `name`, both of which survive. Anything
 *      backed up by integer id would restore as a different card, which is
 *      worse than not restoring at all.
 *
 * Format version 2 exists because version 1 silently missed most of this. It
 * captured `owned_cards` — a legacy presence table whose quantity is written
 * as a literal 1 (see cardService.js) — and called it the collection, while
 * the real inventory in `owned_printings` went unsaved. It also dropped
 * `is_foil` from `deck_cards`, where finish is part of the unique key, so a
 * restore collapsed a foil and a non-foil onto one row. Trades, disruptions,
 * the wanted list, match records, the audit log and price watches were all
 * absent.
 *
 * Version 1 files still restore: every list is read with `|| []`, and the
 * columns added since are defaulted at the call site rather than assumed.
 */
export function createBackup(userId = null) {
  const db = getDb();

  const backup = {
    version: '2.0',
    timestamp: new Date().toISOString(),
    data: {}
  };

  const userFilter = userId ? `WHERE id = ${userId}` : '';

  backup.data.users = db.prepare(`
    SELECT id, username, email, password_hash, is_admin, theme, avatar_type, avatar_value,
           bulk_price_threshold, pull_layout, created_at, updated_at
    FROM users
    ${userFilter}
  `).all();

  const userIds = backup.data.users.map(u => u.id);

  if (userIds.length === 0) {
    return backup; // No users to backup
  }

  const userIdsStr = userIds.join(',');

  backup.data.api_keys = db.prepare(`
    SELECT id, user_id, key_hash, name, last_used, created_at
    FROM api_keys
    WHERE user_id IN (${userIdsStr})
  `).all();

  // The legacy presence table. Kept so a version 2 backup can still rebuild
  // what version 1 held, and because parts of the app still read it — but it
  // is not the collection. owned_printings below is.
  backup.data.owned_cards = db.prepare(`
    SELECT oc.id, oc.user_id, oc.quantity, oc.created_at, oc.updated_at,
           c.name as card_name
    FROM owned_cards oc
    JOIN cards c ON oc.card_id = c.id
    WHERE oc.user_id IN (${userIdsStr})
  `).all();

  // The actual collection. Foil copies are a separate row keyed on
  // UNIQUE(user_id, printing_id, is_foil), so is_foil has to travel with the
  // quantity or two rows restore as one.
  // Condition (migration 045) is part of the same key, for the same reason.
  backup.data.owned_printings = db.prepare(`
    SELECT op.id, op.user_id, op.quantity, op.is_foil, op.condition, op.created_at, op.updated_at,
           p.uuid as printing_uuid
    FROM owned_printings op
    JOIN printings p ON op.printing_id = p.id
    WHERE op.user_id IN (${userIdsStr})
  `).all();

  // Cards wanted on their own account. The other half of the shopping list is
  // derived from decks on every read and so needs no backup.
  backup.data.shopping_list_items = db.prepare(`
    SELECT sli.id, sli.user_id, sli.quantity, sli.is_foil, sli.note,
           sli.created_at, sli.updated_at,
           p.uuid as printing_uuid
    FROM shopping_list_items sli
    JOIN printings p ON sli.printing_id = p.id
    WHERE sli.user_id IN (${userIdsStr})
  `).all();

  // Wishlists (migration 055): cards not yet a decision to buy. The items
  // hang off a list, not a user, so they are scoped through it, and the
  // printing travels as its uuid like everything else here.
  backup.data.wishlists = db.prepare(`
    SELECT id, user_id, name, note, created_at, updated_at
    FROM wishlists
    WHERE user_id IN (${userIdsStr})
  `).all();
  backup.data.wishlist_items = db.prepare(`
    SELECT wi.id, wi.wishlist_id, wi.quantity, wi.is_foil, wi.note,
           wi.created_at, wi.updated_at,
           p.uuid as printing_uuid
    FROM wishlist_items wi
    JOIN wishlists w ON w.id = wi.wishlist_id
    JOIN printings p ON wi.printing_id = p.id
    WHERE w.user_id IN (${userIdsStr})
  `).all();

  // Cards ticked off at a shop but not yet owned. Already denormalised by
  // card name in the table itself, so it needs no join.
  backup.data.found_cards = db.prepare(`
    SELECT id, user_id, card_name, quantity, created_at
    FROM found_cards
    WHERE user_id IN (${userIdsStr})
  `).all();

  // Local stores, as each user sees them. Stores are shared across the
  // household (migration 053), so a row here is one user's view of one:
  // the store by address plus that user's `hidden`/`checking`. Restore
  // matches on base_url. Pasted lookups are not carried: a dated copy of a
  // shop's shelf, refreshed by running it again.
  backup.data.local_stores = db.prepare(`
    SELECT u.id AS user_id, s.name, s.base_url, s.created_at,
           COALESCE(pf.hidden, 0) AS hidden, COALESCE(pf.checking, 1) AS checking
    FROM users u
    CROSS JOIN local_stores s
    LEFT JOIN local_store_prefs pf ON pf.user_id = u.id AND pf.store_id = s.id
    WHERE u.id IN (${userIdsStr})
  `).all();

  // The read-only collection link. Kept so a restore does not silently break
  // a link the owner already handed to somebody.
  backup.data.collection_shares = db.prepare(`
    SELECT id, user_id, share_token, created_at
    FROM collection_shares
    WHERE user_id IN (${userIdsStr})
  `).all();

  backup.data.price_watches = db.prepare(`
    SELECT id, user_id, card_name, max_price, condition, notes, is_active,
           expires_at, last_checked, last_price, last_notified, created_at,
           set_code, set_name
    FROM price_watches
    WHERE user_id IN (${userIdsStr})
  `).all();

  // The audit log already carries what it needs about a card — it denormalises
  // name, set and collector number precisely because the card tables are
  // rebuilt weekly — so it is copied as it stands.
  //
  // `printing_id` comes too, despite being the one column a rebuild
  // invalidates. Rows written before commit 951ddd1 have no `printing_uuid`
  // and no name, and that stale integer is the only handle left for
  // recovering what they were about (see scripts/backfill-audit-cards.js,
  // which corroborates it against a table the import restores by uuid before
  // trusting it). Dropping it here would make those rows permanently
  // unidentifiable the first time somebody restored a backup. Carrying it
  // preserves exactly the situation in the live database rather than
  // degrading it — nothing reads this column directly, and nothing should.
  backup.data.audit_log = db.prepare(`
    SELECT id, user_id, actor_user_id, entity_type, action, source,
           printing_id, printing_uuid, card_name, set_code, collector_number, is_foil,
           quantity_before, quantity_after, quantity_delta,
           deck_id, deck_name, trade_id, detail, created_at
    FROM audit_log
    WHERE user_id IN (${userIdsStr})
  `).all();

  // Daily collection value history. Holds no printing or card id, so it
  // travels as-is.
  backup.data.collection_value_snapshots = db.prepare(`
    SELECT id, user_id, snapshot_date, total_value, total_cards, unique_cards,
           manapool_value, manapool_tcg_value, created_at
    FROM collection_value_snapshots
    WHERE user_id IN (${userIdsStr})
  `).all();

  // Sealed product lots. The catalog uuid survives the weekly rebuild and has
  // no foreign key, so it travels as-is.
  backup.data.owned_sealed = db.prepare(`
    SELECT id, user_id, sealed_uuid, name, set_name, set_code, category, quantity,
           cost_paid, reference_price, reference_price_date, price_override, notes,
           acquired_at, created_at, updated_at
    FROM owned_sealed
    WHERE user_id IN (${userIdsStr})
  `).all();

  // Trades have two sides. Both are captured whichever user is being backed
  // up, because a trade restored with only one end is not a trade.
  backup.data.trades = db.prepare(`
    SELECT id, from_user_id, to_user_id, status, note, created_at, resolved_at,
           awaiting_user_id
    FROM trades
    WHERE from_user_id IN (${userIdsStr}) OR to_user_id IN (${userIdsStr})
  `).all();

  const tradeIds = backup.data.trades.map(t => t.id);

  // Loans, both ends, for the same reason as trades. Already keyed by
  // printing uuid in the table itself, so nothing needs translating.
  backup.data.card_loans = db.prepare(`
    SELECT id, lender_user_id, borrower_user_id, printing_uuid, is_foil, quantity,
           card_name, status, note, created_at, lent_at, return_requested_at, resolved_at
    FROM card_loans
    WHERE lender_user_id IN (${userIdsStr}) OR borrower_user_id IN (${userIdsStr})
  `).all();

  backup.data.trade_items = tradeIds.length
    ? db.prepare(`
        SELECT ti.id, ti.trade_id, ti.is_foil, ti.quantity, ti.direction, ti.declined,
               p.uuid as printing_uuid
        FROM trade_items ti
        JOIN printings p ON ti.printing_id = p.id
        WHERE ti.trade_id IN (${tradeIds.join(',')})
      `).all()
    : [];

  backup.data.decks = db.prepare(`
    SELECT id, user_id, name, format, description, status, plan, is_proxy, created_at, updated_at
    FROM decks
    WHERE user_id IN (${userIdsStr})
  `).all();

  const deckIds = backup.data.decks.map(d => d.id);

  if (deckIds.length > 0) {
    const deckIdsStr = deckIds.join(',');

    // is_foil is part of UNIQUE(deck_id, printing_id, board_type, is_foil).
    // Version 1 omitted it, so a deck listing a card in both finishes restored
    // as one row and the second was discarded.
    backup.data.deck_cards = db.prepare(`
      SELECT dc.id, dc.deck_id, dc.quantity, dc.is_sideboard, dc.is_commander,
             dc.is_foil, dc.board_type, dc.added_at,
             p.uuid as printing_uuid
      FROM deck_cards dc
      JOIN printings p ON dc.printing_id = p.id
      WHERE dc.deck_id IN (${deckIdsStr})
    `).all();

    backup.data.deck_shares = db.prepare(`
      SELECT id, deck_id, user_id, share_token, is_active, created_at, expires_at
      FROM deck_shares
      WHERE deck_id IN (${deckIdsStr})
    `).all();

    // A deck left short by a trade, awaiting its owner's decision. An
    // unacknowledged one is the whole point of the row, so losing it in a
    // restore loses a decision somebody still has to make.
    backup.data.deck_card_disruptions = db.prepare(`
      SELECT dcd.id, dcd.deck_id, dcd.trade_id, dcd.loan_id, dcd.is_foil, dcd.board_type,
             dcd.quantity, dcd.card_name, dcd.created_at, dcd.acknowledged_at,
             dcd.resolution,
             p.uuid as printing_uuid
      FROM deck_card_disruptions dcd
      JOIN printings p ON dcd.printing_id = p.id
      WHERE dcd.deck_id IN (${deckIdsStr})
    `).all();

    // Records are a log, never a stored total, so the log is the backup.
    backup.data.deck_games = db.prepare(`
      SELECT id, deck_id, user_id, result, played_at, opponent, opponent_deck,
             format, notes, created_at
      FROM deck_games
      WHERE deck_id IN (${deckIdsStr})
    `).all();

    // Pull progress is keyed by printing uuid already — no printing_id to
    // translate — so it travels as stored.
    backup.data.deck_pull_progress = db.prepare(`
      SELECT deck_id, printing_uuid, is_foil, pulled, updated_at
      FROM deck_pull_progress
      WHERE deck_id IN (${deckIdsStr})
    `).all();
  } else {
    backup.data.deck_cards = [];
    backup.data.deck_shares = [];
    backup.data.deck_card_disruptions = [];
    backup.data.deck_games = [];
    backup.data.deck_pull_progress = [];
  }

  return backup;
}

/**
 * Restore user data from a backup JSON object
 *
 * Options:
 * - overwrite: if true, delete existing data before restore (default: false)
 * - userId: if provided, only restore data for this user
 *
 * Reads both format versions. Version 1 files simply have fewer keys, and
 * every list is read with `|| []`; columns that did not exist then are
 * defaulted here rather than assumed present, because INSERT OR REPLACE
 * writes a column rather than letting its default apply.
 *
 * Rows whose card or printing cannot be found are reported, not skipped
 * silently: after a reimport a handful of uuids legitimately vanish, and the
 * difference between "restored, minus these four" and "restored" is the
 * difference between a backup you can trust and one you cannot.
 */
export function restoreBackup(backupData, options = {}) {
  const db = getDb();
  const { overwrite = false, userId = null } = options;

  const results = {
    users: 0,
    api_keys: 0,
    owned_cards: 0,
    owned_printings: 0,
    shopping_list_items: 0,
    wishlists: 0,
    wishlist_items: 0,
    found_cards: 0,
    local_stores: 0,
    collection_shares: 0,
    price_watches: 0,
    audit_log: 0,
    collection_value_snapshots: 0,
    owned_sealed: 0,
    trades: 0,
    trade_items: 0,
    card_loans: 0,
    decks: 0,
    deck_cards: 0,
    deck_shares: 0,
    deck_card_disruptions: 0,
    deck_games: 0,
    deck_pull_progress: 0,
    errors: []
  };

  if (!backupData.version || !backupData.data) {
    throw new Error('Invalid backup format');
  }

  let usersToRestore = backupData.data.users || [];
  if (userId) {
    usersToRestore = usersToRestore.filter(u => u.id === userId);
    if (usersToRestore.length === 0) {
      throw new Error(`User ${userId} not found in backup`);
    }
  }

  const restore = db.transaction(() => {
    if (overwrite && userId) {
      // api_keys are left alone: scoped restores don't bring keys back. So
      // are trades, loans and the collection link, for the same reason they
      // are not restored below — they would come back empty.
      db.prepare('DELETE FROM owned_cards WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM owned_printings WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM shopping_list_items WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM wishlist_items WHERE wishlist_id IN (SELECT id FROM wishlists WHERE user_id = ?)').run(userId);
      db.prepare('DELETE FROM wishlists WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM found_cards WHERE user_id = ?').run(userId);
      // Stores are shared; only this user's view of them is theirs to replace.
      db.prepare('DELETE FROM local_store_prefs WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM local_store_quotes WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM price_watches WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM audit_log WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM collection_value_snapshots WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM owned_sealed WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM deck_games WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM deck_pull_progress WHERE deck_id IN (SELECT id FROM decks WHERE user_id = ?)').run(userId);
      db.prepare('DELETE FROM deck_card_disruptions WHERE deck_id IN (SELECT id FROM decks WHERE user_id = ?)').run(userId);
      db.prepare('DELETE FROM deck_cards WHERE deck_id IN (SELECT id FROM decks WHERE user_id = ?)').run(userId);
      db.prepare('DELETE FROM deck_shares WHERE deck_id IN (SELECT id FROM decks WHERE user_id = ?)').run(userId);
      db.prepare('DELETE FROM decks WHERE user_id = ?').run(userId);
      // The user row itself is never touched by a scoped restore
    } else if (overwrite && !userId) {
      db.prepare('DELETE FROM deck_card_disruptions').run();
      db.prepare('DELETE FROM deck_games').run();
      db.prepare('DELETE FROM deck_pull_progress').run();
      db.prepare('DELETE FROM deck_cards').run();
      db.prepare('DELETE FROM deck_shares').run();
      db.prepare('DELETE FROM decks').run();
      db.prepare('DELETE FROM trade_items').run();
      db.prepare('DELETE FROM trades').run();
      db.prepare('DELETE FROM card_loans').run();
      db.prepare('DELETE FROM api_keys').run();
      db.prepare('DELETE FROM owned_cards').run();
      db.prepare('DELETE FROM owned_printings').run();
      db.prepare('DELETE FROM shopping_list_items').run();
      db.prepare('DELETE FROM wishlist_items').run();
      db.prepare('DELETE FROM wishlists').run();
      db.prepare('DELETE FROM found_cards').run();
      db.prepare('DELETE FROM local_stores').run();
      db.prepare('DELETE FROM collection_shares').run();
      db.prepare('DELETE FROM price_watches').run();
      db.prepare('DELETE FROM audit_log').run();
      db.prepare('DELETE FROM collection_value_snapshots').run();
      db.prepare('DELETE FROM owned_sealed').run();
      db.prepare('DELETE FROM users').run();
    }

    // ---- Lookups that turn stable identifiers back into current ids -------
    //
    // Memoised: a large collection asks for the same few thousand uuids across
    // owned_printings, deck_cards and the wanted list, and the restore runs
    // inside one transaction where every one of those is a round trip.
    const getCardStmt = db.prepare(`SELECT id FROM cards WHERE name = ? LIMIT 1`);
    const getPrintingStmt = db.prepare(`SELECT id FROM printings WHERE uuid = ? LIMIT 1`);

    const cardCache = new Map();
    const printingCache = new Map();

    const cardIdFor = (name) => {
      if (!cardCache.has(name)) cardCache.set(name, getCardStmt.get(name)?.id ?? null);
      return cardCache.get(name);
    };

    const printingIdFor = (uuid) => {
      if (!printingCache.has(uuid)) printingCache.set(uuid, getPrintingStmt.get(uuid)?.id ?? null);
      return printingCache.get(uuid);
    };

    /**
     * Run one insert per row, counting successes and collecting failures.
     *
     * Every table below restores the same way and the loop was copied per
     * table in version 1, which is how three of them ended up with subtly
     * different error handling.
     */
    const restoreRows = (key, rows, insert, describe) => {
      for (const row of rows) {
        try {
          if (insert(row) !== false) results[key]++;
        } catch (e) {
          results.errors.push(`${describe(row)}: ${e.message}`);
        }
      }
    };

    // ---- Scoped restores ---------------------------------------------------
    //
    // A non-admin restore is an uploaded file, so nothing in it is trusted to
    // say whose row it is or which row it replaces: every user_id is forced to
    // the caller, and row ids are dropped (`rowId`) so SQLite assigns fresh
    // ones — an INSERT OR REPLACE carrying a crafted id would otherwise
    // overwrite another user's row. Anything that is a credential or reaches
    // another user (the user row itself, API keys, share tokens, trades,
    // loans) is admin-restore only.
    const scoped = userId != null;
    const owner = (row) => (scoped ? userId : row.user_id);
    const rowId = (id) => (scoped ? null : id);

    // ---- Users -----------------------------------------------------------
    const insertUser = db.prepare(`
      INSERT OR REPLACE INTO users (id, username, email, password_hash, is_admin, theme,
                                    avatar_type, avatar_value, bulk_price_threshold,
                                    pull_layout, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // Taking is_admin/password_hash from an uploaded file would let anyone
    // promote themselves or change their credentials.
    restoreRows('users', scoped ? [] : usersToRestore, (user) => {
      insertUser.run(
        user.id,
        user.username,
        user.email,
        user.password_hash,
        user.is_admin || 0,
        // Backups taken before these columns existed have no value here, and
        // INSERT OR REPLACE writes the column rather than defaulting it, so
        // each fallback has to be spelled out.
        user.theme || 'arcane',
        user.avatar_type || 'gravatar',
        user.avatar_value ?? null,
        user.bulk_price_threshold ?? 1.0,
        user.pull_layout ?? null,
        user.created_at,
        user.updated_at
      );
    }, (u) => `User ${u.username}`);

    const restoredUserIds = usersToRestore.map(u => u.id);
    const mine = (row) => restoredUserIds.includes(row.user_id);

    // ---- API keys --------------------------------------------------------
    const insertApiKey = db.prepare(`
      INSERT OR REPLACE INTO api_keys (id, user_id, key_hash, name, last_used, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    // An uploaded key_hash must not become a credential.
    restoreRows('api_keys', scoped ? [] : (backupData.data.api_keys || []).filter(mine), (key) => {
      insertApiKey.run(key.id, key.user_id, key.key_hash, key.name, key.last_used, key.created_at);
    }, (k) => `API key ${k.name}`);

    // ---- The collection --------------------------------------------------
    const insertOwnedCard = db.prepare(`
      INSERT OR REPLACE INTO owned_cards (user_id, card_id, quantity, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `);

    restoreRows('owned_cards', (backupData.data.owned_cards || []).filter(mine), (row) => {
      const cardId = cardIdFor(row.card_name);
      if (!cardId) {
        results.errors.push(`Card "${row.card_name}" not found in database`);
        return false;
      }
      insertOwnedCard.run(owner(row), cardId, row.quantity, row.created_at, row.updated_at);
    }, (r) => `Owned card ${r.card_name}`);

    const insertOwnedPrinting = db.prepare(`
      INSERT OR REPLACE INTO owned_printings (user_id, printing_id, quantity, is_foil, condition, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    restoreRows('owned_printings', (backupData.data.owned_printings || []).filter(mine), (row) => {
      const printingId = printingIdFor(row.printing_uuid);
      if (!printingId) {
        results.errors.push(`Printing UUID ${row.printing_uuid} not found (owned printing)`);
        return false;
      }
      insertOwnedPrinting.run(
        owner(row), printingId, row.quantity, row.is_foil ? 1 : 0,
        // Backups from before conditions existed carry none: unrecorded.
        normalizeCondition(row.condition),
        row.created_at, row.updated_at
      );
    }, (r) => `Owned printing ${r.printing_uuid}`);

    // ---- The wanted list, the found pile, price watches -------------------
    const insertWanted = db.prepare(`
      INSERT OR REPLACE INTO shopping_list_items (id, user_id, printing_id, quantity, is_foil, note, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    restoreRows('shopping_list_items', (backupData.data.shopping_list_items || []).filter(mine), (row) => {
      const printingId = printingIdFor(row.printing_uuid);
      if (!printingId) {
        results.errors.push(`Printing UUID ${row.printing_uuid} not found (wanted list)`);
        return false;
      }
      insertWanted.run(
        rowId(row.id), owner(row), printingId, row.quantity, row.is_foil ? 1 : 0,
        row.note, row.created_at, row.updated_at
      );
    }, (r) => `Wanted card ${r.printing_uuid}`);

    // Wishlists: a scoped restore gets fresh list ids, so items find their
    // list through this map — the same shape as deckIdMap. An item whose list
    // is not in the restore is dropped rather than attached to a guess.
    const insertWishlist = db.prepare(`
      INSERT OR REPLACE INTO wishlists (id, user_id, name, note, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const wishlistIdMap = new Map();
    restoreRows('wishlists', (backupData.data.wishlists || []).filter(mine), (row) => {
      const info = insertWishlist.run(
        rowId(row.id), owner(row), row.name, row.note ?? null, row.created_at, row.updated_at
      );
      wishlistIdMap.set(row.id, scoped ? Number(info.lastInsertRowid) : row.id);
    }, (r) => `Wishlist ${r.name}`);

    const insertWishlistItem = db.prepare(`
      INSERT OR REPLACE INTO wishlist_items (id, wishlist_id, printing_id, quantity, is_foil, note, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    restoreRows('wishlist_items', (backupData.data.wishlist_items || []).filter((r) => wishlistIdMap.has(r.wishlist_id)), (row) => {
      const printingId = printingIdFor(row.printing_uuid);
      if (!printingId) {
        results.errors.push(`Printing UUID ${row.printing_uuid} not found (wishlist)`);
        return false;
      }
      insertWishlistItem.run(
        rowId(row.id), wishlistIdMap.get(row.wishlist_id), printingId, row.quantity,
        row.is_foil ? 1 : 0, row.note ?? null, row.created_at, row.updated_at
      );
    }, (r) => `Wishlist card ${r.printing_uuid}`);

    // found_cards holds card_id as a plain integer with the name beside it,
    // so the name is what restores and the id is looked up fresh.
    const insertFound = db.prepare(`
      INSERT OR REPLACE INTO found_cards (id, user_id, card_id, card_name, quantity, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    restoreRows('found_cards', (backupData.data.found_cards || []).filter(mine), (row) => {
      const cardId = cardIdFor(row.card_name);
      if (!cardId) {
        results.errors.push(`Card "${row.card_name}" not found (found pile)`);
        return false;
      }
      insertFound.run(rowId(row.id), owner(row), cardId, row.card_name, row.quantity, row.created_at);
    }, (r) => `Found card ${r.card_name}`);

    // By address: the household may already have the store, under another
    // member. Version 2 backups from before sharing carry no hidden/checking
    // and restore as visible and checked.
    const insertLocalStore = db.prepare(`
      INSERT INTO local_stores (created_by, name, base_url, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(base_url) DO NOTHING
    `);
    const localStoreId = db.prepare(`SELECT id FROM local_stores WHERE base_url = ?`);
    const insertLocalStorePrefs = db.prepare(`
      INSERT OR REPLACE INTO local_store_prefs (user_id, store_id, hidden, checking) VALUES (?, ?, ?, ?)
    `);

    restoreRows('local_stores', (backupData.data.local_stores || []).filter(mine), (row) => {
      insertLocalStore.run(owner(row), row.name, row.base_url, row.created_at);
      const storeId = localStoreId.get(row.base_url)?.id;
      if (storeId != null && (row.hidden || row.checking === 0)) {
        insertLocalStorePrefs.run(owner(row), storeId, row.hidden ? 1 : 0, row.checking === 0 ? 0 : 1);
      }
    }, (r) => `Local store ${r.name}`);

    // One link per user, and the token is unique across users, so REPLACE on
    // either key leaves at most one row per user and per token.
    const insertCollectionShare = db.prepare(`
      INSERT OR REPLACE INTO collection_shares (id, user_id, share_token, created_at)
      VALUES (?, ?, ?, ?)
    `);

    // An uploaded token could take over someone else's link.
    restoreRows('collection_shares', scoped ? [] : (backupData.data.collection_shares || []).filter(mine), (row) => {
      insertCollectionShare.run(row.id, row.user_id, row.share_token, row.created_at);
    }, (r) => `Collection share for user ${r.user_id}`);

    const insertWatch = db.prepare(`
      INSERT OR REPLACE INTO price_watches (id, user_id, card_name, max_price, condition, notes,
                                            is_active, expires_at, last_checked, last_price,
                                            last_notified, created_at, set_code, set_name)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    restoreRows('price_watches', (backupData.data.price_watches || []).filter(mine), (row) => {
      insertWatch.run(
        rowId(row.id), owner(row), row.card_name, row.max_price, row.condition ?? 'any', row.notes,
        row.is_active ?? 1, row.expires_at, row.last_checked, row.last_price,
        row.last_notified, row.created_at, row.set_code, row.set_name
      );
    }, (r) => `Price watch ${r.card_name}`);

    // ---- Decks -----------------------------------------------------------
    const insertDeck = db.prepare(`
      INSERT OR REPLACE INTO decks (id, user_id, name, format, description, status, plan, is_proxy, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const decks = (backupData.data.decks || []).filter(mine);

    // Backup deck id -> deck id in this database. Scoped restores get fresh
    // ids, so everything hanging off a deck goes through this map.
    const deckIdMap = new Map();

    restoreRows('decks', decks, (deck) => {
      const info = insertDeck.run(
        rowId(deck.id), owner(deck), deck.name, deck.format, deck.description,
        deck.status || 'building',
        // Absent from backups made before migration 047.
        deck.plan ?? null,
        // Absent from backups made before migration 054. A proxy deck restored
        // as real would start claiming the collection's cards.
        deck.is_proxy ? 1 : 0,
        deck.created_at, deck.updated_at
      );
      deckIdMap.set(deck.id, scoped ? Number(info.lastInsertRowid) : deck.id);
    }, (d) => `Deck ${d.name}`);

    const inDeck = (row) => deckIdMap.has(row.deck_id);
    const deckIdOf = (row) => deckIdMap.get(row.deck_id);

    const insertDeckCard = db.prepare(`
      INSERT OR REPLACE INTO deck_cards (deck_id, printing_id, quantity, is_sideboard, is_commander,
                                         is_foil, board_type, added_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    restoreRows('deck_cards', (backupData.data.deck_cards || []).filter(inDeck), (row) => {
      const printingId = printingIdFor(row.printing_uuid);
      if (!printingId) {
        results.errors.push(`Printing UUID ${row.printing_uuid} not found in database`);
        return false;
      }
      // The board decides the flag, even when the backup disagrees with
       // itself: rows written before migration 038 can carry
       // board_type='sideboard' with is_sideboard=0, and restoring that pair
       // verbatim now fails the CHECK rather than landing a contradictory row.
      const boardType = row.board_type || 'mainboard';
      insertDeckCard.run(
        deckIdOf(row), printingId, row.quantity,
        boardType === 'sideboard' ? 1 : 0, row.is_commander,
        // Version 1 backups have no finish. Non-foil is the safe assumption:
        // it is what the deck builder defaults to, and the alternative marks
        // every card in the deck as a foil nobody owns.
        row.is_foil ? 1 : 0,
        boardType,
        row.added_at
      );
    }, () => 'Deck card');

    const insertDeckShare = db.prepare(`
      INSERT OR REPLACE INTO deck_shares (id, deck_id, user_id, share_token, is_active, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    // An uploaded share_token could clobber someone else's link.
    restoreRows('deck_shares', scoped ? [] : (backupData.data.deck_shares || []).filter(inDeck), (share) => {
      insertDeckShare.run(
        share.id, share.deck_id, share.user_id, share.share_token,
        share.is_active, share.created_at, share.expires_at
      );
    }, () => 'Deck share');

    const insertGame = db.prepare(`
      INSERT OR REPLACE INTO deck_games (id, deck_id, user_id, result, played_at, opponent,
                                         opponent_deck, format, notes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    restoreRows('deck_games', (backupData.data.deck_games || []).filter(inDeck), (game) => {
      insertGame.run(
        rowId(game.id), deckIdOf(game), owner(game), game.result, game.played_at, game.opponent,
        game.opponent_deck, game.format, game.notes, game.created_at
      );
    }, () => 'Deck game');

    const insertPull = db.prepare(`
      INSERT OR REPLACE INTO deck_pull_progress (deck_id, printing_uuid, is_foil, pulled, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `);

    restoreRows('deck_pull_progress', (backupData.data.deck_pull_progress || []).filter(inDeck), (row) => {
      insertPull.run(deckIdOf(row), row.printing_uuid, row.is_foil ? 1 : 0, row.pulled, row.updated_at);
    }, (row) => `Pull progress ${row.printing_uuid}`);

    // ---- Trades ----------------------------------------------------------
    //
    // A trade needs both of its users to exist. Restoring one user's data out
    // of a whole-instance backup legitimately leaves the counterparty behind,
    // and a trade with a dangling user is a row nobody can act on — so it is
    // skipped and said out loud, the same way the MTGJSON import cancels a
    // trade that comes back empty rather than leaving it in a shape nobody
    // agreed to.
    const userExists = db.prepare(`SELECT 1 FROM users WHERE id = ?`);
    const haveUser = (id) => id == null || !!userExists.get(id);

    const insertTrade = db.prepare(`
      INSERT OR REPLACE INTO trades (id, from_user_id, to_user_id, status, note, created_at,
                                     resolved_at, awaiting_user_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // Trades and loans name another user, so an uploaded file could invent
    // one against them: admin restores only.
    const trades = scoped ? [] : (backupData.data.trades || []).filter(
      (t) => restoredUserIds.includes(t.from_user_id) || restoredUserIds.includes(t.to_user_id)
    );
    const restoredTradeIds = [];

    restoreRows('trades', trades, (trade) => {
      if (!haveUser(trade.from_user_id) || !haveUser(trade.to_user_id)) {
        results.errors.push(`Trade ${trade.id} skipped: the other party is not in this restore`);
        return false;
      }
      insertTrade.run(
        trade.id, trade.from_user_id, trade.to_user_id, trade.status, trade.note,
        trade.created_at, trade.resolved_at, trade.awaiting_user_id
      );
      restoredTradeIds.push(trade.id);
    }, (t) => `Trade ${t.id}`);

    const insertTradeItem = db.prepare(`
      INSERT OR REPLACE INTO trade_items (id, trade_id, printing_id, is_foil, quantity, direction, declined)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    restoreRows('trade_items', (backupData.data.trade_items || []).filter(
      (ti) => restoredTradeIds.includes(ti.trade_id)
    ), (item) => {
      const printingId = printingIdFor(item.printing_uuid);
      if (!printingId) {
        results.errors.push(`Printing UUID ${item.printing_uuid} not found (trade item)`);
        return false;
      }
      insertTradeItem.run(
        item.id, item.trade_id, printingId, item.is_foil ? 1 : 0,
        item.quantity, item.direction, item.declined ?? 0
      );
    }, () => 'Trade item');

    // ---- Loans -----------------------------------------------------------
    //
    // No printing lookup: card_loans holds the uuid itself (migration 041).
    const insertLoan = db.prepare(`
      INSERT OR REPLACE INTO card_loans (id, lender_user_id, borrower_user_id, printing_uuid,
                                         is_foil, quantity, card_name, status, note, created_at,
                                         lent_at, return_requested_at, resolved_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const restoredLoanIds = [];

    restoreRows('card_loans', scoped ? [] : (backupData.data.card_loans || []).filter(
      (l) => restoredUserIds.includes(l.lender_user_id) || restoredUserIds.includes(l.borrower_user_id)
    ), (loan) => {
      if (!haveUser(loan.lender_user_id) || !haveUser(loan.borrower_user_id)) {
        results.errors.push(`Loan ${loan.id} skipped: the other party is not in this restore`);
        return false;
      }
      insertLoan.run(
        loan.id, loan.lender_user_id, loan.borrower_user_id, loan.printing_uuid,
        loan.is_foil ? 1 : 0, loan.quantity, loan.card_name, loan.status, loan.note,
        loan.created_at, loan.lent_at, loan.return_requested_at, loan.resolved_at
      );
      restoredLoanIds.push(loan.id);
    }, (l) => `Loan ${l.id}`);

    // ---- Disruptions -----------------------------------------------------
    //
    // Restored after both decks and trades, because the row points at each.
    const insertDisruption = db.prepare(`
      INSERT OR REPLACE INTO deck_card_disruptions (id, deck_id, trade_id, loan_id, printing_id,
                                                    is_foil, board_type, quantity, card_name,
                                                    created_at, acknowledged_at, resolution)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    restoreRows('deck_card_disruptions', (backupData.data.deck_card_disruptions || []).filter(inDeck), (row) => {
      const printingId = printingIdFor(row.printing_uuid);
      if (!printingId) {
        results.errors.push(`Printing UUID ${row.printing_uuid} not found (disruption)`);
        return false;
      }
      insertDisruption.run(
        rowId(row.id), deckIdOf(row),
        // The trade may have been skipped above; the disruption still matters
        // without it, so it is kept and merely loses its link.
        restoredTradeIds.includes(row.trade_id) ? row.trade_id : null,
        restoredLoanIds.includes(row.loan_id) ? row.loan_id : null,
        printingId, row.is_foil ? 1 : 0, row.board_type, row.quantity, row.card_name,
        row.created_at, row.acknowledged_at, row.resolution
      );
    }, (r) => `Disruption ${r.card_name}`);

    // ---- Audit log -------------------------------------------------------
    //
    // `printing_uuid` is the identifier that survives a rebuild and the only
    // one anything should join on. `printing_id` is restored anyway, as-is,
    // because pre-951ddd1 rows have no uuid and it is their last handle — see
    // the note in createBackup. Restoring it changes nothing about how
    // trustworthy it is; dropping it would end the possibility of ever
    // recovering those rows.
    const insertAudit = db.prepare(`
      INSERT OR REPLACE INTO audit_log (id, user_id, actor_user_id, entity_type, action, source,
                                        printing_id, printing_uuid, card_name, set_code,
                                        collector_number, is_foil, quantity_before, quantity_after,
                                        quantity_delta, deck_id, deck_name, trade_id, detail, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    restoreRows('audit_log', (backupData.data.audit_log || []).filter(mine), (row) => {
      insertAudit.run(
        rowId(row.id), owner(row), row.actor_user_id, row.entity_type, row.action, row.source,
        row.printing_id ?? null,
        row.printing_uuid, row.card_name, row.set_code, row.collector_number, row.is_foil,
        row.quantity_before, row.quantity_after, row.quantity_delta,
        row.deck_id, row.deck_name, row.trade_id, row.detail, row.created_at
      );
    }, () => 'Audit entry');

    const insertSnapshot = db.prepare(`
      INSERT OR REPLACE INTO collection_value_snapshots (id, user_id, snapshot_date, total_value,
                                                         total_cards, unique_cards, manapool_value,
                                                         manapool_tcg_value, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    restoreRows('collection_value_snapshots',
      (backupData.data.collection_value_snapshots || []).filter(mine), (row) => {
        insertSnapshot.run(
          rowId(row.id), owner(row), row.snapshot_date, row.total_value,
          row.total_cards, row.unique_cards,
          row.manapool_value ?? null, row.manapool_tcg_value ?? null, row.created_at
        );
      }, () => 'Value snapshot');

    const insertSealed = db.prepare(`
      INSERT OR REPLACE INTO owned_sealed (id, user_id, sealed_uuid, name, set_name, set_code,
        category, quantity, cost_paid, reference_price, reference_price_date, price_override,
        notes, acquired_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    restoreRows('owned_sealed', (backupData.data.owned_sealed || []).filter(mine), (row) => {
      insertSealed.run(
        rowId(row.id), owner(row), row.sealed_uuid, row.name, row.set_name, row.set_code,
        row.category, row.quantity, row.cost_paid, row.reference_price, row.reference_price_date,
        row.price_override, row.notes, row.acquired_at, row.created_at, row.updated_at
      );
    }, (r) => `Sealed ${r.name}`);
  });

  restore();
  return results;
}


/**
 * Export backup to a file
 */
export function exportBackupToFile(backupData, filePath) {
  fs.writeFileSync(filePath, JSON.stringify(backupData, null, 2), 'utf8');
}

/**
 * Import backup from a file
 */
export function importBackupFromFile(filePath) {
  const data = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(data);
}

/**
 * Create and save a backup to the backups directory
 */
export function createScheduledBackup() {
  const backup = createBackup(); // Backup all users
  // Dated in the schedule's timezone, so the name agrees with the timestamp
  // the page shows beside it. See backupDateStamp.
  const filename = `scheduled-backup-${backupDateStamp()}-${Date.now()}.json`;
  const filepath = path.join(BACKUP_DIR, filename);

  exportBackupToFile(backup, filepath);
  backupConfig.lastRun = new Date().toISOString();
  persistBackupConfig();

  console.log(`✓ Scheduled backup created: ${filename}`);

  // Clean up old backups based on retention policy
  cleanupOldBackups();

  return { filename, filepath, timestamp: backup.timestamp };
}

/**
 * Clean up old backups, keeping only the most recent N backups
 */
export function cleanupOldBackups() {
  try {
    const files = fs.readdirSync(BACKUP_DIR)
      .filter(f => f.startsWith('scheduled-backup-') && f.endsWith('.json'))
      .map(f => ({
        name: f,
        path: path.join(BACKUP_DIR, f),
        mtime: fs.statSync(path.join(BACKUP_DIR, f)).mtime.getTime()
      }))
      .sort((a, b) => b.mtime - a.mtime); // Sort by modified time, newest first

    const toDelete = files.slice(backupConfig.retainCount);

    toDelete.forEach(file => {
      fs.unlinkSync(file.path);
      console.log(`  🗑️  Deleted old backup: ${file.name}`);
    });

    if (toDelete.length > 0) {
      console.log(`✓ Cleaned up ${toDelete.length} old backup(s), kept ${Math.min(files.length, backupConfig.retainCount)}`);
    }
  } catch (error) {
    console.error('Error cleaning up old backups:', error.message);
  }
}

/**
 * Get list of available backup files
 */
export function listBackups() {
  try {
    const files = fs.readdirSync(BACKUP_DIR)
      .filter(f => f.endsWith('.json'))
      .map(f => {
        const filepath = path.join(BACKUP_DIR, f);
        const stats = fs.statSync(filepath);
        return {
          filename: f,
          size: stats.size,
          created: stats.mtime.toISOString(),
          type: f.startsWith('scheduled-backup-') ? 'scheduled' :
                f.startsWith('pre-sync-safety') ? 'pre-sync' : 'manual'
        };
      })
      .sort((a, b) => new Date(b.created) - new Date(a.created)); // Newest first

    return files;
  } catch (error) {
    console.error('Error listing backups:', error.message);
    return [];
  }
}

/**
 * Resolve a backup filename to a path inside BACKUP_DIR.
 * Only plain `*.json` names are accepted, so `../` and absolute paths can't escape.
 */
function resolveBackupPath(filename) {
  if (typeof filename !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/.test(filename)) {
    throw new Error('Invalid backup filename');
  }
  const filepath = path.resolve(BACKUP_DIR, filename);
  if (path.dirname(filepath) !== path.resolve(BACKUP_DIR)) {
    throw new Error('Invalid backup filename');
  }
  return filepath;
}

/**
 * Load a backup file by filename
 */
export function loadBackupFile(filename) {
  const filepath = resolveBackupPath(filename);
  if (!fs.existsSync(filepath)) {
    throw new Error(`Backup file not found: ${filename}`);
  }
  return importBackupFromFile(filepath);
}

/**
 * Delete a backup file
 */
export function deleteBackupFile(filename) {
  const filepath = resolveBackupPath(filename);
  if (!fs.existsSync(filepath)) {
    throw new Error(`Backup file not found: ${filename}`);
  }
  fs.unlinkSync(filepath);
  console.log(`✓ Deleted backup: ${filename}`);
  return { success: true };
}

/**
 * Configure scheduled backups
 */
export function configureScheduledBackups(config, { persist = true } = {}) {
  const { enabled, frequency, retainCount } = config;

  if (enabled !== undefined) backupConfig.enabled = enabled;
  if (frequency !== undefined) backupConfig.frequency = frequency;
  if (retainCount !== undefined) backupConfig.retainCount = retainCount;

  if (persist) persistBackupConfig();

  // Stop existing job if any
  if (scheduledBackupJob) {
    scheduledBackupJob.stop();
    scheduledBackupJob = null;
  }

  // Start new job if enabled
  if (backupConfig.enabled) {
    let cronExpression;

    switch (backupConfig.frequency) {
      case '6hours':
        cronExpression = '0 */6 * * *'; // Every 6 hours
        break;
      case '12hours':
        cronExpression = '0 */12 * * *'; // Every 12 hours
        break;
      case 'daily':
        cronExpression = '0 2 * * *'; // Every day at 2 AM
        break;
      case 'weekly':
        cronExpression = '0 2 * * 0'; // Every Sunday at 2 AM
        break;
      default:
        cronExpression = '0 2 * * *'; // Default to daily
    }

    scheduledBackupJob = cron.schedule(cronExpression, () => {
      console.log(`\n⏰ Running scheduled backup (${backupConfig.frequency})...`);
      try {
        createScheduledBackup();
      } catch (error) {
        console.error('Scheduled backup failed:', error.message);
      }
    }, { timezone: BACKUP_TIMEZONE });

    // The resolved zone is logged, not just the frequency: a schedule that
    // silently runs in UTC looks identical to one running locally until you
    // notice the timestamps, and this line is the quickest way to check.
    console.log(
      `✓ Scheduled backups enabled: ${backupConfig.frequency} ${BACKUP_TIMEZONE}` +
      ` (keeping last ${backupConfig.retainCount})`
    );
  } else {
    console.log('✓ Scheduled backups disabled');
  }

  return backupConfig;
}

/**
 * Re-arm the saved schedule at startup. Called from server.js alongside the other
 * cron setups; passes persist: false because nothing has changed yet.
 */
export function initScheduledBackups() {
  return configureScheduledBackups({}, { persist: false });
}

/**
 * Get current backup configuration
 */
export function getBackupConfig() {
  // The timezone rides along read-only. It is deployment configuration rather
  // than a per-install preference, but the settings page has to be able to say
  // which zone "2 AM" means or the times it shows are a guess.
  return { ...backupConfig, timezone: BACKUP_TIMEZONE };
}
