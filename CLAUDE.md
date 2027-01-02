# CLAUDE.md

## This is a fork

This repo is a fork of `madeofpendletonwool/deck-lotus`, maintained by SkorcherX
to run fixes and features locally (Unraid/Docker).

Remotes:

- `origin` → `SkorcherX/deck-lotus` — our fork. We push here.
- `upstream` → `madeofpendletonwool/deck-lotus` — the original. Read-only; we
  pull their updates from here, never push.

## Change workflow — follow this every time

Never commit directly to `main`. Every change, however small, goes on a branch:

```bash
git checkout -b fix/short-description     # or feat/ or docs/
# make the edits
git add -A && git commit -m "Message"
git push -u origin fix/short-description
```

Then merge into `main` so a rebuilt image picks it up:

```bash
git checkout main && git merge fix/short-description && git push origin main
```

Optional cleanup once merged:

```bash
git branch -d fix/short-description && git push origin --delete fix/short-description
```

Ask before pushing or merging — those are the outward-facing steps. Making the
branch and the commits is the routine part.

## Syncing with upstream

```bash
git fetch upstream && git checkout main && git merge upstream/main && git push origin main
```

Our `main` has diverged from upstream (it carries our fixes), so these merges
create merge commits rather than fast-forwarding. That is expected. If upstream
independently fixes something we already fixed, expect a conflict in that file
and resolve it in favour of keeping the behaviour we rely on.

## Contributing back

Pushing a branch to `origin` does not notify the original author. Opening a pull
request against `madeofpendletonwool/deck-lotus` is a separate, deliberate step
taken on GitHub — only do it when explicitly asked.

## Notes on the codebase

- Mana Pool integration requires **both** `MANAPOOL_USER_EMAIL` and
  `MANAPOOL_API_TOKEN`. Setting only one leaves the integration disabled.
  See `src/services/manaPoolService.js` (`isConfigured` / `assertConfigured`).
- "Check Legality" and "Validate Deck" are deliberately different code paths:
  legality is checked locally against the MTGJSON data in the app's SQLite
  database and needs no credentials; Validate Deck proxies to Mana Pool's
  `/deck` endpoint and does. They are not duplicates.
- Foil copies are separate rows in **both** `owned_printings`
  (`UNIQUE(user_id, printing_id, is_foil)`) and `deck_cards`
  (`UNIQUE(deck_id, printing_id, is_sideboard, is_foil)`). Anything reading or
  writing either row must carry `is_foil`, or it will silently act on the wrong
  finish — including the backup/restore in `scripts/import-mtgjson.js`, where
  dropping it collapses two rows onto one key and `INSERT OR IGNORE` discards
  the second. Foil copies price off `price_type = 'foil'`, falling back to
  `normal`.
- Trades exist to keep the household total honest: `acceptTrade` moves both
  users' `owned_printings` inside one transaction, so a card cannot be added by
  one person without being removed from the other. Never move inventory for a
  trade outside that transaction.
- Browsing another user's collection must never reveal deck membership. That
  is why `browsePartnerInventory` strips `total_in_decks` and `available`,
  forces `availability: 'all'`, and why `previewImpact` reports only the
  caller's own decks — returning the partner's shortfalls let a shopper probe
  one card at a time to learn what they had built. Any new field on the
  partner-browse or preview paths has to be checked against this.
- A collection can also be shared with someone who has no account, through
  `/collection/:token` (`collection_shares`, one link per user;
  `src/services/collectionShareService.js`). It follows the partner-browse rule
  above — no `total_in_decks`, no `available`, availability forced to `all` —
  and additionally strips per-printing `user_id`/`owned_printing_id`. Its
  public router (`/api/collection-share/public/...`) is GET-only on purpose:
  read-only is structural, not a flag, so never mount a write there.
  Regenerating the link replaces the token in place, which is how an owner
  cuts off whoever had the old one.
- Answering a shopping request is per-card: `trade_items.declined` marks the
  ones the owner would rather keep. Declined rows are never deleted — the
  person who asked has to be able to see what was turned down — so anything
  that moves cards or totals a side must filter on `declined = 0`. `loadItems`
  already does; new queries need to.
- Trades have two shapes: a complete proposal (`pending`) and a shopping
  request (`awaiting_counter`) where one person has picked what they want and
  the other has yet to pick theirs. `trades.awaiting_user_id` says whose turn
  it is — the old "only the recipient can accept" rule stops holding the
  moment a counter-offer sends the trade back the other way.
  A shopping request can also be answered with nothing back: `giveTrade`
  (`POST /api/trades/:id/give`, "Give for free") completes it at once through
  `acceptTrade`, with no second acceptance, because the initiator already
  chose those exact cards. The EDHREC dialog (`askOwner.js`) offers three
  kinds: keep (`createTrade` with only `receive` items, so the owner gives or
  declines and cannot counter), borrow (a loan) and trade (a shopping
  request). Debts between people are deliberately not tracked;
  the note is where "for the $10" goes.
- A trade that leaves a deck short writes a `deck_card_disruptions` row instead
  of editing the deck. The deck is shown exactly as listed until its owner
  acknowledges it and picks `removed` (deck shrinks; `checkFormatRules` then
  reports the size violation by itself) or `kept`. Nothing expires or
  auto-applies these — an unread one is the point.
- `scripts/import-mtgjson.js` clears `printings`, which cascades `trade_items`,
  `deck_card_disruptions` and `shopping_list_items` away. All three are backed
  up and restored there by printing `uuid`, same as `deck_cards` and
  `owned_printings`; a pending trade that comes back empty is cancelled rather
  than left in a shape nobody agreed to, while a shopping list that lost a row
  is still a coherent list and is left alone.
