import api from '../services/api.js';
import { pickWishlist } from '../utils/wishlistPicker.js';
import { CONDITIONS, conditionLabel } from '../../../src/shared/conditions.js';
import { showLoading, hideLoading, formatMana, formatOracleText, debounce, showModal, hideModal, showToast } from '../utils/ui.js';
import { toggleOwnership, ownershipToggleAttrs, paintOwnershipToggle } from '../utils/ownershipToggle.js';
import { commanderFormats } from '../../../src/shared/commanderFormats.js';
import { comparePrices, manaPoolReference } from '../../../src/shared/priceCompare.js';
import { formatPriceDate, isPriceDateStale } from '../utils/priceDates.js';
import { zoomButton } from '../utils/cardZoom.js';

let currentPage = 1;
let totalPages = 1;
// Same switch as the Inventory page's, remembered separately: someone may want
// endless scroll for browsing and a pager for their own collection.
let endlessScroll = readEndlessPref();
let loadingMore = false;
// Set while the first page of a fresh list is on its way. A scroll in that
// window must not ask for "page 2" of the list being replaced.
let loadingFresh = false;
let loadSeq = 0;
// Random order has to hold still between pages, or page 2 is a fresh shuffle
// that repeats some of page 1 and never shows others. A new seed is drawn
// whenever the list starts over.
let randomSeed = newSeed();

function newSeed() {
  return Math.floor(Math.random() * 1e6) + 1;
}

function readEndlessPref() {
  try { return localStorage.getItem('cardsEndlessScroll') === 'true'; } catch { return false; }
}
let currentFilters = {
  name: '',
  colors: [],
  type: 'all',
  rarities: [],
  sort: 'random',
  sets: [],
  subtypes: [],
  cmcMin: null,
  cmcMax: null,
  colorMode: 'includes',
  text: '',
  ability: '',
  commander: 'all',
  onlyOwned: false,
  // { code, name } while showing what the user lacks from one set — reached
  // from Set Completion on the Analytics page.
  missingFromSet: null
};
let allSets = [];
let allSubtypes = [];

export function setupCards() {
  const searchInput = document.getElementById('cards-browse-search');
  const clearBtn = document.getElementById('cards-browse-clear');
  const sortSelect = document.getElementById('filter-sort');
  const typeSelect = document.getElementById('filter-types');
  const rarityCheckboxes = document.querySelectorAll('#filter-rarity input[type="checkbox"]');
  const setsBtn = document.getElementById('filter-sets-btn');
  const subtypesBtn = document.getElementById('filter-subtypes-btn');
  const cmcMinInput = document.getElementById('filter-cmc-min');
  const cmcMaxInput = document.getElementById('filter-cmc-max');
  const colorCheckboxes = document.querySelectorAll('#filter-colors input[type="checkbox"]');
  const ownedCheckbox = document.getElementById('filter-owned');
  const prevBtn = document.getElementById('prev-page');
  const nextBtn = document.getElementById('next-page');

  // Load sets and subtypes for modals
  loadSets();
  loadSubtypes();

  // Setup filter modals
  setupSetFilterModal();
  setupSubtypeFilterModal();

  // Debounced search on name input
  const debouncedSearch = debounce(async (query) => {
    currentFilters.name = query;
    currentPage = 1;
    await loadCards();
  }, 300);

  searchInput.addEventListener('input', (e) => {
    debouncedSearch(e.target.value);
    // Show/hide clear button
    if (e.target.value) {
      clearBtn.classList.remove('hidden');
    } else {
      clearBtn.classList.add('hidden');
    }
  });

  // Clear button handler
  clearBtn.addEventListener('click', () => {
    searchInput.value = '';
    clearBtn.classList.add('hidden');
    currentFilters.name = '';
    currentPage = 1;
    loadCards();
  });

  // Sort change
  sortSelect.addEventListener('change', async () => {
    currentFilters.sort = sortSelect.value;
    currentPage = 1;
    await loadCards();
  });

  // Type filter change
  typeSelect.addEventListener('change', async () => {
    currentFilters.type = typeSelect.value;
    currentPage = 1;
    await loadCards();
  });

  // Rarity filter changes
  rarityCheckboxes.forEach(checkbox => {
    checkbox.addEventListener('change', async () => {
      currentFilters.rarities = Array.from(rarityCheckboxes)
        .filter(cb => cb.checked)
        .map(cb => cb.value);
      // Update visual state
      checkbox.closest('label').querySelector('.rarity-checkbox-box').style.border =
        checkbox.checked ? '2px solid var(--primary)' : '2px solid transparent';
      currentPage = 1;
      await loadCards();
    });
  });

  // The card-level filters Inventory also has — same values, same server rules.
  document.getElementById('filter-color-mode')?.addEventListener('change', (e) => {
    currentFilters.colorMode = e.target.value;
    // The mode means nothing until a colour is picked; no reload to show it.
    if (currentFilters.colors.length === 0) return;
    currentPage = 1;
    loadCards();
  });

  const debouncedText = debounce(() => {
    currentPage = 1;
    loadCards();
  }, 400);
  document.getElementById('filter-text')?.addEventListener('input', (e) => {
    currentFilters.text = e.target.value;
    debouncedText();
  });

  document.getElementById('filter-ability')?.addEventListener('change', (e) => {
    currentFilters.ability = e.target.value;
    currentPage = 1;
    loadCards();
  });

  document.getElementById('filter-commander')?.addEventListener('change', (e) => {
    currentFilters.commander = e.target.value;
    currentPage = 1;
    loadCards();
  });

  // CMC filters
  const debouncedCMC = debounce(async () => {
    currentFilters.cmcMin = cmcMinInput.value ? parseInt(cmcMinInput.value) : null;
    currentFilters.cmcMax = cmcMaxInput.value ? parseInt(cmcMaxInput.value) : null;
    currentPage = 1;
    await loadCards();
  }, 500);

  cmcMinInput.addEventListener('input', debouncedCMC);
  cmcMaxInput.addEventListener('input', debouncedCMC);

  // Set filter button - opens modal
  setsBtn.addEventListener('click', () => {
    document.getElementById('set-filter-modal').classList.remove('hidden');
  });

  // Subtype filter button - opens modal
  subtypesBtn.addEventListener('click', () => {
    document.getElementById('subtype-filter-modal').classList.remove('hidden');
  });

  // Color filter changes
  colorCheckboxes.forEach(checkbox => {
    checkbox.addEventListener('change', async () => {
      currentFilters.colors = Array.from(colorCheckboxes)
        .filter(cb => cb.checked)
        .map(cb => cb.value);
      currentPage = 1;
      await loadCards();
    });
  });

  // Owned filter change
  ownedCheckbox.addEventListener('change', async () => {
    currentFilters.onlyOwned = ownedCheckbox.checked;
    currentPage = 1;
    await loadCards();
  });

  setupEndlessScroll();

  // Pagination
  prevBtn.addEventListener('click', async () => {
    if (currentPage > 1) {
      currentPage--;
      await loadCards();
    }
  });

  nextBtn.addEventListener('click', async () => {
    currentPage++;
    await loadCards();
  });

  // Load cards when page is shown
  window.addEventListener('cards:missing-from-set', (e) => {
    currentFilters.missingFromSet = e.detail;
    currentFilters.sort = 'name';
    if (sortSelect) sortSelect.value = 'name';
    currentPage = 1;
  });

  document.getElementById('cards-missing-clear')?.addEventListener('click', () => {
    currentFilters.missingFromSet = null;
    currentPage = 1;
    loadCards();
  });

  window.addEventListener('page:cards', () => {
    loadCards();
    refreshWantSummary();
  });

  // The summary's link is not a .nav-link, so it asks for the page by event
  // the same way the avatar menu does.
  document.querySelector('.cards-want-summary-link')?.addEventListener('click', (e) => {
    e.preventDefault();
    window.dispatchEvent(new CustomEvent('navigate', { detail: { page: 'shopping' } }));
  });

  // Also check if we're already on the cards page
  if (!document.getElementById('cards-page').classList.contains('hidden')) {
    loadCards();
  }
}

/**
 * The running cost of the shopping list, shown while browsing.
 *
 * Deliberately priced the same way the Shopping page prices it — per copy
 * needed, from the merged payload — rather than from a local tally. Two
 * screens quoting different totals for the same list is the sort of thing
 * that stops anyone trusting either number.
 *
 * Asks for the wanted half only (no deckIds), because this bar is about what
 * browsing has added, not what the decks were already going to cost.
 */
async function refreshWantSummary() {
  const bar = document.getElementById('cards-want-summary');
  const text = document.getElementById('cards-want-summary-text');
  if (!bar || !text) return;

  try {
    const data = await api.getShoppingList([]);
    const cards = (data.sets || []).flatMap((set) => set.cards || []);

    if (cards.length === 0) {
      bar.classList.add('hidden');
      return;
    }

    const copies = cards.reduce((sum, c) => sum + (c.quantityNeeded || 1), 0);
    const estimate = cards.reduce(
      (sum, c) => sum + (c.price || 0) * (c.quantityNeeded || 1),
      0
    );

    // Cards with no price on file are named rather than silently treated as
    // free — an estimate that quietly omits three mythics is worse than one
    // that admits it is short.
    const unpriced = cards.filter((c) => !c.price).length;

    text.innerHTML =
      `<strong>${copies}</strong> card${copies === 1 ? '' : 's'} on your shopping list` +
      ` &middot; about <strong>$${estimate.toFixed(2)}</strong>` +
      (unpriced ? ` <span class="cards-want-unpriced">(${unpriced} with no price on file)</span>` : '');

    bar.classList.remove('hidden');
  } catch (error) {
    // A summary that cannot load is not worth interrupting browsing over.
    console.error('Failed to load shopping summary:', error);
    bar.classList.add('hidden');
  }
}

function setupSetFilterModal() {
  const modal = document.getElementById('set-filter-modal');
  const closeBtn = document.getElementById('set-filter-modal-close');
  const applyBtn = document.getElementById('apply-set-filter');
  const clearBtn = document.getElementById('clear-set-selection');
  const searchInput = document.getElementById('set-search-input');

  closeBtn.addEventListener('click', () => {
    modal.classList.add('hidden');
  });

  applyBtn.addEventListener('click', async () => {
    modal.classList.add('hidden');
    currentPage = 1;
    updateSetButtonText();
    await loadCards();
  });

  clearBtn.addEventListener('click', () => {
    currentFilters.sets = [];
    renderSetList(allSets);
    updateSetButtonText();
  });

  // Search sets
  const debouncedSetSearch = debounce((query) => {
    const filtered = allSets.filter(set =>
      set.name.toLowerCase().includes(query.toLowerCase()) ||
      set.code.toLowerCase().includes(query.toLowerCase())
    );
    renderSetList(filtered);
  }, 200);

  searchInput.addEventListener('input', (e) => {
    debouncedSetSearch(e.target.value);
  });

  // Close modal on outside click
  modal.addEventListener('click', (e) => {
    if (e.target === modal) {
      modal.classList.add('hidden');
    }
  });
}

function updateSetButtonText() {
  const btn = document.getElementById('selected-sets-count');
  if (currentFilters.sets.length === 0) {
    btn.textContent = 'All Sets';
  } else if (currentFilters.sets.length === 1) {
    const set = allSets.find(s => s.code === currentFilters.sets[0]);
    btn.textContent = set ? set.code.toUpperCase() : '1 Set';
  } else {
    btn.textContent = `${currentFilters.sets.length} Sets`;
  }
}

async function loadSets() {
  try {
    const result = await api.getSets();
    allSets = result.sets || [];
    renderSetList(allSets);
  } catch (error) {
    console.error('Failed to load sets:', error);
  }
}