- The shopping list has two halves and only one of them is stored. What your
  decks need is derived on every read; `shopping_list_items` holds cards wanted
  on their own account. `groupIntoSets` in `src/services/shoppingMerge.js`
  merges them, and that module is deliberately import-free so it can be tested
  where the SQLite driver will not build. The number it produces —
  `quantityNeeded` — is the **larger** of the two claims, never their sum: a
  card is usually on the wanted list *because* a deck wants it, and adding them
  quotes a playset as five. Everything downstream (filters, totals, the Mana
  Pool cart optimizer, the export) reads that one number, so a new consumer
  should use it rather than re-deriving a count from `decks`.
- The Shopping page is a three-step flow (`client/src/components/shopping.js`):
  what you need (`/shopping`) → your list (`/shopping/list`) → where to buy
  (`/shopping/buy`, tabs Compare / Local stores / Mana Pool / TCGplayer /
  Bulk bins). The step is in the URL (`parsePath` returns `step`; `main.js`
  threads it into `page:shopping`); the source (decks or your own list), deck
  selection, view and tab are remembered per browser. A bare `/shopping` with
  a list already chosen jumps to step 2 — but not on Back and not on an
  in-page step click (`steppingWithin`), or step 1 could never be reached.
  "Cards my decks are missing" may leave the wanted list out:
  `getShoppingList`/`getBulkBinList` take `includeWanted` (default on, which
  is what older callers meant). The search box is on every step and always
  adds to the wanted list. TCGplayer has no live lookup — their API is closed
  to new developers — so its tab prices from stored market data and hands the
  list to Mass Entry; the prefilled `massentry?c=` link format is
  undocumented, hence the Copy list beside it. The deck builder's "Shop for
  missing cards" sends `shopping:for-decks` before navigating to step 2.
- Mana Pool quotes go through `src/services/manaPoolStock.js` first. The
  optimizer rejects a bare name, and a printing nobody on Mana Pool sells
  comes back "no seller" even when other printings are in stock — Vampiric
  Tutor read as unavailable with fifteen printings listed. So each line is
  spread over the printings Mana Pool's public `/prices/singles` feed says it
  stocks (no credentials, ~50 MB, cached six hours), cheapest first, unless
  the user picked a printing (`exactPrinting`). "Any printing" never means a
  memorabilia copy: `NOT_A_STAND_IN` (`src/shared/standInPrintings.js`)
  excludes those set types there and in `cheapestPrintingsFor` — the cheapest
  Vampiric Tutor on offer was a gold-bordered 1999 World Championship copy.
  The cart cannot be filled from outside (the API only creates pending
  orders against the buyer's account), but Mass Entry takes the list in the
  link: `manapool.com/add-deck?deck=` + unpadded base64 of the lines, the
  format EDHREC's buttons use (`client/src/utils/manaPoolHandoff.js`,
  pinned by a test against a real EDHREC link). It is undocumented; if it
  stops working, that file is the one place to change. Printings picked by
  hand on the TCGplayer tab live in localStorage (`deckLotus.shopping.printings`).
- The weekly MTGJSON sync runs on a cron in `src/services/syncService.js`,
  and node-cron reads a bare expression in the *process's* timezone — which in
  a container with no `TZ` is UTC. "Sundays at 3 AM" therefore fired at 8 PM
  Saturday Pacific until `SYNC_TIMEZONE` was added. Set it (`TZ` is the
  fallback) or the schedule does not mean what it says; startup logs the zone
  it resolved, which is the quickest way to confirm.
- The cron fires five minutes *before* the sync is due, not at it. That lead
  time is the warning users get, so the expression and `WARNING_LEAD_MS` in
  `src/services/maintenanceService.js` have to move together to keep the sync
  starting at its advertised hour.
- Anything a user sees while the import is running must be answerable without
  touching SQLite — the tables are mid-rebuild for those minutes. That is why
  `/api/system/maintenance` is unauthenticated (the API-key branch of
  `authenticate` reads the database) and why maintenance state lives in memory.
  A signed-in user whose collection appears to empty out with no explanation
  reads it as data loss; that is the whole reason the notice exists.
- The audit log (`audit_log`, `src/services/auditService.js`) deliberately
  **denormalises** the card it is talking about — name, set code, collector
  number — and holds `printing_id` as a plain integer with no foreign key.
  `scripts/import-mtgjson.js` clears `printings` every sync, so a real FK
  would either cascade the history away or block the import. `printing_uuid`
  is the identifier that survives a reimport; re-join on that, never on
  `printing_id`. The table is not backed up/restored by the import script
  because nothing in it references a row the import touches.
- Audit writes must never throw. `recordAudit` swallows its own errors on
  purpose: a collection edit that succeeded must not be reported as failed
  because the history could not be written. Keep new writers going through it.
- `setOwnedPrintingQuantity` is the choke point every collection change goes
  through — quick-add, the card page, and both sides of an accepted trade. Its
  fifth argument is the audit context (`source`, and `tradeId`/`actorUserId`
  where relevant). A new caller that omits it still logs, but as `api`, which
  makes the entry much harder to trace back. Bulk paths (`bulkAddToInventory`,
  `importDeck`, `importSharedDeck`, `applyPrintingOptimization`) additionally
  stamp a `batchId` into `detail` so one import can be pulled back out as a
  unit — that is what makes a mis-entered bulk add correctable.
- A user's audit scope is resolved server-side in `src/routes/audit.js`
  (`resolveScope`), never taken from the query. Rows are scoped by
  `audit_log.user_id` — whose collection moved — while `actor_user_id` records
  who caused it. That split is what stops a trade's audit rows from leaking the
  partner's deck names, the same concern the partner-browse rules exist for.
- Deck records are a log (`deck_games`), not a pair of counters. Totals are
  always derived — `getDeckRecord`/`getDeckRecords` in
  `src/services/deckGameService.js`. Do not cache a win/loss count onto
  `decks`: a stored total and the log can disagree, and then neither can be
  trusted. `deck_games` hangs off `decks`, which the MTGJSON import never
  clears, so it is safe from the weekly rebuild.
- The deck-list parser (`src/services/importService.js`) and the inventory
  bulk-add parser (`client/src/components/inventory.js`) accept the same line
  formats on purpose — people paste the same text into both boxes, including
  the nameless `1 FDN 1` set-and-collector form. Lines that resolve to nothing
  come back as `unresolved` so the import modal can list them; a deck import
  never fails as a whole, because a partial list is a legitimate starting
  point that `cloneDeck` is built to copy.
- The theme wizard (`client/public/tools/theme-forge.html`) is a plain static
  page outside the bundle, but it imports `slots.js` and `prompt.js` from
  `/tools/`, which do not exist there on disk: the `theme-forge-modules` plugin
  in `client/vite.config.js` serves them in dev and copies them at build. That
  indirection is what keeps the slot spec and the prompt wording in one place
  instead of pasted into the page. Adding another module the page needs means
  adding it to `FORGE_MODULES`, or the page dies on load with its own message.
- Art prompts name the page background as an exact hex, repeatedly. That is not
  verbosity: the rails are opaque `background-image`s with no mask over them, so
  art that faded to a generic near-black shows as a lighter stripe down the side
  of the window and nothing downstream can fix it. The colour therefore has to be
  chosen *before* the anchor art exists, which is why the wizard asks for it in
  step 3 and why palette extraction then takes the surface hue from that choice
  rather than from the artwork.
- Basic lands are free, everywhere. `src/services/basicLands.js` holds the one
  predicate (`isBasicLandSql` for queries, `isBasicLand` for rows) used by
  inventory availability, trades, deck readiness and the shopping list. It is
  deliberately *basic* lands and not lands: exempting every land would drop
  fetches and duals — the most expensive things on a buy list — off it
  silently. A deck short of nothing but Islands reads as ready.
- "Found it!" on the shopping and bulk-bin lists does **not** add to the
  collection, and must not be changed back. The card pulled out of a bulk box
  shares a name with the one the deck lists and almost never its printing, so
  the tick writes to `found_cards` (see migration 036) — a saved-on-press,
  press-again-to-undo pile that is reviewed at home and turned into inventory
  through the normal `bulkAddToInventory` path, where printings get chosen.
  `found_cards.card_id` is a plain integer with the name denormalised beside
  it, same shape and same reason as `audit_log`.
- Readiness has two surfaces and they say different amounts. The deck list
  shows a bare coloured dot (the label is in the tooltip) because the wording
  wrapped to three lines inside the card; the deck builder shows the wording as
  a chip in the price row, and the per-card breakdown only when that chip is
  pressed. Anything that grows the label has to survive both.
  The deck builder's per-card dot is a third, smaller surface: it shows
  `is_available` (set in `getDeckById` from the readiness shortfalls), not
  `is_owned`, so a card owned but held by an equally or more committed deck
  reads grey. A green press removes one copy, a grey press adds one — never
  the remove-every-copy toggle Browse Cards uses. Maybeboard cards are not
  claims, so their dot falls back to plain ownership.
- The backup format (`src/services/backupService.js`) is at version 2, and the
  rule that shapes it is the weekly MTGJSON sync: `cards` and `printings` are
  rebuilt every time, so those tables are never backed up and **nothing may be
  stored as a `printing_id` or `card_id`**. A printing travels as its `uuid`,
  a card as its `name`. Version 1 got this partly right and still lost data —
  it saved `owned_cards` (the legacy presence table, quantity always 1) and
  called it the collection while `owned_printings` went unsaved, and it dropped
  `is_foil` from `deck_cards` where finish is half the unique key. Adding a
  user-scoped table means adding it here too, or a restore silently loses it.
  `test/integration/backupRoundTrip.test.js` backs up, wipes and restores, and
  is the only thing that catches this class of bug — a backup that never gets
  restored looks perfect.
  A non-admin restore (`restoreBackup` with `userId`) treats the file as
  hostile: every `user_id` is forced to the caller, row ids are dropped so
  SQLite assigns fresh ones (decks via `deckIdMap`), and users, API keys,
  share tokens, trades and loans are admin-restore only. Server-side backup
  files are admin-only too. A new table added to the restore must go through
  `owner()`/`rowId()`, or a crafted file can overwrite another user's row.
- A deck's status is a claim on cards, not just a label. `deckPriority.js`
  ranks them ready(1) > building(2) > idea(3) > retired(4), and a deck's cards
  are contested **only by decks at least as committed as it is**. Without this
  an EDHREC list left as an `idea` reported a sleeved `ready` deck as short of
  cards sitting in its own box. Equal statuses still contest each other — two
  ready decks over one copy is a real shortfall, which is why this is a
  priority order rather than a rule exempting ready decks. Retired sits below
  idea: out of rotation, so its cards read as available, though it still gets
  a readiness verdict of its own. Readiness (`deckReadinessService.js`) and
  shopping (`shoppingService.js`) share the rule and must stay in step —
  including `decksHoldingCards`, which names the holders behind the count and
  would otherwise name a deck the count never included.
- A scanned price is two claims, and both can be wrong in the same direction.
  The scanner's `COALESCE(normal, foil)` covers 10,972 of 112,815 printings
  that have no normal price — and those are the showcase and serialised ones,
  so the substituted figure is the most inflated available. It therefore
  travels with a `priceType`, and the UI marks a foil-derived figure. Separately,
  where the art matched several printings of one card (`printingsOfBest > 1`)
  there is no single price to quote: `fuseScanResult` reports a `priceRange`
  across them and the live panel shows the span, banding on the low end. Both
  came out of one scan — Flusterstorm from an SOA precon priced at $208.59, the
  foil-only SOA 148, when the card in hand was SOA 18 at $9.78.
- Prices refresh daily, on their own cron, separately from the weekly MTGJSON
  sync (`runPriceSync` / `PRICE_SYNC_START` in `src/services/syncService.js`,
  `PRICES_ONLY=true` in `scripts/import-mtgjson.js`). It is safe to run without
  a maintenance notice precisely because it touches nothing but `prices`, which
  key on `printing_uuid` — the moment it clears or rebuilds anything else that
  stops being true. It skips itself while a full sync is running or pending.
  The prune of rows the feed no longer carries is scoped to **the providers
  that run actually saw**: on the day it was written AllPricesToday carried
  tcgplayer and cardkingdom and no cardmarket at all, and an unscoped prune
  deleted 158,000 cardmarket prices because MTGJSON's file was short a provider
  that morning.