function renderSetList(sets) {
  const setList = document.getElementById('set-list');
  if (sets.length === 0) {
    setList.innerHTML = '<div style="padding: 1rem; text-align: center; color: var(--text-secondary);">No sets found</div>';
    return;
  }

  setList.innerHTML = sets.map(set => {
    const isSelected = currentFilters.sets.includes(set.code);
    return `
      <div class="set-item ${isSelected ? 'selected' : ''}" data-set-code="${set.code}">
        <div class="set-checkbox"></div>
        <div class="set-info">
          <div class="set-name">${set.name}</div>
          <div class="set-code">${set.code}</div>
        </div>
      </div>
    `;
  }).join('');

  // Add click handlers
  setList.querySelectorAll('.set-item').forEach(item => {
    item.addEventListener('click', () => {
      const setCode = item.dataset.setCode;
      const index = currentFilters.sets.indexOf(setCode);

      if (index > -1) {
        // Remove from selection
        currentFilters.sets.splice(index, 1);
        item.classList.remove('selected');
      } else {
        // Add to selection
        currentFilters.sets.push(setCode);
        item.classList.add('selected');
      }
    });
  });
}

function setupSubtypeFilterModal() {
  const modal = document.getElementById('subtype-filter-modal');
  const closeBtn = document.getElementById('subtype-filter-modal-close');
  const applyBtn = document.getElementById('apply-subtype-filter');
  const clearBtn = document.getElementById('clear-subtype-selection');
  const searchInput = document.getElementById('subtype-search-input');

  closeBtn.addEventListener('click', () => {
    modal.classList.add('hidden');
  });

  applyBtn.addEventListener('click', async () => {
    modal.classList.add('hidden');
    currentPage = 1;
    updateSubtypeButtonText();
    await loadCards();
  });

  clearBtn.addEventListener('click', () => {
    currentFilters.subtypes = [];
    renderSubtypeList(allSubtypes);
    updateSubtypeButtonText();
  });

  // Search subtypes
  const debouncedSubtypeSearch = debounce((query) => {
    const filtered = allSubtypes.filter(subtype =>
      subtype.toLowerCase().includes(query.toLowerCase())
    );
    renderSubtypeList(filtered);
  }, 200);

  searchInput.addEventListener('input', (e) => {
    debouncedSubtypeSearch(e.target.value);
  });

  // Close modal on outside click
  modal.addEventListener('click', (e) => {
    if (e.target === modal) {
      modal.classList.add('hidden');
    }
  });
}

function updateSubtypeButtonText() {
  const btn = document.getElementById('selected-subtypes-count');
  if (currentFilters.subtypes.length === 0) {
    btn.textContent = 'All Subtypes';
  } else if (currentFilters.subtypes.length === 1) {
    btn.textContent = currentFilters.subtypes[0];
  } else {
    btn.textContent = `${currentFilters.subtypes.length} Subtypes`;
  }
}

async function loadSubtypes() {
  try {
    const result = await api.getSubtypes();
    allSubtypes = result.subtypes || [];
    renderSubtypeList(allSubtypes);
  } catch (error) {
    console.error('Failed to load subtypes:', error);
  }
}

function renderSubtypeList(subtypes) {
  const subtypeList = document.getElementById('subtype-list');
  if (subtypes.length === 0) {
    subtypeList.innerHTML = '<div style="padding: 1rem; text-align: center; color: var(--text-secondary);">No subtypes found</div>';
    return;
  }

  subtypeList.innerHTML = subtypes.map(subtype => {
    const isSelected = currentFilters.subtypes.includes(subtype);
    return `
      <div class="set-item ${isSelected ? 'selected' : ''}" data-subtype="${subtype}">
        <div class="set-checkbox"></div>
        <div class="set-info">
          <div class="set-name">${subtype}</div>
        </div>
      </div>
    `;
  }).join('');

  // Add click handlers
  subtypeList.querySelectorAll('.set-item').forEach(item => {
    item.addEventListener('click', () => {
      const subtype = item.dataset.subtype;
      const index = currentFilters.subtypes.indexOf(subtype);

      if (index > -1) {
        // Remove from selection
        currentFilters.subtypes.splice(index, 1);
        item.classList.remove('selected');
      } else {
        // Add to selection
        currentFilters.subtypes.push(subtype);
        item.classList.add('selected');
      }
    });
  });
}

async function loadCards({ append = false } = {}) {
  // Any load that is not "the next page" starts the list over.
  if (!append) randomSeed = newSeed();
  const seq = ++loadSeq;
  try {
    if (append) {
      loadingMore = true;
      updateScrollSentinel();
    } else {
      loadingFresh = true;
      showLoading();
    }

    const filters = {
      name: currentFilters.name && currentFilters.name.trim() ? currentFilters.name : undefined,
      colors: currentFilters.colors.length > 0 ? currentFilters.colors.join(',') : undefined,
      colorMode: currentFilters.colors.length > 0 && currentFilters.colorMode !== 'includes' ? currentFilters.colorMode : undefined,
      text: currentFilters.text.trim() || undefined,
      ability: currentFilters.ability || undefined,
      commander: currentFilters.commander !== 'all' ? currentFilters.commander : undefined,
      type: currentFilters.type !== 'all' ? currentFilters.type : undefined,
      rarities: currentFilters.rarities.length > 0 ? currentFilters.rarities.join(',') : undefined,
      sort: currentFilters.sort,
      seed: currentFilters.sort === 'random' ? randomSeed : undefined,
      sets: currentFilters.sets.length > 0 ? currentFilters.sets.join(',') : undefined,
      subtypes: currentFilters.subtypes.length > 0 ? currentFilters.subtypes.join(',') : undefined,
      cmcMin: currentFilters.cmcMin,
      cmcMax: currentFilters.cmcMax,
      onlyOwned: currentFilters.onlyOwned,
      missingFromSet: currentFilters.missingFromSet?.code,
      page: currentPage,
      limit: 50
    };

    // Remove undefined values
    Object.keys(filters).forEach(key => filters[key] === undefined && delete filters[key]);

    console.log('Frontend sending filters:', currentFilters);
    console.log('API filters after processing:', filters);

    const result = await api.browseCards(filters);
    // A filter change while a page was in flight makes that page stale.
    if (seq !== loadSeq) return;
    totalPages = result.totalPages || 1;
    renderCards(result.cards || [], { append });
    paintMissingBanner(result.total);
    updatePagination(result.page, result.totalPages, result.total);
  } catch (error) {
    if (append && seq === loadSeq) currentPage -= 1;
    console.error('Failed to load cards:', error);
  } finally {
    if (!append) hideLoading();
    if (append) loadingMore = false;
    if (!append && seq === loadSeq) loadingFresh = false;
    updateScrollSentinel();
    // A short page can leave the sentinel on screen, where the observer will
    // not fire again by itself.
    if (endlessScroll && seq === loadSeq) requestAnimationFrame(fillViewport);
  }
}

// Endless scroll, the same shape as the Inventory page's: a sentinel below
// the grid fetches the next page as it comes within sight.
function setupEndlessScroll() {
  const btn = document.getElementById('cards-endless-toggle');
  if (btn) {
    setEndlessScroll(endlessScroll, { reload: false });
    btn.addEventListener('click', () => setEndlessScroll(!endlessScroll));
  }

  const sentinel = document.getElementById('cards-scroll-sentinel');
  if (!sentinel || typeof IntersectionObserver === 'undefined') return;
  new IntersectionObserver((entries) => {
    if (entries.some((entry) => entry.isIntersecting)) loadNextPage();
  }, { rootMargin: '600px' }).observe(sentinel);
}

function fillViewport() {
  const sentinel = document.getElementById('cards-scroll-sentinel');
  if (!sentinel || sentinel.classList.contains('hidden')) return;
  if (sentinel.getBoundingClientRect().top <= window.innerHeight + 600) loadNextPage();
}

function loadNextPage() {
  if (!endlessScroll || loadingMore || loadingFresh || currentPage >= totalPages) return;
  if (document.getElementById('cards-page')?.classList.contains('hidden')) return;
  currentPage += 1;
  loadCards({ append: true });
}

function setEndlessScroll(next, { reload = true } = {}) {
  endlessScroll = next;
  try { localStorage.setItem('cardsEndlessScroll', String(next)); } catch { /* private window */ }

  const btn = document.getElementById('cards-endless-toggle');
  if (btn) {
    btn.classList.toggle('active', next);
    btn.setAttribute('aria-pressed', String(next));
    btn.title = next ? 'Endless scroll on' : 'Endless scroll off';
  }
  // A pager under an endless list says "Page 3 of 7" beneath seven pages.
  document.getElementById('pagination')?.classList.toggle('hidden', next);

  if (reload) {
    currentPage = 1;
    loadCards();
  } else {
    updateScrollSentinel();
  }
}

function updateScrollSentinel() {
  const sentinel = document.getElementById('cards-scroll-sentinel');
  if (!sentinel) return;
  sentinel.classList.toggle('hidden', !endlessScroll);
  if (!endlessScroll) return;
  if (loadingMore) {
    sentinel.innerHTML = '<i class="ph ph-circle-notch"></i> Loading more cards...';
  } else if (currentPage >= totalPages) {
    sentinel.innerHTML = currentPage > 1 ? "That's everything." : '';
  } else {
    sentinel.innerHTML = '';
  }
}

function paintMissingBanner(total) {
  const banner = document.getElementById('cards-missing-banner');
  if (!banner) return;
  const m = currentFilters.missingFromSet;
  banner.classList.toggle('hidden', !m);
  if (!m) return;
  document.getElementById('cards-missing-text').textContent =
    `Missing from ${m.name} (${m.code}): ${total} card${total === 1 ? '' : 's'}`;
}

function renderCards(cards, { append = false } = {}) {
  const grid = document.getElementById('cards-grid');

  if (cards.length === 0) {
    if (append) return;
    grid.innerHTML = '<div style="grid-column: 1 / -1; text-align: center; padding: 2rem; color: var(--text-secondary);">No cards found</div>';
    return;
  }

  // Tiles are built and wired in a detached holder, then moved into the grid,
  // so appending a page wires only its own tiles and never doubles a handler.
  const cardsGrid = document.createElement('div');
  cardsGrid.innerHTML = cards.map(card => `
    <div class="card-item" data-card-id="${card.id}" draggable="true" style="position: relative;">
      <!--
        The controls are not on the artwork at all. They used to overlay the
        top edge, which is where a Magic card prints its name and mana cost —
        the two things you actually read when skimming a grid.

        They live in a footer instead. Grid rows stretch every tile to the
        tallest in the row, so a card with a short type line leaves dead space
        at the bottom; that space is where these go. An auto top margin on the
        footer pins it to the bottom of the tile whatever the text above it
        does, so the buttons line up across a row instead of floating at the
        end of each card's own text.

        Two clusters, one per side: the collection actions stay together on the
        left and the list actions on the right.
      -->
      <div class="card-item-art">
        ${card.image_url ? `
          <img src="${card.large_image_url || card.image_url}"
               alt="${card.name}"
               data-fallback="${card.image_url}"
               class="card-image">
        ` : ''}
      </div>
      <div class="card-name" style="pointer-events: none;">${card.name}</div>
      <div class="card-mana" style="pointer-events: none;">${formatMana(card.mana_cost)}</div>
      <div class="card-type" style="pointer-events: none;">${card.type_line || ''}</div>
      <div class="card-cmc" style="pointer-events: none;">Mana Value: ${card.cmc || 0}</div>
      <div class="card-tile-footer">
        <div class="card-tile-actions card-tile-actions-left">
          <button class="ownership-toggle-btn ${card.is_owned ? 'owned' : ''}" ${ownershipToggleAttrs(card)} style="background: ${card.is_owned ? 'rgb(var(--success-rgb) / 0.9)' : 'rgb(var(--scrim-rgb) / 0.8)'};">
            <i class="ph${card.is_owned ? '-fill ph-check-circle' : ' ph-circle'}"></i>
          </button>
          <!--
            Shopping, as distinct from owning. The tick beside it says "I have
            this"; this says "I want this" and puts the card on the shopping
            list, where it gets priced alongside everything the decks need.
          -->
          <button class="want-btn" data-card-id="${card.id}" title="Add to shopping list">
            <i class="ph ph-bookmark-simple"></i>
          </button>
          <!-- Not ready to buy: a wishlist, which no shopping total counts. -->
          <button class="wish-btn" data-card-id="${card.id}" title="Add to a wishlist">
            <i class="ph ph-heart"></i>
          </button>
        </div>
        <div class="card-tile-actions card-tile-actions-right">
          ${zoomButton(card.large_image_url || card.image_url, card.name)}
          <button class="quick-add-btn" data-card-id="${card.id}" title="Add to a deck">+</button>
        </div>
      </div>
    </div>
  `).join('');

  // Add error handlers for images
  cardsGrid.querySelectorAll('.card-image').forEach(img => {
    img.addEventListener('error', function() {
      const fallback = this.dataset.fallback;
      if (fallback && this.src !== fallback) {
        this.src = fallback;
      } else {
        this.style.display = 'none';
      }
    });
  });

  // Add click handlers to show card details
  cardsGrid.querySelectorAll('.card-item').forEach(item => {
    item.addEventListener('click', async (e) => {
      if (e.target.closest('.quick-add-btn') || e.target.closest('.want-btn') || e.target.closest('.wish-btn')) return;
      const cardId = item.dataset.cardId;
      await showCardDetail(cardId);
    });
  });

  // Quick add handlers
  cardsGrid.querySelectorAll('.quick-add-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const cardId = btn.dataset.cardId;
      await showQuickAddMenu(cardId, btn);
    });
  });

  // Shopping list handlers. The server picks the cheapest printing — Browse
  // Cards works at card level and has no printing to send.
  cardsGrid.querySelectorAll('.want-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();

      try {
        const { added } = await api.addWantedCard({ cardId: parseInt(btn.dataset.cardId, 10) });

        // The button marks itself rather than reverting: adding twice is a
        // legitimate thing to do (two copies), so this is a confirmation, not
        // a toggle.
        btn.classList.add('wanted');
        btn.innerHTML = '<i class="ph ph-bookmark-simple-fill"></i>';
        showToast(`${added.name} added to your shopping list`, 'success', 1500);
        refreshWantSummary();
      } catch (error) {
        showToast('Could not add to the shopping list: ' + error.message, 'error');
      }
    });
  });

  // Wishlist handlers: pick a list, then add the card's cheapest printing.
  cardsGrid.querySelectorAll('.wish-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const list = await pickWishlist(btn);
      if (!list) return;
      try {
        const { added } = await api.addWishlistItem(list.id, { cardId: parseInt(btn.dataset.cardId, 10) });
        btn.classList.add('wished');
        btn.innerHTML = '<i class="ph ph-heart-fill"></i>';
        showToast(`${added.name} added to ${list.name}`, 'success', 1500);
      } catch (error) {
        showToast('Could not add to the wishlist: ' + error.message, 'error');
      }
    });
  });

  // Ownership toggle handlers
  cardsGrid.querySelectorAll('.ownership-toggle-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const cardId = btn.dataset.cardId;
      await toggleCardOwnership(cardId, btn);
    });
  });

  if (!append) grid.innerHTML = '';
  grid.append(...cardsGrid.children);

  // Setup drag and drop
  setupBrowseDragAndDrop();
}

async function toggleCardOwnership(cardId, buttonEl) {
  try {
    // Removing asks first, and the user may say no — in which case the button
    // is already showing the truth and must be left alone.
    const { owned, changed } = await toggleOwnership(cardId, buttonEl.dataset.cardName);
    if (changed) paintOwnershipToggle(buttonEl, owned);
  } catch (error) {
    showToast('Failed to update collection', 'error');
    console.error('Toggle ownership error:', error);
  }
}

function updatePagination(page, totalPages, total) {
  const pageInfo = document.getElementById('page-info');
  const prevBtn = document.getElementById('prev-page');
  const nextBtn = document.getElementById('next-page');

  pageInfo.textContent = `Page ${page} of ${totalPages} (${total} cards)`;

  prevBtn.disabled = page <= 1;
  nextBtn.disabled = page >= totalPages;
}

async function showQuickAddMenu(cardId, buttonEl) {
  try {
    const result = await api.getDecks();
    const decks = result.decks;

    if (decks.length === 0) {
      showToast('Create a deck first', 'warning');
      return;
    }

    // Create dropdown.
    //
    // Measured against the tile, not against offsetParent: the button sits in
    // an absolutely positioned cluster at the foot of the artwork, so
    // offsetParent is that 70px-wide cluster and a 200px menu hung off it
    // landed off the side of the card.
    //
    // It opens upward, over the art, because the button it belongs to is now
    // at the bottom of the tile and a downward menu ran off the end of it.
    const tile = buttonEl.closest('.card-item') || buttonEl.offsetParent;
    const tileRect = tile.getBoundingClientRect();
    const btnRect = buttonEl.getBoundingClientRect();

    const dropdown = document.createElement('div');
    dropdown.style.cssText = `
      position: absolute;
      bottom: ${tileRect.bottom - btnRect.top + 8}px;
      right: ${tileRect.right - btnRect.right}px;
      background: var(--bg-secondary);
      border: 1px solid var(--border-color);
      border-radius: 8px;
      padding: 0.5rem;
      min-width: 200px;
      max-height: 300px;
      overflow-y: auto;
      z-index: 1000;
      box-shadow: 0 4px 12px rgb(var(--scrim-rgb) / 0.3);
    `;

    dropdown.innerHTML = decks.map(d => `
      <div class="deck-option" data-deck-id="${d.id}" style="padding: 0.5rem; cursor: pointer; border-radius: 4px; transition: background 0.2s;">
        ${d.name}
      </div>
    `).join('');

    tile.appendChild(dropdown);

    dropdown.querySelectorAll('.deck-option').forEach(opt => {
      opt.addEventListener('mouseenter', () => opt.style.background = 'var(--bg-tertiary)');
      opt.addEventListener('mouseleave', () => opt.style.background = 'transparent');
      opt.addEventListener('click', async () => {
        const deckId = opt.dataset.deckId;
        dropdown.remove();
        await quickAddCard(cardId, deckId);
      });
    });

    // Close on outside click
    setTimeout(() => {
      document.addEventListener('click', function closeDropdown(e) {
        if (!dropdown.contains(e.target) && e.target !== buttonEl) {
          dropdown.remove();
          document.removeEventListener('click', closeDropdown);
        }
      });
    }, 100);
  } catch (error) {
    showToast('Failed to load decks', 'error');
  }
}