- ntfy push settings (`NTFY_URL`/`NTFY_TOPIC`/`NTFY_TOKEN`) and the price-check
  cron are set in Settings and stored in `app-settings.json`
  (`settingsService.js`); the env vars are only the fallback for a blank field,
  so changing them no longer needs a container recreate once Settings has a
  value — and an env change does nothing while Settings does. Every send goes
  through `post` in `notificationService.js`, which reports `{ sent }`; a price
  watch only starts its 24-hour quiet period when something actually went out.
  The token is never returned to the browser (`hasNtfyToken` instead).
- Deployment is Docker on Unraid. Env var changes require recreating the
  container, not just restarting the app or reloading the page.
- Removing selected cards from the inventory page goes through
  `removeCardsFromCollection` (`POST /api/inventory/remove-cards`), which
  requires `confirm: "CONFIRM"` server-side and stamps one `batchId` on every
  row it deletes. The way back is the audit page: tick removals (or "Select
  whole batch", which filters on `detail.batchId`) and "Copy as import list"
  builds Moxfield lines via `src/shared/auditRecovery.js` for Bulk Add. Trade
  removals are excluded on purpose — re-adding them would double-count a card
  the partner now holds. `test/integration/removeAndRecover.test.js` pins the
  round trip, foils included.
- A loan (`card_loans`, `src/services/loanService.js`) moves possession, never
  ownership: the lender's `owned_printings` row is not touched, so the card
  stays in their collection and the household total is unchanged. While a
  loan is `active` or `return_requested`, `loanNetSql` in `loanHoldings.js`
  adds the copy to the borrower's held count and removes it from the
  lender's — readiness and shopping both wrap their owned count in it, and
  any new "can this deck be played" count must too. A lent copy is also not
  tradeable (`tradeableCopies` in `tradeService.js`). The printing is held by
  `printing_uuid` with no FK, same reason as `audit_log`, so the MTGJSON
  import needs no backup/restore for it; `backupService` does carry it. Only
  the borrower sees which of their decks list a borrowed card — the lender
  never does, per the partner-browse rule above. Returning a loan writes
  `deck_card_disruptions` rows for the borrower (with `loan_id` set, not
  `trade_id`), charged only for the real card-level shortfall and never more
  than the loan's quantity — the same acknowledge-to-resolve flow as trades.
  On the lender's inventory, live loans show as `total_lent_out` / `lent_to`
  and come off `available`; `availability: 'lent_out'` filters to them.
  `browsePartnerInventory` and the collection share strip both fields.
- Borrowed cards show in the deck builder's "From Inventory" panel
  (`borrowed` / `borrowedFrom` in `AVAILABILITY_CTE`) and count toward `free`,
  but never toward `owned`; `getSellableInventory` takes them back off, since
  they are not the borrower's to sell. The deck dot's `removeOne` with no owned
  copy does nothing — it used to fall through to the add and duplicate the
  lender's card — and a grey press on a borrowed card asks first.
- The card popup's "Other Collections" (`getOtherOwners` in `loanService.js`,
  returned as `otherOwners` by `/api/cards/:id/ownership-usage`) shows who else
  holds a card. Its `available` is owned minus lent out minus in real decks,
  like the Inventory page. That is a deliberate, owner-chosen exception to the
  partner-browse rule, limited to the number: the response and the UI never
  say a deck is the reason, or which deck. Loan and trade requests are still
  checked against owned minus lent. It does not say who has a lent copy either.
- The in-browser card scanner is gone — the Android companion app
  (`deck-lotus-android`) replaced it. The **server** half stays and is not
  dead code: the phone calls `POST /api/scan/resolve`, `/api/scan/shortfall`
  and `/api/scan/commit`, plus `/api/inventory/bulk-add`, and its bundled
  `card-hashes.bin` / `card-identities.db` are built here by
  `scripts/build-card-hashes.mjs`, `pack-card-hashes.mjs` and
  `build_android_db.mjs`. `GET /api/scan/resolve`, `/hash-index`,
  `/identity` and `POST /api/scan/printings` were only ever called by the
  browser scanner; they are wired into the hash-index refresh in
  `syncService.js`, so removing them is a separate, deliberate job. The
  `scan` audit source label is kept so historical rows still read correctly.
- The analytics page (`src/services/analyticsService.js`, `/api/analytics/*`)
  takes a scope of user ids decided by `resolveScope` in
  `src/routes/analytics.js`: a regular user always gets their own, whatever
  the query says; an admin may pass `userIds` for another user or a household
  combined. In a combined scope a trade or loan between two members never left
  the group, so it is not counted as cards in, out or lent out — it shows as
  `withinGroup`. A new analytics query must take the scope, not a single id. Its activity timeline reads `audit_log`, not
  `owned_printings.created_at` — the audit log is the only record of removals,
  and until this feature `import-mtgjson.js` reset `created_at` to sync day on
  every restore. Value history lives in `collection_value_snapshots`, one row
  per user per day, written by `recordValueSnapshots` at the end of
  `runPriceSync` because prices keep no history of their own. It holds no
  printing or card id, so the import never touches it; `backupService`
  carries it. Charts take colours from `token()`/`tokenRgba()` and rebuild on
  `theme:changed` — Chart.js paints to a canvas, where `var()` is not a colour.
  Deck use (`getDeckUse`) splits copies exactly as the Inventory page's
  `available` does (owned − in decks − lent out) and leaves basic lands out;
  if one changes, change the other, or the two pages disagree about what is
  idle. Trade and loan stats count from the caller's side only — totals, never
  the partner's cards or decks.