async function quickAddCard(cardId, deckId) {
  try {
    showLoading();
    const result = await api.getCardPrintings(cardId);
    const printings = result.printings;

    if (printings.length === 0) {
      showToast('No printings found', 'warning');
      hideLoading();
      return;
    }

    await api.addCardToDeck(deckId, printings[0].id, 1, false);
    hideLoading();
    showToast('Added to deck!', 'success', 2000);
  } catch (error) {
    hideLoading();
    showToast('Failed to add card', 'error');
  }
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

/**
 * Who else holds this card, and how many copies could change hands. The
 * server's `available` is owned minus lent out and says nothing about decks —
 * see getOtherOwners — so the note tells people the owner has the last word.
 */
function otherOwnersHtml(owners) {
  if (!owners || owners.length === 0) {
    return `
      <div class="card-owners">
        <div class="card-owners-title">Other Collections</div>
        <p class="card-owners-note">Nobody else owns this card.</p>
      </div>`;
  }

  return `
    <div class="card-owners">
      <div class="card-owners-title">Other Collections</div>
      ${owners.map((owner) => `
        <div class="card-owner">
          <div class="card-owner-head">
            <span class="card-owner-name">${escapeHtml(owner.username)}</span>
            <span class="card-owner-count ${owner.available > 0 ? 'is-available' : 'is-unavailable'}">
              ${owner.available > 0 ? `${owner.available} of ${owner.totalOwned} available` : `Owns ${owner.totalOwned}, all lent out`}
            </span>
          </div>
          ${owner.printings.map((p) => `
            <div class="card-owner-printing">
              <span title="${escapeHtml(p.set_name || p.set_code)}">
                ${escapeHtml(p.set_code.toUpperCase())} #${escapeHtml(p.collector_number || '?')}
                ${p.is_foil ? '<span class="foil-badge"><i class="ph ph-sparkle"></i> Foil</span>' : ''}
              </span>
              <span>×${p.quantity}${p.available < p.quantity ? ` (${p.quantity - p.available} lent out)` : ''}</span>
            </div>
          `).join('')}
        </div>
      `).join('')}
      <p class="card-owners-note">Available means not lent out. Copies may be in the owner's decks, so ask before counting on one.</p>
    </div>`;
}

export async function showCardDetail(cardId) {
  try {
    showLoading();
    const [cardResult, ownershipResult] = await Promise.all([
      api.getCard(cardId),
      api.getCardOwnershipAndUsage(cardId)
    ]);
    const card = cardResult.card;
    const ownership = ownershipResult;
    const firstPrinting = card.printings && card.printings.length > 0 ? card.printings[0] : null;
    hideLoading();

    // Parse type line to extract supertypes, types, and subtypes
    const parseTypeLine = (typeLine) => {
      if (!typeLine) return { full: 'Unknown', types: '', subtypes: '' };

      // Split by — to separate types from subtypes
      const parts = typeLine.split('—').map(p => p.trim());
      const types = parts[0] || '';
      const subtypes = parts[1] || '';

      return { full: typeLine, types, subtypes };
    };

    const typeInfo = parseTypeLine(card.type_line);

    // Check if this is a card with a flippable backside based on layout
    // Cards with actual separate back face images that can be flipped to:
    // - transform: Transforming DFCs (werewolves, igniting planeswalkers, etc.)
    // - modal_dfc: Modal DFCs (Zendikar Rising lands, Kaldheim gods, etc.)
    // - meld: Meld cards (combine into one large card)
    // - reversible_card: Reversible cards
    // - double_faced_token: Double-faced tokens
    // - art_series: Art series cards
    //
    // Cards that should NOT flip (both faces printed on same side):
    // - split: Split cards like Fire // Ice
    // - adventure: Adventure cards
    // - aftermath: Aftermath cards
    // - flip: Flip cards (printed upside-down on same card)
    const hasFlippableBackside = card.layout && (
      card.layout === 'transform' ||
      card.layout === 'modal_dfc' ||
      card.layout === 'meld' ||
      card.layout === 'reversible_card' ||
      card.layout === 'double_faced_token' ||
      card.layout === 'art_series'
    );

    const modalBody = document.getElementById('modal-body');
    modalBody.innerHTML = `
      <div class="card-detail-grid">
        <div id="card-detail-image-container">
          ${firstPrinting && firstPrinting.uuid ? `
            <img src="${firstPrinting.image_url}"
                 alt="${card.name}"
                 id="card-detail-image"
                 data-front-url="${firstPrinting.image_url}"
                 data-back-url="${firstPrinting.image_url.replace('/front/', '/back/')}"
                 data-is-flipped="false"
                 style="width: 100%; border-radius: 12px; box-shadow: 0 4px 12px rgb(var(--scrim-rgb) / 0.5); transition: transform 0.6s;">
            ${hasFlippableBackside ? `
              <div style="display: flex; justify-content: center; margin-top: 0.75rem;">
                <button id="flip-card-btn" class="btn btn-secondary" style="width: auto; padding: 0.5rem 0.75rem; display: flex; align-items: center; justify-content: center;">
                  <i class="ph ph-arrows-clockwise" style="font-size: 1.25rem;"></i>
                </button>
              </div>
            ` : ''}
          ` : ''}
        </div>
        <div>
          <h2 class="font-theme" style="margin: 0 0 0.5rem 0;">${card.name}</h2>
          <div style="display: flex; gap: 0.5rem; margin-bottom: 1rem;">
            <button id="quick-add-modal-btn" class="btn btn-primary">+ Add to Deck</button>
            ${ownership && ownership.deckUsage && ownership.deckUsage.length > 0 ? `
              <button id="quick-remove-modal-btn" class="btn btn-secondary">− Remove from Deck</button>
            ` : ''}
          </div>

          <div style="margin: 1rem 0; font-size: 1.1rem;">
            ${formatMana(card.mana_cost)}
          </div>
          ${firstPrinting ? cardPricesHtml(firstPrinting) : ''}
          ${firstPrinting && (firstPrinting.tcgplayer_url || firstPrinting.cardmarket_url || firstPrinting.cardkingdom_url) ? `
            <div style="margin-bottom: 1rem;">
              <strong>Buy:</strong>
              <div style="margin-top: 0.5rem; display: flex; gap: 0.5rem; flex-wrap: wrap;">
                ${firstPrinting.tcgplayer_url ? `
                  <a href="${firstPrinting.tcgplayer_url}" target="_blank" class="btn btn-primary btn-sm" style="text-decoration: none;">
                    TCGPlayer →
                  </a>
                ` : ''}
                ${firstPrinting.cardmarket_url ? `
                  <a href="${firstPrinting.cardmarket_url}" target="_blank" class="btn btn-primary btn-sm" style="text-decoration: none;">
                    Cardmarket →
                  </a>
                ` : ''}
                ${firstPrinting.cardkingdom_url ? `
                  <a href="${firstPrinting.cardkingdom_url}" target="_blank" class="btn btn-primary btn-sm" style="text-decoration: none;">
                    Card Kingdom →
                  </a>
                ` : ''}
              </div>
            </div>
          ` : ''}
          ${card.supertypes ? `
            <div style="margin-bottom: 1rem;">
              <strong>Supertypes:</strong> ${card.supertypes.split(',').join(', ')}
            </div>
          ` : ''}
          <div style="margin-bottom: 1rem;">
            <strong>Type:</strong> ${card.types ? card.types.split(',').join(', ') : (card.type_line || 'Unknown')}
          </div>
          ${card.subtypes ? `
            <div style="margin-bottom: 1rem;">
              <strong>Subtypes:</strong> ${card.subtypes.split(',').join(', ')}
            </div>
          ` : ''}
          <div style="margin-bottom: 1rem;">
            <strong>Mana Value:</strong> ${card.cmc || 0}
          </div>
          ${firstPrinting && firstPrinting.rarity ? `
            <div style="margin-bottom: 1rem;">
              <strong>Rarity:</strong> <span style="
                display: inline-block;
                padding: 0.2rem 0.6rem;
                border-radius: 4px;
                font-weight: 600;
                font-size: 0.875rem;
                ${firstPrinting.rarity.toLowerCase() === 'mythic' ? 'background: linear-gradient(135deg, var(--rarity-mythic-grad-a), var(--rarity-mythic-grad-b)); color: var(--on-accent);' : ''}
                ${firstPrinting.rarity.toLowerCase() === 'rare' ? 'background: linear-gradient(135deg, var(--rarity-rare-grad-a), var(--rarity-rare-grad-b)); color: var(--on-accent);' : ''}
                ${firstPrinting.rarity.toLowerCase() === 'uncommon' ? 'background: linear-gradient(135deg, var(--rarity-uncommon-grad-a), var(--rarity-uncommon-grad-b)); color: var(--on-rarity-uncommon);' : ''}
                ${firstPrinting.rarity.toLowerCase() === 'common' ? 'background: var(--bg-tertiary); color: var(--text-secondary);' : ''}
              ">${firstPrinting.rarity}</span>
            </div>
          ` : ''}

          <!-- Ownership & Deck Usage Section -->
          <div style="margin: 2rem 0; padding: 1.25rem; background: linear-gradient(135deg, rgb(var(--success-rgb) / 0.1), rgb(var(--success-dark-rgb) / 0.05)); border-radius: 12px; border: 1px solid rgb(var(--success-rgb) / 0.3);">
            <h3 style="margin: 0 0 1rem 0; color: var(--success); display: flex; align-items: center; gap: 0.5rem;">
              <i class="ph ph-check-circle-fill" style="font-size: 1.5rem;"></i>
              Collection & Deck Usage
            </h3>

            <!-- Owned Printings Section - Always Visible -->
            <div style="margin-bottom: ${ownership && ownership.deckUsage.length > 0 ? '1.5rem' : '0'};">
              <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.75rem;">
                <span style="font-weight: 600; font-size: 0.95rem;">Owned Printings</span>
                ${ownership && ownership.totalOwned > 0 ? `
                  <span style="font-size: 0.875rem; color: var(--text-secondary);">
                    Total: ${ownership.totalOwned} •
                    ${ownership.totalLentOut > 0 ? `Lent out: ${ownership.totalLentOut} •` : ''}
                    Available: <span style="color: ${ownership.available > 0 ? 'var(--success)' : 'var(--warning)'}; font-weight: 600;">${ownership.available}</span>
                  </span>
                ` : ''}
              </div>

              <!-- Add New Printing Dropdown -->
              <div style="margin-bottom: 1rem;">
                <div style="position: relative;">
                  <button id="add-printing-dropdown-btn" style="width: 100%; padding: 0.75rem; background: var(--bg-secondary); border: 1px solid var(--border-color); border-radius: 8px; cursor: pointer; display: flex; justify-content: space-between; align-items: center; font-size: 0.95rem; transition: all 0.2s;" onmouseenter="this.style.borderColor='var(--primary)'" onmouseleave="this.style.borderColor='var(--border-color)'">
                    <span style="color: var(--text-secondary);">+ Add printing to collection...</span>
                    <i class="ph ph-caret-down"></i>
                  </button>
                  <div id="printing-dropdown" class="hidden" style="position: absolute; top: 100%; left: 0; right: 0; margin-top: 0.5rem; background: var(--bg-secondary); border: 1px solid var(--border-color); border-radius: 8px; max-height: 350px; z-index: 1000; box-shadow: 0 4px 12px rgb(var(--scrim-rgb) / 0.3); display: flex; flex-direction: column;">
                    <div style="padding: 0.75rem; border-bottom: 1px solid var(--border-color); position: sticky; top: 0; background: var(--bg-secondary); z-index: 1;">
                      <input type="text" id="printing-search" placeholder="Search set code or name..." style="width: 100%; padding: 0.5rem; background: var(--bg-tertiary); border: 1px solid var(--border-color); border-radius: 6px; color: var(--text); font-size: 0.875rem;" autocomplete="off">
                    </div>
                    <div id="printing-dropdown-list" style="overflow-y: auto; flex: 1;">
                      ${card.printings.map(p => {
                        const isOwned = ownership && ownership.ownedPrintings.find(op => op.printing_id === p.id);
                        return `
                          <div class="printing-dropdown-item" data-printing-id="${p.id}" data-set-code="${p.set_code.toLowerCase()}" data-set-name="${(p.set_name || '').toLowerCase()}" style="padding: 0.75rem; cursor: pointer; border-bottom: 1px solid var(--border-color); transition: background 0.2s; display: flex; align-items: center; gap: 0.75rem;" onmouseenter="this.style.background='var(--bg-tertiary)'" onmouseleave="this.style.background='transparent'">
                            <img src="${p.image_url}" alt="${p.set_code}" style="width: 50px; height: 70px; border-radius: 4px; object-fit: cover; flex-shrink: 0;" onerror="this.style.display='none'">
                            <div style="flex: 1; min-width: 0;">
                              <div style="font-weight: 500;">
                                ${p.set_code.toUpperCase()}
                                <span style="margin-left: 0.5rem; color: var(--text-secondary); font-size: 0.875rem;">#${p.collector_number || '?'}</span>
                                ${isOwned ? `<span style="margin-left: 0.5rem; color: var(--success); font-size: 0.875rem;">✓ Owned</span>` : ''}
                              </div>
                              <div style="font-size: 0.8rem; color: var(--text-secondary); margin-top: 0.25rem;">
                                ${p.set_name || p.set_code.toUpperCase()} • ${p.rarity || 'Unknown'}
                              </div>
                            </div>
                          </div>
                        `;
                      }).join('')}
                    </div>
                  </div>
                </div>
              </div>

              <!-- Owned Printings List -->
              ${ownership && ownership.ownedPrintings.length > 0 ? `
                <div style="display: grid; gap: 0.5rem;">
                  ${ownership.ownedPrintings.map(op => `
                    <div class="owned-printing-item" data-printing-id="${op.printing_id}" data-is-foil="${op.is_foil ? 1 : 0}" data-condition="${op.condition || ''}" style="padding: 0.75rem; background: var(--bg-secondary); border-radius: 8px; display: flex; align-items: center; gap: 0.75rem; border: 1px solid var(--border-color);">
                      <img src="${op.image_url}" alt="${op.set_code}" class="printing-preview" data-image-url="${op.image_url}" data-fallback="${op.image_url}" style="width: 50px; height: 70px; border-radius: 4px; object-fit: cover; flex-shrink: 0; cursor: pointer;" onerror="this.style.display='none'">
                      <div style="flex: 1; min-width: 0;">
                        <div style="cursor: pointer;" class="printing-preview" data-image-url="${op.image_url}" data-fallback="${op.image_url}">
                          <div style="font-weight: 500;">
                            ${op.set_code.toUpperCase()}
                            <span style="margin-left: 0.5rem; color: var(--text-secondary); font-size: 0.875rem;">#${op.collector_number || '?'}</span>
                            ${op.is_foil ? '<span class="foil-badge"><i class="ph ph-sparkle"></i> Foil</span>' : ''}
                            ${op.condition ? `<span class="condition-badge condition-${op.condition.toLowerCase()}" title="${conditionLabel(op.condition)}">${op.condition}</span>` : ''}
                          </div>
                          <div style="font-size: 0.8rem; color: var(--text-secondary); margin-top: 0.25rem;">
                            ${op.set_name || op.set_code.toUpperCase()}${op.rarity ? ` • ${op.rarity}` : ''}
                          </div>
                          <div style="font-size: 0.8rem; color: var(--text-secondary); margin-top: 0.25rem;">
                            ${finishPriceHtml(card.printings.find((p) => p.id === op.printing_id), !!op.is_foil)}
                          </div>
                        </div>
                        <button class="swap-printing-btn" data-printing-id="${op.printing_id}" data-quantity="${op.quantity}" data-is-foil="${op.is_foil ? 1 : 0}" data-condition="${op.condition || ''}" style="margin-top: 0.5rem; padding: 0.25rem 0.5rem; font-size: 0.75rem; background: var(--bg-tertiary); border: 1px solid var(--border-color); border-radius: 4px; cursor: pointer; color: var(--text-secondary); display: flex; align-items: center; gap: 0.25rem;" onmouseenter="this.style.borderColor='var(--primary)'; this.style.color='var(--text)';" onmouseleave="this.style.borderColor='var(--border-color)'; this.style.color='var(--text-secondary)';">
                          <i class="ph ph-swap"></i> Change Printing
                        </button>
                        <button class="toggle-foil-btn" data-printing-id="${op.printing_id}" data-is-foil="${op.is_foil ? 1 : 0}" data-condition="${op.condition || ''}" data-quantity="${op.quantity}" title="${op.is_foil ? 'Mark these copies as non-foil' : 'Mark these copies as foil'}" style="margin-top: 0.5rem; padding: 0.25rem 0.5rem; font-size: 0.75rem; background: var(--bg-tertiary); border: 1px solid var(--border-color); border-radius: 4px; cursor: pointer; color: var(--text-secondary); display: flex; align-items: center; gap: 0.25rem;" onmouseenter="this.style.borderColor='var(--primary)'; this.style.color='var(--text)';" onmouseleave="this.style.borderColor='var(--border-color)'; this.style.color='var(--text-secondary)';">
                          <i class="ph ph-sparkle"></i> ${op.is_foil ? 'Mark as Non-Foil' : 'Mark as Foil'}
                        </button>
                        <label style="margin-top: 0.5rem; display: flex; align-items: center; gap: 0.35rem; font-size: 0.75rem; color: var(--text-secondary);">
                          Condition
                          <select class="owned-condition-select" data-quantity="${op.quantity}" data-printing-id="${op.printing_id}" data-is-foil="${op.is_foil ? 1 : 0}" data-condition="${op.condition || ''}" title="TCGplayer condition — optional" style="font-size: 0.75rem; padding: 0.15rem 0.3rem; background: var(--bg-tertiary); color: var(--text); border: 1px solid var(--border-color); border-radius: 4px;">
                            ${conditionOptions(op.condition || '')}
                          </select>
                        </label>
                      </div>
                      <div style="display: flex; align-items: center; gap: 0.75rem;">
                        <div style="display: flex; align-items: center; gap: 0.5rem; background: var(--bg-tertiary); border-radius: 6px; padding: 0.25rem;">
                          <button class="owned-qty-decrease" data-printing-id="${op.printing_id}" data-is-foil="${op.is_foil ? 1 : 0}" data-condition="${op.condition || ''}" data-current-qty="${op.quantity}" style="background: none; border: none; color: var(--text); cursor: pointer; padding: 0.25rem 0.5rem; font-size: 1.1rem; line-height: 1; transition: all 0.2s;" onmouseenter="this.style.color='var(--danger)'" onmouseleave="this.style.color='var(--text)'">−</button>
                          <span class="owned-qty-display" data-printing-id="${op.printing_id}" data-is-foil="${op.is_foil ? 1 : 0}" data-condition="${op.condition || ''}" style="min-width: 2rem; text-align: center; font-weight: 600;">${op.quantity}</span>
                          <button class="owned-qty-increase" data-printing-id="${op.printing_id}" data-is-foil="${op.is_foil ? 1 : 0}" data-condition="${op.condition || ''}" data-current-qty="${op.quantity}" style="background: none; border: none; color: var(--text); cursor: pointer; padding: 0.25rem 0.5rem; font-size: 1.1rem; line-height: 1; transition: all 0.2s;" onmouseenter="this.style.color='var(--success)'" onmouseleave="this.style.color='var(--text)'">+</button>
                        </div>
                      </div>
                    </div>
                  `).join('')}
                </div>
              ` : `
                <div style="text-align: center; padding: 1.5rem; color: var(--text-secondary); background: var(--bg-secondary); border-radius: 8px; border: 1px dashed var(--border-color);">
                  <p style="margin: 0; font-size: 0.95rem;">You don't own any copies of this card yet.</p>
                  <p style="margin: 0.5rem 0 0 0; font-size: 0.875rem;">Use the dropdown above to add printings to your collection!</p>
                </div>
              `}
            </div>

            <!-- Deck Usage Section -->
            ${ownership && ownership.deckUsage.length > 0 ? `
              <div>
                <div style="font-weight: 600; font-size: 0.95rem; margin-bottom: 0.75rem;">Used in Decks (${ownership.totalInDecks} total)</div>
                <div style="display: grid; gap: 0.5rem;">
                  ${ownership.deckUsage.map(deck => `
                    <div class="deck-usage-item" data-deck-id="${deck.id}" style="padding: 0.75rem; background: var(--bg-secondary); border-radius: 8px; display: flex; justify-content: space-between; align-items: center; cursor: pointer; transition: all 0.2s; border: 1px solid var(--border-color);" onmouseenter="this.style.background='var(--bg-tertiary)'; this.style.borderColor='var(--primary)';" onmouseleave="this.style.background='var(--bg-secondary)'; this.style.borderColor='var(--border-color)';">
                      <div style="flex: 1;">
                        <div style="font-weight: 500;">${deck.name}${deck.is_proxy ? ' <span style="font-size: 0.8rem; font-weight: 400; color: var(--text-secondary);" title="Proxy decks do not use your real cards, so they are not counted">(proxy, not counted)</span>' : ''}</div>
                        ${deck.format ? `<div style="font-size: 0.8rem; color: var(--text-secondary); margin-top: 0.25rem;">${deck.format}</div>` : ''}
                      </div>
                      <div style="font-weight: 600; color: var(--primary);">×${deck.total_quantity}</div>
                    </div>
                  `).join('')}
                </div>
              </div>
            ` : ''}

            ${otherOwnersHtml(ownership?.otherOwners)}
          </div>

          ${card.oracle_text ? `
            <div style="margin-bottom: 1rem; padding: 1rem; background: var(--bg-tertiary); border-radius: 8px;">
              ${formatOracleText(card.oracle_text)}
            </div>
          ` : ''}
          ${card.power && card.toughness ? `
            <div style="margin-bottom: 1rem;">
              <strong>Power/Toughness:</strong> ${card.power}/${card.toughness}
            </div>
          ` : ''}
          ${card.loyalty ? `
            <div style="margin-bottom: 1rem;">
              <strong>Loyalty:</strong> ${card.loyalty}
            </div>
          ` : ''}
          ${commanderFormats(card.leadership_skills).length > 0 ? `
            <div style="margin-top: 2rem; padding: 1rem; background: linear-gradient(135deg, rgb(var(--badge-alt-rgb) / 0.1), rgb(var(--info-rgb) / 0.1)); border-radius: 8px; border: 1px solid rgb(var(--badge-alt-rgb) / 0.3);">
              <h3 style="margin: 0 0 0.75rem 0; color: var(--drift-violet-heading);">⚔️ Can Be Your Commander</h3>
              <div style="line-height: 1.6;">
                In: <strong>${commanderFormats(card.leadership_skills).join(', ')}</strong>
              </div>
            </div>
          ` : ''}
          ${card.legalities ? `
            <details class="card-detail-fold">
              <summary>Format Legality</summary>
              <div style="margin-top: 1rem; display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 0.5rem;">
                ${(() => {
                  const legalities = JSON.parse(card.legalities);
                  const formatLabels = {
                    standard: 'Standard',
                    pioneer: 'Pioneer',
                    modern: 'Modern',
                    legacy: 'Legacy',
                    vintage: 'Vintage',
                    commander: 'Commander',
                    brawl: 'Brawl',
                    historic: 'Historic',
                    timeless: 'Timeless',
                    pauper: 'Pauper',
                    penny: 'Penny Dreadful',
                    alchemy: 'Alchemy',
                    explorer: 'Explorer',
                    oathbreaker: 'Oathbreaker',
                    standardbrawl: 'Standard Brawl',
                    paupercommander: 'Pauper Commander',
                    duel: 'Duel Commander',
                    oldschool: 'Old School',
                    premodern: 'Premodern',
                    predh: 'Pre-EDH',
                    gladiator: 'Gladiator',
                    future: 'Future'
                  };
                  const statusConfig = {
                    Legal: { icon: '✓', color: 'var(--status-ok)' },
                    Banned: { icon: '✗', color: 'var(--danger-light)' },
                    Restricted: { icon: '⚠', color: 'var(--status-warn)' }
                  };

                  return Object.entries(legalities)
                    .filter(([_, status]) => status && status !== 'null')
                    .map(([format, status]) => {
                      const config = statusConfig[status] || { icon: '⊘', color: 'var(--status-unknown)' };
                      const label = formatLabels[format] || format;
                      return `
                        <div style="padding: 0.5rem 0.75rem; background: var(--bg-tertiary); border-radius: 6px; display: flex; align-items: center; gap: 0.5rem; font-size: 0.875rem;">
                          <span style="color: ${config.color}; font-weight: bold; font-size: 1rem;">${config.icon}</span>
                          <span>${label}</span>
                        </div>
                      `;
                    }).join('');
                })()}
              </div>
            </details>
          ` : ''}
          ${card.printings && card.printings.length > 0 ? `
            <details class="card-detail-fold">
              <summary>Available Sets (${new Set(card.printings.map((p) => p.set_code)).size})</summary>
              <div style="margin-top: 1rem; display: grid; gap: 0.5rem;">
                ${(() => {
                  // Group printings by set to get unique sets
                  const uniqueSets = new Map();
                  card.printings.forEach(p => {
                    if (!uniqueSets.has(p.set_code)) {
                      uniqueSets.set(p.set_code, {
                        code: p.set_code,
                        name: p.set_name || p.set_code.toUpperCase(),
                        count: 1
                      });
                    } else {
                      uniqueSets.get(p.set_code).count++;
                    }
                  });

                  return Array.from(uniqueSets.values())
                    .map(set => `
                      <div style="padding: 0.75rem; background: var(--bg-tertiary); border-radius: 6px; display: flex; justify-content: space-between; align-items: center;">
                        <div>
                          <span style="font-weight: 600;">${set.name}</span>
                          <span style="margin-left: 0.5rem; color: var(--text-secondary); font-size: 0.875rem;">(${set.code.toUpperCase()})</span>
                        </div>
                        <span style="color: var(--text-secondary); font-size: 0.875rem;">
                          ${set.count} printing${set.count > 1 ? 's' : ''}
                        </span>
                      </div>
                    `).join('');
                })()}
              </div>
            </details>
          ` : ''}
          ${card.relatedCards && card.relatedCards.length > 0 ? `
            <div style="margin-top: 2rem;">
              <h3>Related Cards</h3>
              <div style="margin-top: 1rem; display: grid; gap: 0.5rem;">
                ${card.relatedCards.map(r => `
                  <div style="padding: 0.75rem; background: var(--bg-tertiary); border-radius: 6px; display: flex; justify-content: space-between; align-items: center;">
                    <span style="font-weight: 500;">${r.related_name}</span>
                    <span style="color: var(--text-secondary); font-size: 0.875rem; text-transform: capitalize;">
                      ${r.relation_type === 'reverseRelated' ? 'Referenced by' : r.relation_type}
                    </span>
                  </div>
                `).join('')}
              </div>
            </div>
          ` : ''}
          ${card.edhrec_rank || card.edhrec_saltiness || card.first_printing ? `
            <div style="margin-top: 2rem; padding: 1rem; background: var(--bg-tertiary); border-radius: 8px;">
              <h3 style="margin: 0 0 1rem 0;">Card Metadata</h3>
              <div style="display: grid; gap: 0.75rem;">
                ${card.edhrec_rank ? `
                  <div style="display: flex; justify-content: space-between; align-items: center;">
                    <span>EDHRec Rank:</span>
                    <a href="https://edhrec.com/cards/${encodeURIComponent(card.name.toLowerCase().replace(/\s+/g, '-'))}" target="_blank" style="color: var(--drift-link-blue); text-decoration: none; font-weight: 500;">
                      #${card.edhrec_rank} →
                    </a>
                  </div>
                ` : ''}
                ${card.edhrec_saltiness ? `
                  <div style="display: flex; justify-content: space-between;">
                    <span>EDHRec Saltiness:</span>
                    <span style="font-weight: 500;">${card.edhrec_saltiness.toFixed(2)}</span>
                  </div>
                ` : ''}
                ${card.first_printing ? `
                  <div style="display: flex; justify-content: space-between;">
                    <span>First Printing:</span>
                    <span style="font-weight: 500;">${card.first_printing}</span>
                  </div>
                ` : ''}
              </div>
            </div>
          ` : ''}
          ${card.foreignData && card.foreignData.length > 0 ? `
            <div style="margin-top: 2rem;">
              <details style="cursor: pointer;">
                <summary style="font-size: 1.1rem; font-weight: 600; padding: 0.5rem; background: var(--bg-tertiary); border-radius: 6px;">
                  🌍 Foreign Printings (${card.foreignData.length} languages)
                </summary>
                <div style="margin-top: 1rem; display: grid; gap: 0.75rem; max-height: 400px; overflow-y: auto;">
                  ${card.foreignData.map(f => `
                    <div style="padding: 1rem; background: var(--bg-tertiary); border-radius: 6px; border-left: 3px solid var(--primary);">
                      <div style="font-weight: 600; margin-bottom: 0.5rem; text-transform: uppercase; font-size: 0.875rem; color: var(--text-secondary);">
                        ${f.language}
                      </div>
                      ${f.foreign_name ? `
                        <div style="font-size: 1.1rem; font-weight: 500; margin-bottom: 0.5rem;">
                          ${f.foreign_name}
                        </div>
                      ` : ''}
                      ${f.foreign_type ? `
                        <div style="font-style: italic; color: var(--text-secondary); margin-bottom: 0.5rem;">
                          ${f.foreign_type}
                        </div>
                      ` : ''}
                      ${f.foreign_text ? `
                        <div style="line-height: 1.5; margin-top: 0.75rem; padding-top: 0.75rem; border-top: 1px solid var(--border-color);">
                          ${f.foreign_text}
                        </div>
                      ` : ''}
                      ${f.foreign_flavor_text ? `
                        <div style="font-style: italic; color: var(--text-secondary); margin-top: 0.5rem; font-size: 0.9rem;">
                          "${f.foreign_flavor_text}"
                        </div>
                      ` : ''}
                    </div>
                  `).join('')}
                </div>
              </details>
            </div>
          ` : ''}
          ${card.rulings && card.rulings.length > 0 ? `
            <div style="margin-top: 2rem;">
              <h3>Rulings</h3>
              <div style="margin-top: 1rem; display: grid; gap: 0.75rem;">
                ${card.rulings.map(r => `
                  <div style="padding: 0.75rem; background: var(--bg-tertiary); border-radius: 6px;">
                    <div style="font-size: 0.875rem; color: var(--text-secondary); margin-bottom: 0.5rem;">
                      ${r.date}
                    </div>
                    <div style="line-height: 1.5;">
                      ${r.text}
                    </div>
                  </div>
                `).join('')}
              </div>
            </div>
          ` : ''}
          ${false && card.printings && card.printings.length > 0 ? `
            <div style="margin-top: 2rem;">
              <h3>Available Printings (${card.printings.length})</h3>
              <div id="printings-list" style="margin-top: 1rem; display: grid; gap: 0.5rem;">
                ${card.printings.slice(0, 10).map(p => {
                  const isOwned = ownership && ownership.ownedPrintings.find(op => op.printing_id === p.id);
                  return `
                  <div class="printing-item" data-printing-id="${p.id}" data-image-url="${p.large_image_url || p.image_url}" data-fallback="${p.image_url}" style="padding: 0.75rem; background: var(--bg-tertiary); border-radius: 6px; display: flex; justify-content: space-between; align-items: center; transition: background 0.2s; border: 1px solid ${isOwned ? 'rgb(var(--success-rgb) / 0.5)' : 'var(--border-color)'};">
                    <div style="flex: 1; cursor: pointer;" class="printing-preview" data-image-url="${p.large_image_url || p.image_url}" data-fallback="${p.image_url}">
                      <strong>${p.set_code.toUpperCase()}</strong> #${p.collector_number || '?'}
                      ${p.rarity ? `<span style="margin-left: 1rem; color: var(--text-secondary);">${p.rarity}</span>` : ''}
                      ${isOwned ? `<span style="margin-left: 0.5rem; color: var(--success); font-size: 0.875rem;">✓ Owned</span>` : ''}
                      <div style="color: var(--text-secondary); font-size: 0.875rem; margin-top: 0.25rem;">
                        ${p.artist || 'Unknown Artist'}
                      </div>
                    </div>
                    <button class="add-printing-btn" data-printing-id="${p.id}" style="background: var(--primary); color: white; border: none; border-radius: 6px; padding: 0.5rem 0.75rem; cursor: pointer; font-size: 0.875rem; font-weight: 500; transition: all 0.2s; white-space: nowrap;" onmouseenter="this.style.opacity='0.8'" onmouseleave="this.style.opacity='1'">
                      + Add
                    </button>
                  </div>
                `;
                }).join('')}
                ${card.printings.length > 10 ? `<div style="color: var(--text-secondary); text-align: center;">...and ${card.printings.length - 10} more</div>` : ''}
              </div>
            </div>
          ` : ''}
        </div>
      </div>
    `;

    // Add error handler for card detail image
    const detailImg = document.getElementById('card-detail-image');
    if (detailImg) {
      detailImg.addEventListener('error', function() {
        const fallback = this.dataset.fallback;
        if (fallback && this.src !== fallback) {
          this.src = fallback;
        } else {
          const container = document.getElementById('card-detail-image-container');
          container.innerHTML = '<div style="text-align: center; padding: 2rem; color: var(--text-secondary);">No image available</div>';
        }
      });
    }

    // Add click handlers for printing previews
    document.querySelectorAll('.printing-preview').forEach(preview => {
      preview.addEventListener('click', function(e) {
        e.stopPropagation();
        const imageUrl = this.dataset.imageUrl;
        const fallback = this.dataset.fallback;
        const img = document.getElementById('card-detail-image');
        if (img && imageUrl) {
          img.src = imageUrl;
          img.dataset.fallback = fallback;
          // Update flip URLs if this is a double-faced card
          img.dataset.frontUrl = imageUrl;
          img.dataset.backUrl = imageUrl.replace('/front/', '/back/');
          img.dataset.isFlipped = 'false';
        }
      });
    });

    // Dropdown toggle for printing selector
    const dropdownBtn = document.getElementById('add-printing-dropdown-btn');
    const dropdownMenu = document.getElementById('printing-dropdown');
    const printingSearch = document.getElementById('printing-search');

    if (dropdownBtn && dropdownMenu) {
      dropdownBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const wasHidden = dropdownMenu.classList.contains('hidden');
        dropdownMenu.classList.toggle('hidden');

        // Focus search input when opening
        if (wasHidden && printingSearch) {
          setTimeout(() => printingSearch.focus(), 50);
        }
      });

      // Close dropdown when clicking outside
      const closeDropdown = (e) => {
        if (!e.target.closest('#add-printing-dropdown-btn') && !e.target.closest('#printing-dropdown')) {
          dropdownMenu.classList.add('hidden');
          if (printingSearch) printingSearch.value = ''; // Clear search on close
          document.querySelectorAll('.printing-dropdown-item').forEach(item => {
            item.style.display = 'flex'; // Reset all items to visible
          });
          document.removeEventListener('click', closeDropdown);
        }
      };

      // Add listener after a brief delay to avoid immediate triggering
      setTimeout(() => {
        document.addEventListener('click', closeDropdown);
      }, 100);

      // Search filter for printings
      if (printingSearch) {
        printingSearch.addEventListener('input', (e) => {
          const query = e.target.value.toLowerCase().trim();
          const items = document.querySelectorAll('.printing-dropdown-item');

          items.forEach(item => {
            const setCode = item.dataset.setCode || '';
            const setName = item.dataset.setName || '';
            const matches = setCode.includes(query) || setName.includes(query);
            item.style.display = matches ? 'flex' : 'none';
          });
        });

        // Prevent dropdown from closing when clicking search input
        printingSearch.addEventListener('click', (e) => {
          e.stopPropagation();
        });
      }
    }

    // Dropdown item click handlers - add printings from dropdown
    document.querySelectorAll('.printing-dropdown-item').forEach(item => {
      item.addEventListener('click', async (e) => {
        e.stopPropagation();
        const printingId = parseInt(item.dataset.printingId);
        if (dropdownMenu) {
          dropdownMenu.classList.add('hidden'); // Close dropdown after selection
        }
        await addPrintingToCollection(printingId, cardId);
      });
    });

    // Add printing to collection buttons (old section, now disabled)
    document.querySelectorAll('.add-printing-btn').forEach(btn => {
      btn.addEventListener('click', async function(e) {
        e.stopPropagation();
        const printingId = parseInt(this.dataset.printingId);
        await addPrintingToCollection(printingId, cardId);
      });
    });

    // Owned printing quantity controls
    // A printing can appear twice — once per finish — so every quantity change
    // must carry is_foil, or it would edit whichever row the server matched first.
    document.querySelectorAll('.owned-qty-increase').forEach(btn => {
      btn.addEventListener('click', async function(e) {
        e.stopPropagation();
        const printingId = parseInt(this.dataset.printingId);
        const currentQty = parseInt(this.dataset.currentQty);
        const isFoil = this.dataset.isFoil === '1';
        await updateOwnedPrintingQuantity(printingId, currentQty + 1, cardId, isFoil, currentQty, this.dataset.condition || '');
      });
    });

    document.querySelectorAll('.owned-qty-decrease').forEach(btn => {
      btn.addEventListener('click', async function(e) {
        e.stopPropagation();
        const printingId = parseInt(this.dataset.printingId);
        const currentQty = parseInt(this.dataset.currentQty);
        const isFoil = this.dataset.isFoil === '1';
        if (currentQty > 0) {
          await updateOwnedPrintingQuantity(printingId, currentQty - 1, cardId, isFoil, currentQty, this.dataset.condition || '');
        }
      });
    });

    // Flip the finish of an owned row: move the copies to the other finish,
    // merging into an existing row of that finish if one is already there.
    document.querySelectorAll('.toggle-foil-btn').forEach(btn => {
      btn.addEventListener('click', async function(e) {
        e.stopPropagation();
        const printingId = parseInt(this.dataset.printingId);
        const quantity = parseInt(this.dataset.quantity);
        const wasFoil = this.dataset.isFoil === '1';
        const condition = this.dataset.condition || '';

        try {
          const existingOther = (ownership?.ownedPrintings || []).find(
            op => op.printing_id === printingId && !!op.is_foil === !wasFoil && (op.condition || '') === condition
          );
          const merged = quantity + (existingOther?.quantity || 0);

          await api.setOwnedPrintingQuantity(printingId, merged, !wasFoil, { condition });
          await api.setOwnedPrintingQuantity(printingId, 0, wasFoil, { condition });

          showToast(wasFoil ? 'Marked as non-foil' : 'Marked as foil', 'success');
          await showCardDetail(cardId);
        } catch (error) {
          showError('Failed to change finish: ' + error.message);
        }
      });
    });

    // Regrade a row: its copies move to the chosen condition, merging into a
    // row that already has it. Blank means "not recorded".
    document.querySelectorAll('.owned-condition-select').forEach(select => {
      select.addEventListener('click', (e) => e.stopPropagation());
      select.addEventListener('change', async function(e) {
        e.stopPropagation();
        const have = parseInt(this.dataset.quantity, 10) || 1;
        let move = have;
        if (have > 1) {
          move = await askRegradeCount(have, this.value);
          if (!move) {
            this.value = this.dataset.condition || '';
            return;
          }
        }
        try {
          await api.changeOwnedCondition(
            parseInt(this.dataset.printingId),
            this.dataset.isFoil === '1',
            this.dataset.condition || '',
            this.value,
            move < have ? move : undefined
          );
          const what = move < have ? `${move} of ${have}` : '';
          showToast(this.value ? `Marked ${what ? what + ' ' : ''}${this.value}` : 'Condition cleared', 'success', 2000);
          await showCardDetail(cardId);
        } catch (error) {
          showError('Failed to change condition: ' + error.message);
          this.value = this.dataset.condition || '';
        }
      });
    });

    // Swap printing buttons
    document.querySelectorAll('.swap-printing-btn').forEach(btn => {
      btn.addEventListener('click', async function(e) {
        e.stopPropagation();
        const fromPrintingId = parseInt(this.dataset.printingId);
        const quantity = parseInt(this.dataset.quantity);
        const isFoil = this.dataset.isFoil === '1';
        await showSwapPrintingModal(card, fromPrintingId, quantity, cardId, ownership, isFoil, this.dataset.condition || '');
      });
    });

    // Deck usage items - click to navigate to deck
    document.querySelectorAll('.deck-usage-item').forEach(item => {
      item.addEventListener('click', function() {
        const deckId = this.dataset.deckId;
        // Close modal
        hideModal();
        // Navigate to decks page and open that deck
        document.dispatchEvent(new CustomEvent('navigate', { detail: 'decks' }));
        // After a brief delay, load that specific deck
        setTimeout(() => {
          const event = new CustomEvent('load-deck', { detail: { deckId } });
          document.dispatchEvent(event);
        }, 100);
      });
    });

    // Quick add from modal
    const quickAddModalBtn = document.getElementById('quick-add-modal-btn');
    if (quickAddModalBtn) {
      quickAddModalBtn.addEventListener('click', async () => {
        await showQuickAddMenuModal(cardId);
      });
    }

    // Quick remove from modal
    const quickRemoveModalBtn = document.getElementById('quick-remove-modal-btn');
    if (quickRemoveModalBtn) {
      quickRemoveModalBtn.addEventListener('click', async () => {
        await showQuickRemoveMenuModal(cardId, ownership.deckUsage);
      });
    }

    // Flip card handler for double-faced cards
    const flipCardBtn = document.getElementById('flip-card-btn');
    if (flipCardBtn) {
      flipCardBtn.addEventListener('click', () => {
        const img = document.getElementById('card-detail-image');
        if (img) {
          const isFlipped = img.dataset.isFlipped === 'true';
          const frontUrl = img.dataset.frontUrl;
          const backUrl = img.dataset.backUrl;

          // Trigger flip animation - go all the way to edge (90deg)
          img.style.transform = 'rotateY(90deg) scaleX(0)';

          // Change image at the midpoint of the animation
          setTimeout(() => {
            if (isFlipped) {
              // Show front face
              img.src = frontUrl;
              img.dataset.isFlipped = 'false';
            } else {
              // Show back face
              img.src = backUrl;
              img.dataset.isFlipped = 'true';
            }
            // Complete the flip from the other side
            img.style.transform = 'rotateY(-90deg) scaleX(0)';

            // Return to normal
            setTimeout(() => {
              img.style.transform = 'rotateY(0deg) scaleX(1)';
            }, 50);
          }, 300);
        }
      });
    }

    document.getElementById('modal').classList.remove('hidden');
  } catch (error) {
    hideLoading();
    console.error('Failed to load card details:', error);
  }
}