- Price history (`price_history`, migration 044) is recorded by
  `recordPriceHistory` after each daily price refresh, for **owned printings
  only** (anyone's, both finishes, TCGplayer) — tracking every printing would
  be ~300k rows a day for cards nobody holds. So a printing's history starts
  the day someone adds it, and "biggest movers" can only ever speak about held
  cards. Keyed by `printing_uuid` with no FK (the weekly import clears
  `printings`), pruned past `PRICE_HISTORY_DAYS`. It is market data, not user
  data, so `backupService` deliberately does not carry it. Movers are priced
  the way `OWNED_COPY_PRICE` prices a copy — foil falls back to normal — and
  compared against the same price type on the baseline day.
- Card condition (TCGplayer scale: NM/LP/MP/HP/DMG, `src/shared/conditions.js`)
  is **optional** and part of `owned_printings`' key (migration 045):
  `UNIQUE(user_id, printing_id, is_foil, condition)`, with `''` meaning "not
  recorded" (NOT NULL, because SQLite lets NULLs duplicate under UNIQUE).
  `setOwnedPrintingQuantity` has two modes: pass `context.condition` (even
  `''`) to set that one row; omit it and the quantity is the *total* across
  conditions — growth lands unrecorded, shrinkage comes out in
  `REMOVAL_ORDER` (unrecorded, then DMG→NM). Every pre-condition caller uses
  the second mode, which is what keeps them behaving as before. A new query
  that reads one `(printing, is_foil)` quantity must `SUM`, or it silently
  reads one condition's row. Trades carry the grade across: `takeOwnedCopies`
  reports which conditions left, and the receiver gets exactly those. Backup
  and the MTGJSON restore carry `condition`.
- Sealed product (migration 046, `sealedService.js`, `/api/sealed`):
  `sealed_products` is MTGJSON's catalog, rebuilt every sync like `printings`,
  so `owned_sealed.sealed_uuid` has no FK and may be NULL (a box the catalog
  doesn't know is still owned). Lots, not products: two boxes at different
  costs are two rows. Value = override → live price (`sealed_prices`, filled
  from AllPricesToday when it carries the uuid; separate from `prices`, which
  has an FK to printings) → the import's dated reference price. Unlinked lots
  are re-matched on read (`linkUnmatched`), so an import made before the
  catalog existed links itself after the next sync. Matching
  (`src/shared/sealedMatch.js`) requires the product-kind tokens to agree
  exactly — a Draft box never matches a Set box. `backupService` carries
  `owned_sealed`.
- CardCastle imports: singles via `POST /api/inventory/import-cardcastle`
  (`cardCastleImport.js`, resolves Scryfall id → set name + number → name,
  then goes through `bulkAddToInventory` with one batchId), sealed via
  `POST /api/sealed/import`. Both accept the raw CSV (`src/shared/csv.js`).
- Condition travels in card lists as an asterisked marker — `*NM*`, `*LP*`,
  `*MP*`, `*HP*`, `*DMG*` — parsed anywhere on the line by `parseCardLine`,
  like `*F*`. The precise inventory export writes it, so an export pasted into
  Bulk Add restores conditions; asterisks keep it from being read as a
  `[SET]` or `(SET)`. The simple export is summed per card and finish and
  deliberately carries none. Inventory and export both take a `condition`
  filter: `all`, `unrecorded` (the `''` rows) or a code.
- Regrading goes through `changeOwnedCondition` in `cardService.js`, which
  takes an optional `context.quantity` to move only some of a row's copies
  (the card page asks "how many?" when a row holds more than one). The
  Inventory page's "Set Condition" (`setConditionForCards`,
  `POST /api/inventory/set-condition`) runs it per row under one `batchId`
  with source `bulk_condition`, and by default touches **only unrecorded
  copies** — marking a new collection Near Mint must never undo grading done
  by hand. `overwrite` is the explicit opt-out.
  Bulk Add's "Update condition only" (`regradeFromList`,
  `POST /api/inventory/regrade-list`) regrades from a pasted list and never
  adds: copies already at the line's condition count first (so a repeat
  paste is a no-op), then unrecorded ones, then — only with `includeGraded`
  — graded ones worst first. Lines are planned against a running tally so
  two lines cannot claim one copy; a bare name may land on any owned
  printing, most-held first. The UI always dry-runs and confirms first.
- A deck's plan (`decks.plan`, migration 047, `src/services/deckPlanService.js`)
  is one JSON column: `{ themeKey, secondaryThemeKey, secondaryShare, keep }`.
  Kept cards are stored by **name**, never `card_id`, for the backup rule
  above; the revise page ticks whichever of them the deck still lists. The
  plan pre-fills the revise page once per deck pick and is the default for
  "Fits this deck" (`deckFitThemes`) — an explicitly picked theme always
  overrides it. A plan with no theme and no kept cards is stored as NULL, so
  "has a plan" means somebody chose something. `backupService` carries it.
- The generator's mana base (`buildManaBase`) caps lands that enter tapped
  early at `MAX_SLOW_LANDS` (1, or 2 in Commander); kept lands count against
  it but are never refused. `entersTapped` in `cardRoleService.js` sorts land
  wording into `always` / `early` (slow lands, tapped fetches — both capped)
  and `conditional` (shocks, check lands, fast lands — not capped). Lands are
  scored on colours the deck wants, theme fit, and tapped-ness; a land making
  no wanted colour gets in only by serving the theme. `landProduces` reads
  every symbol in an "Add …" clause (duals), fetches as what they find, and
  treats strings-attached rainbow mana — commander-identity outside
  Commander, "spend this mana only", "could produce", paid filters — as no
  colour at all.
- Adding cards answers with their price: quick add returns `card` and
  `bulkAddToInventory` returns `cards`, both from `describeAddedPrinting`
  (priced like `OWNED_COPY_PRICE`; `price` is null, not 0, when unpriced).
  The page colours them with `src/shared/priceBands.js`, which mirrors the
  Android app's `PriceBand` thresholds — change one, change the other. The
  `--price-band-*` tokens are locked across themes like rarity. On the
  Inventory page, collection search is the primary field and quick add sits
  behind the "Add cards" button (key `A`) on purpose: an always-open add box
  in that spot got typed searches into it and added cards by accident.
  The deck builder follows the same rule: "From Inventory" is the primary
  control, and the any-card search sits behind an "Any card" button with a
  label saying it is not from the collection. That search adds a card's
  *first* printing, usually one nobody owns, so an always-open box filled
  decks with cards that then had to be bought.
- Mimic (`src/services/deckMimicService.js`, `POST /api/decks/generate/mimic`,
  the deck builder's "Mimic" button) rebuilds an existing deck — usually an
  imported list — card by card from the collection: owned copies first, then a
  stand-in scored on shared role predicates, theme enabler/payoff sides, card
  type, keywords, creature type, size and mana value, assigned globally like
  `pairSwaps`. A stand-in sharing no role or theme is labelled `loose`, not
  passed off as a match. The commander is never substituted. It writes nothing;
  saving goes through `acceptProposal`, so the copy is a new `idea` and the
  original is untouched. The core is pure, like the generator.
- The pull list ("Pull cards" in the deck builder, `pullListService.js`,
  `/api/decks/:id/pull-list`) is a checklist for taking a deck out of physical
  storage, grouped by `groupPullRows` in `src/shared/pullLayout.js` the way the
  shelves are arranged: section (printed colour — not identity — then
  Multicolour, Colourless, Lands) → rarity → type, where the type split applies
  only to the rarities each section lists in `users.pull_layout`. Default:
  mono-colour and colourless split commons, Multicolour splits uncommons.
  Creature wins the type, so an Artifact Creature files under Creature. Ticks
  live in `deck_pull_progress`, keyed by `printing_uuid` with no FK (same
  reason as `audit_log`) and change nothing in the deck or the collection.
  `backupService` carries both. The generator's own in-memory checklist is for
  unsaved proposals and is separate.
- Commander brackets (`src/shared/commanderBrackets.js`, import-free) report
  a **floor**, not a rating: the lowest bracket the card list allows, from
  Game Changers (`cards.is_game_changer`, migration 049, filled from MTGJSON's
  `isGameChanger` by the import), mass land denial and extra turns. A deck
  that trips nothing reads "Bracket 1–2" because those differ by intent.
  Interpretations follow the Red String write-up: blanket spell taxes count as
  MLD, 1–2 extra turns is bracket 2, 3 is bracket 3, more is chaining, and a
  short named list of chaining cards is bracket 4 alone. The text filters were
  swept over every Commander-legal card; the near-misses that sweep found are
  pinned in `test/commanderBrackets.test.js` — re-run the sweep before
  loosening a pattern. `computeBracket` already takes a `combos` input for the
  Commander Spellbook step (late = 8+ mana). `getDeck` reports
  `gameChangersKnown: false` until a sync has filled the column, so an
  unsynced install does not show a clean bill.
- Bracket combos come from Commander Spellbook's `find-my-combos`, per deck
  and on demand (`src/services/comboService.js`), not from their bulk export
  (~700 MB). `deck_combo_cache` (migration 050) holds the filtered answer
  keyed by a hash of the played card names; it is a cache, so backupService
  does not carry it. Reading a deck never calls out: `getDeck` folds in
  whatever is cached and reports `combosStatus` (`current`/`stale`/`none`),
  and the deck page POSTs `/api/decks/:id/combos` when it is not current. The
  in-place refresh after adding cards deliberately does not look up — that
  would be a request per click. `src/shared/comboFilter.js` keeps two-card,
  template-free combos with a decisive result; total mana is Spellbook's
  `manaValueNeeded` plus the mana value of pieces that must start on the
  battlefield, which it leaves out. `SPELLBOOK_URL` overrides the endpoint.
- The power score (`src/shared/powerScore.js`, `powerScoreService.js`)
  follows Red String: per-card Impact = price rating + popularity rating
  (lowest USD price across printings, TCGplayer/Card Kingdom, normal then
  foil; `edhrec_rank`), basics ignored, scaled by an Efficiency built from
  average mana value and the 65% tipping point, then mapped through their
  power curve. The three curves are read off their charts; `EFFICIENCY`,
  `SCORE_SCALE` and `BRACKET_FROM_POWER` are ours, tuned with
  `node scripts/power-score-report.mjs [db]` against the stored precons
  (modern median ≈ 5–6, i.e. bracket 2) and a reference cEDH list (10). Re-run
  that report after touching any of them. The report goes through the same
  service as the page, so they cannot price a card differently. The score
  only ever **raises** the recommended bracket above the rule-based floor,
  never lowers it, and it says nothing about 1 vs 2.
- The EDHREC lookup (`src/services/edhrecService.js`, `/api/edhrec`, the
  "EDHREC" page) reads the undocumented JSON EDHREC's own site loads
  (`json.edhrec.com/pages/commanders/<slug>.json`; `EDHREC_URL` overrides).
  There is no official API, so parsing lives in the import-free
  `src/shared/edhrecPage.js` and is defensive. Pages are cached a day per slug
  in `edhrec_cache` (migration 051) by card **name** — a cache, not user data,
  so backupService does not carry it — and a stale copy is served when EDHREC
  is unreachable. Ownership is counted like the Inventory page (available =
  owned − in decks − lent out) and basic lands count as had. The Collection
  column also names other owners (`otherOwners`, from `getOtherOwners`) when
  the caller has no free copy; their count is `getOtherOwners`' (deck copies
  taken off), and it does not change what goes to the shopping list.
  A badge with a copy to spare opens `client/src/utils/askOwner.js`, which
  sends a keep, borrow or trade request for that one printing.
  "New idea deck"
  imports the picks with the commander on top and sets status `idea`, so it
  never contests a real deck's cards.