async function showQuickAddMenuModal(cardId) {
  try {
    const result = await api.getDecks();
    const decks = result.decks;

    if (decks.length === 0) {
      showToast('Create a deck first', 'warning');
      return;
    }

    const modalBody = document.getElementById('modal-body');
    const dropdown = document.createElement('div');
    dropdown.id = 'modal-deck-dropdown';
    dropdown.style.cssText = `
      position: absolute;
      top: 60px;
      right: 20px;
      background: var(--bg-secondary);
      border: 1px solid var(--border-color);
      border-radius: 8px;
      padding: 0.5rem;
      min-width: 200px;
      max-height: 300px;
      overflow-y: auto;
      z-index: 10001;
      box-shadow: 0 4px 12px rgb(var(--scrim-rgb) / 0.3);
    `;

    dropdown.innerHTML = decks.map(d => `
      <div class="deck-option" data-deck-id="${d.id}" style="padding: 0.5rem; cursor: pointer; border-radius: 4px; transition: background 0.2s;">
        ${d.name}
      </div>
    `).join('');

    document.getElementById('modal-body').appendChild(dropdown);

    dropdown.querySelectorAll('.deck-option').forEach(opt => {
      opt.addEventListener('mouseenter', () => opt.style.background = 'var(--bg-tertiary)');
      opt.addEventListener('mouseleave', () => opt.style.background = 'transparent');
      opt.addEventListener('click', async () => {
        const deckId = opt.dataset.deckId;
        dropdown.remove();
        await quickAddCard(cardId, deckId);
      });
    });

    setTimeout(() => {
      document.addEventListener('click', function closeDropdown(e) {
        if (!dropdown.contains(e.target) && !e.target.closest('#quick-add-modal-btn')) {
          dropdown.remove();
          document.removeEventListener('click', closeDropdown);
        }
      });
    }, 100);
  } catch (error) {
    showToast('Failed to load decks', 'error');
  }
}

// deckUsage is the card's own ownership.deckUsage list — only decks that
// actually contain this card are offered, unlike the "Add to Deck" menu
// which lists every deck.
async function showQuickRemoveMenuModal(cardId, deckUsage) {
  if (!deckUsage || deckUsage.length === 0) return;

  const modalBody = document.getElementById('modal-body');
  const dropdown = document.createElement('div');
  dropdown.id = 'modal-remove-deck-dropdown';
  dropdown.style.cssText = `
    position: absolute;
    top: 60px;
    right: 20px;
    background: var(--bg-secondary);
    border: 1px solid var(--border-color);
    border-radius: 8px;
    padding: 0.5rem;
    min-width: 200px;
    max-height: 300px;
    overflow-y: auto;
    z-index: 10001;
    box-shadow: 0 4px 12px rgb(var(--scrim-rgb) / 0.3);
  `;

  dropdown.innerHTML = deckUsage.map(d => `
    <div class="deck-option" data-deck-id="${d.id}" style="padding: 0.5rem; cursor: pointer; border-radius: 4px; transition: background 0.2s;">
      ${d.name} <span style="color: var(--text-secondary); font-size: 0.85rem;">(${d.total_quantity} cop${d.total_quantity === 1 ? 'y' : 'ies'})</span>
    </div>
  `).join('');

  modalBody.appendChild(dropdown);

  dropdown.querySelectorAll('.deck-option').forEach(opt => {
    opt.addEventListener('mouseenter', () => opt.style.background = 'var(--bg-tertiary)');
    opt.addEventListener('mouseleave', () => opt.style.background = 'transparent');
    opt.addEventListener('click', async () => {
      const deckId = opt.dataset.deckId;
      dropdown.remove();
      await quickRemoveCard(cardId, deckId);
    });
  });

  setTimeout(() => {
    document.addEventListener('click', function closeDropdown(e) {
      if (!dropdown.contains(e.target) && !e.target.closest('#quick-remove-modal-btn')) {
        dropdown.remove();
        document.removeEventListener('click', closeDropdown);
      }
    });
  }, 100);
}