- Local store prices (Shopping page, `client/src/components/localStores.js`,
  `/api/local-stores`) compare TCGplayer Pro storefronts with each other and
  with the online price. The stores' APIs return 403 to anything that is not
  a browser on their own site, and the decision was **not** to work around
  that: the server never contacts a store. The lookup runs in the user's own
  browser on the store's own page, one request a second, never touching a
  cart. The normal path is the MV3 extension in `src/extension` (downloaded
  from `/api/local-stores/extension.zip`, built by `extensionPackage.js`):
  the user connects their Deck Lotus origin in its popup, which registers
  `bridge.js` there; "Check prices" posts to the bridge, and `sw.js` opens
  each store in a background tab and runs `lookup.js` in it. `lookup.js` is
  **generated** into the zip by `buildExtensionLookup` — MV3 forbids remote
  code, so the lookup ships inside the extension, and editing the extension
  folder's copy is not possible (there is none). The fallback is a console
  script (`buildLookupScript`) the user pastes and whose JSON they paste
  back. Both serialise the lookup functions' source, so those functions may
  reference only each other — keep `localShop.js` import-free and build both
  server-side, where nothing is minified. Bump `manifest.json`'s version
  whenever the lookup changes, since an installed extension does not update
  itself. Firefox gets the same files from `/extension-firefox.zip`: the
  manifest is rewritten at download (`background.scripts` instead of a
  service worker, and the gecko id `store-prices@deck-lotus`, which must
  never change or Firefox sees a new add-on). Release Firefox installs only
  Mozilla-signed add-ons, so the user signs it themselves as an unlisted
  add-on on addons.mozilla.org; `npx web-ext lint` on the unzipped build is
  the check that it will pass. Three Firefox differences shape the code:
  host permissions are not granted at install (connect asks for
  tcgplayerpro.com too), the popup closes when a permission prompt opens (so
  `sw.js` finishes connecting on `permissions.onAdded`), and a content
  script's own `fetch` is not the page's (`lookup.js` uses `content.fetch`). `importResult` files it under the store whose
  `base_url` matches the result's `origin`, never a store picked in the UI.
  One snapshot per store in `local_store_quotes`, keyed by card name; stores
  are backed up, quotes are not. The split plan chooses per copy without
  shipping, then the online remainder goes to the Mana Pool optimizer for the
  real total. A store copy up to `localPremium` dearer than online (per
  browser, default $0.25) still goes to the store, to save shipping.
  The one exception to "never touching a cart": each store's "Buy at" list
  lets the user tick copies, and **only that button** sends a `cart` message
  to the extension, which runs `addCartItems` (same generated `lookup.js`, not
  in the console script) in a store tab and leaves the cart open. It never
  checks out. The store's `POST /api/cart/items` takes
  `{ skuId, storePriceCustomId, condition, quantity }` where `condition` is
  the SKU's exact `conditionName` and `quantity` is the line's new **total**,
  so the cart is read first and added to. Found by reading the storefront's
  `storefronts-app.tcgplayer.com/app.js`; undocumented, so if carts stop
  filling, look there. Unlike lookups it sends the store's cookies.
- Local stores are the household's (migration 053): one `local_stores` row
  per `base_url` (UNIQUE), `created_by` only crediting who added it (SET NULL
  on user delete, so a member leaving does not take the store from everyone).
  Each user's say is `local_store_prefs` — `hidden` (off their view) and
  `checking` (in price checks and comparisons); no row means visible and
  checked. "Remove" hides for the caller only, and the row is deleted once
  no user still sees it. Quotes are per user, `(store_id, user_id)`, because
  a lookup prices that user's list. Anyone may rename or re-address a store,
  and a new address clears everyone's quotes there. Backup carries each
  user's view (store by address plus their prefs) and restores by
  `base_url`.
- Firefox keeps only Mozilla-signed add-ons, so the store-price extension's
  signed build lives in `src/extension-signed/` as
  `deck-lotus-store-prices-<version>.xpi` and is served at
  `/api/local-stores/extension.xpi` (newest version wins). Bumping the
  version in `src/extension/manifest.json` means signing the new zip on
  addons.mozilla.org ("On your own") and dropping the new `.xpi` there;
  until then Firefox users get the older signed one.
- Local test environment: start it with the `test-env` entry in
  `.claude/launch.json` (`npm run test:env`, `scripts/test-env.mjs`), log in
  as `admin` / `test`. Two pitfalls, both hit more than once:
  - `src/utils/jwt.js` exits at startup unless `JWT_SECRET` is at least 32
    characters and not a published default. `test-env.mjs` sets its own
    fixed secret for this; if the server dies with "FATAL: JWT_SECRET must
    be set…", that string has fallen under the rule again — lengthen it
    there rather than adding a `.env` or exporting one by hand.
  - The script pins the port to `TEST_PORT` (default 3100). If the preview
    tool reports a different port because 3100 looked busy, the server is
    still on 3100 — check `preview_logs` and navigate the tab to
    `http://localhost:3100`.
  It serves `client/dist`, so run `npx vite build` in `client/` first or
  the browser shows the previous build.
- Readiness also checks deck size. A deck whose mainboard (commander and
  basic lands included, counted as `checkFormatRules` counts it) is under its
  format's `minDeck`, or off an `exactDeck`, is `incomplete` — ranked above
  `needs_buying` — however many of its listed cards are owned and free; the
  label reads "63 / 100 cards". Sizes come from `FORMAT_RULES` in
  `formatRulesService.js`, so a format with no size rule (or none set) is
  judged on cards alone. Test fixtures that build a handful of cards to test
  claims use `'casual'` for that reason.
- EDHREC "Add to deck" (`addCardsToDeck` in `edhrecService.js`,
  `POST /api/edhrec/deck/:id/cards`) adds picks to an existing deck, one
  copy each to the mainboard. A card the deck already lists (main or side,
  any printing) is skipped, not doubled — EDHREC is Commander. Owned cards
  go in at the printing the user holds most of, finish included, so they
  read as owned; others at `cheapestPrintingOf`. Audit source `edhrec`,
  one `batchId` per addition.
- A card list line with no set code names a card, not a printing. Deck
  import, the shopping list, Browse Cards "want" and EDHREC all resolve it
  with `cheapestPrintingOf` (`src/services/cheapestPrinting.js`): English
  and non-★ first whatever the price, then real printings ahead of
  memorabilia, then cheapest TCGplayer normal price. `findCard`'s own answer
  to a bare name is whichever row comes first — often a showcase or Japanese
  printing — and the deck's value is priced off whatever is stored. A line
  that names its set keeps exactly what it asked for.
- Mana Pool optimizer quotes are meant to match its checkout. A line with
  no condition is quoted at `DEFAULT_MIN_CONDITION` ('lp' → NM and LP, the
  checkout's own default); `toConditionIds` returns a condition *and
  better* — it once returned the condition and worse, which priced in
  Damaged copies. `withSinglesFee` adds the 4.2% buyer singles fee to the
  totals whenever the answer has no `buyer_fee_cents` (`fee_estimated`
  says so). On Compare, cards Mana Pool cannot stock are added at
  TCGplayer market so the figure covers the whole list.
- A price watch stores the conditions it accepts as a list (`nm,lp`), but Mana
  Pool's `/prices/singles` publishes only three prices: NM, LP or better, and
  overall cheapest. `src/shared/watchConditions.js` therefore accepts only NM,
  NM + LP, or all five, and refuses other sets rather than quoting a copy the
  user did not tick. An unlisted tier is unpriced, never filled from a worse
  copy. Old single values still in the column or a backup are read as those sets.
- Proxy decks (`decks.is_proxy`, migration 054) are whole decks of proxies,
  played as themed pre-cons and never mixed with real cards — so the flag is
  per deck, not per card. Their cards never enter `owned_printings`, so they
  cannot reach collection counts or value; what the flag adds is that a proxy
  deck **claims nothing** from the real collection. Every "copies in decks"
  count filters `d.is_proxy = 0`: inventory `in_decks`/`available`, readiness
  `ELSEWHERE_TOTAL`, shopping (never shopped for, never a holder), the
  generator pool, analytics deck use, EDHREC ownership, trade and loan-return
  disruptions, and the pull list's "in another deck". A new query of that
  kind needs the filter too. Its own readiness treats it as holding exactly
  what it lists (`claimRows`), so it reads ready on cards and is judged on
  size alone. Imported as proxy, a deck lands `ready` rather than `idea`,
  since it contests nothing. Brackets, power, combos and legality ignore the
  flag — a proxy plays as the real card. `backupService` carries it;
  `test/integration/proxyDecks.test.js` pins the claim rules.
- Wishlists (migration 055, `wishlistService.js`, `/api/wishlists`, the
  Wishlists page under Market) hold cards nobody is ready to buy. They are
  **not a need**: nothing in readiness, deck shortfalls, `quantityNeeded` or
  the wanted list reads them. They reach Shopping only two ways — "Price
  this list" (`getShoppingList`/`getBulkBinList` with `wishlistId`, which
  replaces the wanted half and mixes in no decks; the page's `flow.source`
  is `'wishlist'` and its row edits go to `/api/wishlists/items`), and
  "Move to wanted list" (`moveToWanted`, one transaction, `keep` to leave a
  copy). Several named lists rather than tags, because the unit you price
  is a group; a card may sit on more than one list. `wishlist_items` key on
  `(wishlist_id, printing_id, is_foil)` and cascade with `printings`, so
  `import-mtgjson.js` backs them up and restores them by uuid onto the same
  `wishlist_id` (the lists hang off users and survive). `backupService`
  carries both tables, items re-pointed through `wishlistIdMap` on a scoped
  restore. Hearts on Browse Cards and EDHREC go through
  `client/src/utils/wishlistPicker.js`.
- Mana Pool prices sit beside MTGJSON's in `prices` as a second opinion
  (`src/services/manaPoolPrices.js`), refreshed after them by both the daily
  price run and the weekly import; a failed feed is logged, never fatal. Their
  types are `nm_*`, `lp_*` and `market_*` (`normal`/`foil`), **never a bare
  `normal` or `foil`**, so a query that forgets its provider cannot pick one
  up. Still name the provider: `prices` also holds Cardmarket's euros, which
  deck totals once added as dollars. TCGplayer market stays the headline value
  everywhere; the comparison rule (`src/shared/priceCompare.js`) uses Mana
  Pool's cheapest Near Mint, its market figure only when no NM is listed, and
  flags 1.5x *and* $1 apart. MTGJSON's own `manapool` price is ignored: it is
  the cheapest copy in any condition. Etched prices fill `foil` only where
  there is no foil price. `collection_value_snapshots.manapool_value` and
  `manapool_tcg_value` (migration 056) cover only copies both sites price;
  the chart adds the rest at TCGplayer, and NULL means not recorded, not 0.
- Card hover previews live in `client/src/utils/cardPreview.js` (deck builder
  and EDHREC). Never gate hover on `maxTouchPoints` or `ontouchstart`: a
  Windows PC with a touchscreen or pen reports touch points while used with a
  mouse, and that check silently hid the preview there. Decide per event from
  `pointerType` (`isHoverPointer`).
- The deck stats' Card Types rows (`src/shared/typeBreakdown.js`, drawn by
  `client/src/components/typeBreakdown.js` on the deck and shared-deck pages)
  are counted from the cards on the page, not from `/api/decks/:id/stats`, and
  group by the deck list's own order so the two agree. `actualManaValue` there
  is the one mana-value rule for the stats panel and its filters.
- EDHREC "Compare with deck" is worked out in the page (`compareWith` in
  `client/src/components/edhrec.js`) by card id from the ordinary deck
  endpoint, so any printing counts. Main and sideboard are "In deck", matching
  what "Add to deck" skips; maybeboard is marked separately and still counts
  as not in it.
- The Collection page's language filter offers only languages owned:
  `getOwnedLanguages` travels with `getInventoryStats`, so it follows every
  add, removal and admin user switch. Language belongs to the **printing**
  (`printings.language`, MTGJSON's name for it; the old `'en'` default reads
  as English through `PRINTING_LANGUAGE`). Nothing records the language of an
  owned copy, so a German copy of a card MTGJSON lists only in English counts
  as English.