async function quickRemoveCard(cardId, deckId) {
  try {
    showLoading();
    await api.removeCardFromDeckByCardId(deckId, cardId);
    hideLoading();
    showToast('Removed from deck!', 'success', 2000);
    // Reload the card detail to show updated deck usage
    await showCardDetail(cardId);
  } catch (error) {
    hideLoading();
    showToast('Failed to remove card', 'error');
  }
}

// The card page's printing dropdown lists every printing, owned or not, so
// "add" here is the same affordance as the Inventory flyout's — and had the
// same bug: a hardcoded absolute 1 handed to a setter, which reduced an owned
// stack to a single copy and called it "Added to collection!". It adds one.
async function addPrintingToCollection(printingId, cardId) {
  try {
    showLoading();
    const result = await api.quickAddToInventory(printingId, 1, false, 'card_page');
    const total = result?.quantity;
    showToast(total ? `Added — you now have ${total}` : 'Added to collection!', 'success', 2000);
    // Update the browse grid checkbox
    updateBrowseGridOwnership(cardId, true);
    // Reload the card detail to show updated ownership
    await showCardDetail(cardId);
    hideLoading();
  } catch (error) {
    hideLoading();
    showToast('Failed to add printing', 'error');
    console.error('Add printing error:', error);
  }
}

/**
 * `expectedQuantity` is what the row was showing when the new number was
 * worked out from it. The +/- buttons compute `currentQty + 1` from what is
 * rendered, so if another tab (or the other half of a household) has changed
 * the row since this page was drawn, that arithmetic is being done on a stale
 * number and the write would silently discard their change. Passing it turns
 * the write into a compare-and-set; a caller that genuinely means "set it to
 * this whatever it says" leaves it out.
 */
async function updateOwnedPrintingQuantity(printingId, newQuantity, cardId, isFoil = false, expectedQuantity, condition) {
  try {
    showLoading();
    await api.setOwnedPrintingQuantity(printingId, newQuantity, isFoil, { expectedQuantity, condition });

    // Check if we need to update the browse grid checkbox
    // If quantity is 0, we might need to uncheck if this was the last printing
    if (newQuantity === 0) {
      showToast('Removed from collection', 'success', 2000);
      // Check if there are any other printings left
      const ownershipData = await api.getCardOwnershipAndUsage(cardId);
      const stillOwned = ownershipData.ownedPrintings && ownershipData.ownedPrintings.length > 0;
      updateBrowseGridOwnership(cardId, stillOwned);
    } else {
      showToast(`Updated quantity to ${newQuantity}`, 'success', 2000);
      updateBrowseGridOwnership(cardId, true);
    }

    // Reload the card detail to show updated ownership
    await showCardDetail(cardId);
    hideLoading();
  } catch (error) {
    hideLoading();

    // Somebody else got there first. Say so with the number they left, and
    // redraw — the next press then works from what is actually there, instead
    // of repeating the same stale arithmetic.
    if (error.status === 409) {
      const now = error.body?.currentQuantity;
      showToast(
        now === undefined
          ? 'That card changed somewhere else - reloading'
          : `That card now holds ${now}, changed somewhere else - reloading`,
        'warning',
        3500
      );
      await showCardDetail(cardId);
      return;
    }

    showToast('Failed to update quantity', 'error');
    console.error('Update quantity error:', error);
  }
}

// isFoil identifies which of the two possible rows for fromPrintingId is being
// swapped, and is carried over to the destination printing.
async function showSwapPrintingModal(card, fromPrintingId, quantity, cardId, ownership, isFoil = false, condition = '') {
  // Find the current printing info
  const currentPrinting = ownership.ownedPrintings.find(op => op.printing_id === fromPrintingId);
  if (!currentPrinting) return;

  // Create the swap modal
  const modal = document.createElement('div');
  modal.className = 'modal';
  modal.id = 'swap-printing-modal';
  modal.style.cssText = 'z-index: 10002;';
  modal.innerHTML = `
    <div class="modal-content" style="max-width: 500px; max-height: 80vh; display: flex; flex-direction: column;">
      <span class="modal-close" id="swap-modal-close">&times;</span>
      <h2 style="margin-bottom: 0.5rem;">Change Printing</h2>
      <p style="color: var(--text-secondary); margin-bottom: 1rem; font-size: 0.9rem;">
        Swap ${quantity} cop${quantity === 1 ? 'y' : 'ies'} from <strong>${currentPrinting.set_code.toUpperCase()}</strong> to a different printing
      </p>
      <div style="margin-bottom: 1rem;">
        <input type="text" id="swap-printing-search" placeholder="Search by set code or name..." style="width: 100%; padding: 0.75rem; background: var(--bg-tertiary); border: 1px solid var(--border-color); border-radius: 6px; color: var(--text); font-size: 0.9rem;" autocomplete="off">
      </div>
      <div id="swap-printing-list" style="flex: 1; overflow-y: auto; display: grid; gap: 0.5rem;">
        ${card.printings.filter(p => p.id !== fromPrintingId).map(p => {
          const isAlreadyOwned = ownership.ownedPrintings.find(op => op.printing_id === p.id);
          return `
            <div class="swap-printing-option" data-printing-id="${p.id}" data-set-code="${p.set_code.toLowerCase()}" data-set-name="${(p.set_name || '').toLowerCase()}" style="padding: 0.75rem; background: var(--bg-secondary); border: 1px solid var(--border-color); border-radius: 8px; cursor: pointer; display: flex; align-items: center; gap: 0.75rem; transition: all 0.2s;" onmouseenter="this.style.borderColor='var(--primary)'; this.style.background='var(--bg-tertiary)';" onmouseleave="this.style.borderColor='var(--border-color)'; this.style.background='var(--bg-secondary)';">
              <img src="${p.image_url}" alt="${p.set_code}" style="width: 40px; height: 56px; border-radius: 4px; object-fit: cover; flex-shrink: 0;" onerror="this.style.display='none'">
              <div style="flex: 1; min-width: 0;">
                <div style="font-weight: 500;">
                  ${p.set_code.toUpperCase()}
                  <span style="margin-left: 0.5rem; color: var(--text-secondary); font-size: 0.875rem;">#${p.collector_number || '?'}</span>
                  ${isAlreadyOwned ? `<span style="margin-left: 0.5rem; color: var(--success); font-size: 0.75rem;">+${isAlreadyOwned.quantity} owned</span>` : ''}
                </div>
                <div style="font-size: 0.8rem; color: var(--text-secondary);">
                  ${p.set_name || p.set_code.toUpperCase()}${p.rarity ? ` • ${p.rarity}` : ''}
                </div>
              </div>
              <i class="ph ph-arrow-right" style="color: var(--text-secondary);"></i>
            </div>
          `;
        }).join('')}
      </div>
    </div>
  `;

  document.body.appendChild(modal);

  // Close handlers
  const closeModal = () => modal.remove();

  document.getElementById('swap-modal-close').addEventListener('click', closeModal);
  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeModal();
  });

  // Search filter
  const searchInput = document.getElementById('swap-printing-search');
  searchInput.addEventListener('input', (e) => {
    const query = e.target.value.toLowerCase().trim();
    document.querySelectorAll('.swap-printing-option').forEach(item => {
      const setCode = item.dataset.setCode || '';
      const setName = item.dataset.setName || '';
      const matches = !query || setCode.includes(query) || setName.includes(query);
      item.style.display = matches ? 'flex' : 'none';
    });
  });

  // Focus search
  setTimeout(() => searchInput.focus(), 50);

  // Swap handlers
  document.querySelectorAll('.swap-printing-option').forEach(option => {
    option.addEventListener('click', async () => {
      const toPrintingId = parseInt(option.dataset.printingId);
      closeModal();

      try {
        showLoading();
        // Remove from old printing — same finish, so the other finish is untouched
        await api.setOwnedPrintingQuantity(fromPrintingId, 0, isFoil, { condition });
        // Add to new printing, merging only with a row of the same finish and condition
        const existingOwned = ownership.ownedPrintings.find(
          op => op.printing_id === toPrintingId && !!op.is_foil === isFoil && (op.condition || '') === condition
        );
        const newQuantity = (existingOwned ? existingOwned.quantity : 0) + quantity;
        await api.setOwnedPrintingQuantity(toPrintingId, newQuantity, isFoil, { condition });

        showToast('Printing changed!', 'success', 2000);
        // Reload card detail
        await showCardDetail(cardId);
        hideLoading();
      } catch (error) {
        hideLoading();
        showToast('Failed to change printing', 'error');
        console.error('Swap printing error:', error);
      }
    });
  });
}

/**
 * Update the ownership checkbox on the browse grid
 */
function updateBrowseGridOwnership(cardId, isOwned) {
  const cardItem = document.querySelector(`.card-item[data-card-id="${cardId}"]`);
  if (!cardItem) return; // Card not in current browse view

  const ownershipBtn = cardItem.querySelector('.ownership-toggle-btn');
  if (!ownershipBtn) return;

  // Through the shared painter, so the accessible name follows the colour.
  // A tick that says "Owned" to the eye and "Not owned" to a screen reader is
  // worse than either on its own.
  paintOwnershipToggle(ownershipBtn, isOwned);
}

let browseDraggedCardId = null;
let browseDragPopupInitialized = false;

async function setupBrowseDragAndDrop() {
  // Get or create the drag popup
  let dragPopup = document.getElementById('browse-drag-popup');
  if (!dragPopup) {
    dragPopup = document.createElement('div');
    dragPopup.id = 'browse-drag-popup';
    dragPopup.className = 'drag-popup browse-drag-popup hidden';
    dragPopup.innerHTML = `
      <div class="drag-popup-title">Add to deck...</div>
      <div class="drag-popup-decks" id="drag-deck-zones"></div>
    `;
    document.body.appendChild(dragPopup);
  }

  // Setup drag events on card items
  document.querySelectorAll('.card-item[draggable="true"]:not([data-drag-bound])').forEach(item => {
    item.dataset.dragBound = '1';
    item.addEventListener('dragstart', async (e) => {
      // Don't allow drag if clicking the quick-add button
      if (e.target.classList.contains('quick-add-btn')) {
        e.preventDefault();
        return;
      }

      browseDraggedCardId = item.dataset.cardId;

      // Get the actual card image
      const cardImage = item.querySelector('.card-image');
      if (cardImage) {
        const isFirefox = navigator.userAgent.toLowerCase().includes('firefox');

        if (isFirefox) {
          // Firefox: Use canvas
          const canvas = document.createElement('canvas');
          canvas.width = 100;
          canvas.height = 140;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(cardImage, 0, 0, 100, 140);
          e.dataTransfer.setDragImage(canvas, 50, 70);
        } else {
          // Chrome: Use cloned image in DOM
          const dragImage = cardImage.cloneNode(false);
          dragImage.style.position = 'fixed';
          dragImage.style.top = '-500px';
          dragImage.style.left = '0';
          dragImage.style.width = '100px';
          dragImage.style.height = '140px';
          dragImage.style.objectFit = 'cover';
          dragImage.style.border = 'none';
          dragImage.style.borderRadius = '8px';
          dragImage.style.pointerEvents = 'none';
          dragImage.style.zIndex = '-1';
          document.body.appendChild(dragImage);

          e.dataTransfer.setDragImage(dragImage, 50, 70);

          // Clean up after drag ends
          item.addEventListener('dragend', function cleanup() {
            if (dragImage && dragImage.parentNode) {
              document.body.removeChild(dragImage);
            }
            item.removeEventListener('dragend', cleanup);
          }, { once: true });
        }
      }

      // Load decks and show popup
      await loadDecksForDrag();
      dragPopup.classList.remove('hidden');

      e.dataTransfer.effectAllowed = 'copy';
      e.dataTransfer.setData('text/plain', browseDraggedCardId);
    });

    item.addEventListener('dragend', (e) => {
      dragPopup.classList.add('hidden');

      // Clean up zone states
      document.querySelectorAll('.deck-drag-zone').forEach(zone => {
        zone.classList.remove('drag-over');
      });

      browseDraggedCardId = null;
    });
  });
}

async function loadDecksForDrag() {
  try {
    const result = await api.getDecks();
    const decks = result.decks;

    const deckZonesContainer = document.getElementById('drag-deck-zones');

    if (decks.length === 0) {
      deckZonesContainer.innerHTML = '<div style="padding: 2rem; text-align: center; color: var(--text-secondary);">Create a deck first</div>';
      return;
    }

    deckZonesContainer.innerHTML = decks.map(deck => `
      <div class="deck-drag-container">
        <div class="deck-drag-name">${deck.name}</div>
        <div class="deck-drag-zones-split">
          <div class="deck-drag-zone" data-deck-id="${deck.id}" data-is-sideboard="true">
            <div class="deck-drag-zone-label">Sideboard</div>
          </div>
          <div class="deck-drag-zone" data-deck-id="${deck.id}" data-is-sideboard="false">
            <div class="deck-drag-zone-label">Mainboard</div>
          </div>
        </div>
      </div>
    `).join('');

    // Re-attach handlers for deck zones
    setupDropZones();
  } catch (error) {
    console.error('Failed to load decks for drag:', error);
  }
}

function setupDropZones() {
  document.querySelectorAll('.deck-drag-zone').forEach(zone => {
    // Remove old listeners by cloning
    const newZone = zone.cloneNode(true);
    zone.parentNode.replaceChild(newZone, zone);

    newZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      newZone.classList.add('drag-over');
    });

    newZone.addEventListener('dragleave', (e) => {
      newZone.classList.remove('drag-over');
    });

    newZone.addEventListener('drop', async (e) => {
      e.preventDefault();
      newZone.classList.remove('drag-over');

      const deckId = newZone.dataset.deckId;
      const isSideboard = newZone.dataset.isSideboard === 'true';

      if (browseDraggedCardId) {
        await addCardToDeckFromBrowse(browseDraggedCardId, deckId, isSideboard);
      }
    });
  });
}

async function addCardToDeckFromBrowse(cardId, deckId, isSideboard) {
  try {
    showLoading();
    const result = await api.getCardPrintings(cardId);
    const printings = result.printings;

    if (printings.length === 0) {
      showToast('No printings found', 'warning');
      hideLoading();
      return;
    }

    await api.addCardToDeck(deckId, printings[0].id, 1, isSideboard);
    hideLoading();
    showToast(`Added to ${isSideboard ? 'sideboard' : 'mainboard'}!`, 'success', 2000);
  } catch (error) {
    hideLoading();
    showToast('Failed to add card', 'error');
  }
}

// Options for a condition <select>: blank ("not recorded") plus TCGplayer's scale.
function conditionOptions(selected) {
  return [`<option value=""${selected ? '' : ' selected'}>—</option>`]
    .concat(CONDITIONS.map((c) => `<option value="${c.code}"${c.code === selected ? ' selected' : ''}>${c.code} · ${c.label}</option>`))
    .join('');
}

/**
 * How many of a row's copies to regrade — "1 of my 4 NM is really LP".
 * Resolves to a count, or null when cancelled. Defaults to all of them, so
 * pressing Enter keeps the old whole-row behaviour.
 */
function askRegradeCount(have, to) {
  return new Promise((resolve) => {
    const label = conditionLabel(to) || 'not recorded';
    const overlay = document.createElement('div');
    overlay.className = 'modal';
    overlay.innerHTML = `
      <div class="modal-content modal-sm">
        <h2 style="margin-bottom: 0.75rem;">How many?</h2>
        <p style="margin-bottom: 0.75rem;">You hold ${have} copies here. How many should become <strong>${label}</strong>?</p>
        <div style="display: flex; gap: 0.5rem; align-items: center; margin-bottom: 1rem;">
          <input id="regrade-count" type="number" min="1" max="${have}" value="${have}" style="width: 6rem;" />
          <span>of ${have}</span>
        </div>
        <div class="modal-footer">
          <button class="btn btn-ghost" data-act="cancel">Cancel</button>
          <button class="btn btn-primary" data-act="ok">Change</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    const input = overlay.querySelector('#regrade-count');
    input.select();
    input.focus();

    const done = (val) => { overlay.remove(); resolve(val); };
    const submit = () => {
      const n = parseInt(input.value, 10);
      if (!Number.isInteger(n) || n < 1 || n > have) {
        input.focus();
        return;
      }
      done(n);
    };
    overlay.querySelector('[data-act="ok"]').addEventListener('click', submit);
    overlay.querySelector('[data-act="cancel"]').addEventListener('click', () => done(null));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) done(null); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') submit();
      if (e.key === 'Escape') done(null);
    });
  });
}

/** One finish of a printing on both sites: "TCGplayer $42.95 · Mana Pool NM $38.11". */
function finishPriceHtml(printing, isFoil) {
  if (!printing) return '';
  const finish = isFoil ? 'foil' : 'normal';
  const tcg = printing[`price_${finish}`];
  const manaPool = { nm: printing[`mp_nm_${finish}`], market: printing[`mp_market_${finish}`] };
  const ref = manaPoolReference(manaPool);
  const cmp = comparePrices(tcg, manaPool);
  return [
    tcg ? `TCGplayer $${tcg.toFixed(2)}` : '',
    ref ? `Mana Pool ${ref.basis === 'nm' ? 'NM' : 'market'} $${ref.price.toFixed(2)}` : '',
    cmp?.disagree
      ? `<span class="price-doubt" title="The two sites are far apart, so check before trusting either"><i class="ph ph-warning"></i> ${cmp.ratio.toFixed(1)}× apart</span>`
      : '',
  ].filter(Boolean).join(' · ');
}

/** The card page's price box. Names its printing: the page shows the cheapest one. */
function cardPricesHtml(printing) {
  const rows = [['Normal', false], ['Foil', true]]
    .map(([label, isFoil]) => [label, finishPriceHtml(printing, isFoil)])
    .filter(([, html]) => html);
  if (!rows.length) return '';
  const dates = [['TCGplayer', printing.price_updated_at], ['Mana Pool', printing.mp_updated_at]]
    .filter(([, at]) => at)
    .map(([site, at]) => `${site} ${formatPriceDate(at)}${isPriceDateStale(at) ? ' (out of date)' : ''}`);
  return `
    <div class="card-prices">
      <strong>Prices for ${printing.set_code.toUpperCase()} #${printing.collector_number || '?'}</strong>
      ${rows.map(([label, html]) => `<div class="card-prices-row">${label}: ${html}</div>`).join('')}
      <div class="card-prices-meta">TCGplayer is the average of recent sales; Mana Pool NM is the cheapest Near Mint copy for sale. Updated: ${dates.join(' · ')}</div>
    </div>`;
}
