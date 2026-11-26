/**
 * Wishlists page — cards you are not ready to buy yet.
 *
 * Nothing here is a need: readiness and the shopping list never see these
 * cards. "Price this list" opens the Shopping page's where-to-buy step on
 * one list without touching the wanted list; "Move to wanted list" is the
 * moment it becomes a decision to buy. See migration 055.
 */
import api from '../services/api.js';
import { showToast, debounce, confirmDialog } from '../utils/ui.js';
import { zoomButton } from '../utils/cardZoom.js';

const SELECTED_KEY = 'deckLotus.wishlist.selected';

let lists = [];
let current = null;          // the open list, with items
let selectedId = null;
const ticked = new Set();    // item ids ticked for "move to wanted"

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));
}

const money = (n) => `$${(Number(n) || 0).toFixed(2)}`;

function rememberSelected(id) {
  try { localStorage.setItem(SELECTED_KEY, String(id ?? '')); } catch { /* fine */ }
}

function readSelected() {
  try { return Number(localStorage.getItem(SELECTED_KEY)) || null; } catch { return null; }
}

export function setupWishlists() {
  window.addEventListener('page:wishlists', load);
  document.getElementById('wishlist-new')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = e.target.querySelector('input');
    const name = input.value.trim();
    if (!name) return;
    try {
      const created = await api.createWishlist({ name });
      input.value = '';
      selectedId = created.id;
      await load();
    } catch (error) {
      showToast('Could not create the wishlist: ' + error.message, 'error');
    }
  });
}

async function load() {
  try {
    ({ wishlists: lists = [] } = await api.getWishlists());
  } catch (error) {
    showToast('Could not load wishlists: ' + error.message, 'error');
    return;
  }
  if (selectedId == null) selectedId = readSelected();
  if (!lists.some((l) => l.id === selectedId)) selectedId = lists[0]?.id ?? null;
  renderLists();
  await openList(selectedId);
}

function renderLists() {
  const el = document.getElementById('wishlist-lists');
  if (!el) return;
  if (!lists.length) {
    el.innerHTML = '<p class="wishlist-muted">No wishlists yet. Name one above to start.</p>';
    return;
  }
  el.innerHTML = lists.map((l) => `
    <button type="button" class="wishlist-list-item ${l.id === selectedId ? 'active' : ''}" data-id="${l.id}" aria-current="${l.id === selectedId}">
      <span class="wishlist-list-name">${escapeHtml(l.name)}</span>
      <span class="wishlist-list-meta">${l.totalCards} card${l.totalCards === 1 ? '' : 's'} · ${money(l.totalValue)}</span>
    </button>
  `).join('');
  el.querySelectorAll('.wishlist-list-item').forEach((btn) => {
    btn.addEventListener('click', () => openList(Number(btn.dataset.id)));
  });
}

async function openList(id) {
  selectedId = id;
  rememberSelected(id);
  ticked.clear();
  const panel = document.getElementById('wishlist-detail');
  if (!panel) return;
  if (id == null) {
    current = null;
    panel.innerHTML = `
      <div class="wishlist-empty">
        <i class="ph ph-heart"></i>
        <h3>Cards you might buy, someday</h3>
        <p>A wishlist holds cards you are not ready to buy. They stay off the shopping list and out of deck readiness until you move them to your wanted list.</p>
      </div>`;
    return;
  }
  try {
    current = await api.getWishlist(id);
  } catch (error) {
    showToast('Could not open that wishlist: ' + error.message, 'error');
    return;
  }
  renderLists();
  renderDetail();
}

/** Refresh the open list and the sidebar totals after an edit. */
async function refresh() {
  try {
    ({ wishlists: lists = [] } = await api.getWishlists());
    current = await api.getWishlist(selectedId);
  } catch (error) {
    showToast('Could not refresh: ' + error.message, 'error');
    return;
  }
  for (const id of [...ticked]) if (!current.items.some((i) => i.id === id)) ticked.delete(id);
  renderLists();
  renderDetail();
}

function renderDetail() {
  const panel = document.getElementById('wishlist-detail');
  const list = current;
  const items = list.items;

  panel.innerHTML = `
    <div class="wishlist-head">
      <div class="wishlist-title">
        <h3>${escapeHtml(list.name)}</h3>
        <button type="button" class="btn-icon" data-act="rename" title="Rename"><i class="ph ph-pencil-simple"></i></button>
        <button type="button" class="btn-icon" data-act="delete" title="Delete this wishlist"><i class="ph ph-trash"></i></button>
      </div>
      <div class="wishlist-totals">
        <strong>${list.totalCards}</strong> card${list.totalCards === 1 ? '' : 's'} ·
        <strong>${money(list.totalValue)}</strong> at market
        ${list.unpriced ? `<span class="wishlist-muted">(${list.unpriced} unpriced)</span>` : ''}
      </div>
    </div>

    <div class="wishlist-actions">
      <button type="button" class="btn btn-primary btn-sm" data-act="price" ${items.length ? '' : 'disabled'}
              title="Compare stores and Mana Pool for this list, without putting it on your wanted list">
        <i class="ph ph-magnifying-glass-plus btn-icon"></i> Price this list
      </button>
      <button type="button" class="btn btn-secondary btn-sm" data-act="move" ${items.length ? '' : 'disabled'}>
        <i class="ph ph-shopping-cart btn-icon"></i> <span data-move-label>Move all to wanted list</span>
      </button>
      <label class="wishlist-keep" title="Leave the cards on this wishlist as well"><input type="checkbox" data-keep /> Keep a copy here</label>
    </div>

    <div class="wishlist-add">
      <div class="wishlist-search">
        <input type="text" id="wishlist-search" placeholder="Search for a card to add…" autocomplete="off" />
        <div id="wishlist-search-results" class="search-results hidden"></div>
      </div>
      <details class="wishlist-paste">
        <summary>Paste a list</summary>
        <textarea id="wishlist-paste-text" rows="6" placeholder="1 Lightning Bolt&#10;2 Counterspell (MH2) 267&#10;1 FDN 1"></textarea>
        <button type="button" class="btn btn-secondary btn-sm" data-act="paste">Add lines</button>
        <div id="wishlist-paste-result" class="wishlist-muted"></div>
      </details>
    </div>

    ${items.length ? `
      <div class="wishlist-table" role="table">
        <div class="wishlist-row wishlist-row-head" role="row">
          <span><input type="checkbox" data-tick-all aria-label="Tick every card" /></span>
          <span>Card</span><span>Qty</span><span>Each</span><span>Note</span><span></span>
        </div>
        ${items.map(rowHtml).join('')}
      </div>
    ` : '<p class="wishlist-muted">This list is empty. Search or paste above, or use the heart on Browse Cards and EDHREC.</p>'}
  `;

  wireDetail(panel);
  updateMoveLabel(panel);
}

function rowHtml(item) {
  return `
    <div class="wishlist-row" role="row" data-item="${item.id}">
      <span><input type="checkbox" data-tick="${item.id}" ${ticked.has(item.id) ? 'checked' : ''} aria-label="Tick ${escapeHtml(item.name)}" /></span>
      <span class="wishlist-card">
        ${zoomButton(item.imageUrl, item.name)}
        <span>
          <strong>${escapeHtml(item.name)}</strong>${item.isFoil ? ' <span class="wishlist-foil">foil</span>' : ''}
          <small>${escapeHtml(item.setCode)} ${escapeHtml(item.collectorNumber)}${item.owned ? ` · <span class="wishlist-owned">you own ${item.owned}</span>` : ''}</small>
        </span>
      </span>
      <span class="wishlist-qty">
        <button class="btn-icon" data-step="${item.quantity - 1}" title="One fewer"><i class="ph ph-minus"></i></button>
        <span>${item.quantity}</span>
        <button class="btn-icon" data-step="${item.quantity + 1}" title="One more"><i class="ph ph-plus"></i></button>
      </span>
      <span>${item.price != null ? money(item.price) : '<span class="wishlist-muted">—</span>'}</span>
      <span><input type="text" class="wishlist-note" data-note value="${escapeHtml(item.note || '')}" placeholder="Why?" maxlength="500" /></span>
      <span><button class="btn-icon" data-remove title="Take off this wishlist"><i class="ph ph-x"></i></button></span>
    </div>`;
}

function updateMoveLabel(panel) {
  const label = panel.querySelector('[data-move-label]');
  if (label) label.textContent = ticked.size ? `Move ${ticked.size} to wanted list` : 'Move all to wanted list';
  const all = panel.querySelector('[data-tick-all]');
  if (all) all.checked = current.items.length > 0 && ticked.size === current.items.length;
}

function wireDetail(panel) {
  panel.querySelector('[data-act="rename"]')?.addEventListener('click', async () => {
    const name = window.prompt('Rename wishlist', current.name);
    if (!name || !name.trim() || name.trim() === current.name) return;
    try {
      await api.updateWishlist(current.id, { name: name.trim() });
      await refresh();
    } catch (error) {
      showToast(error.message, 'error');
    }
  });

  panel.querySelector('[data-act="delete"]')?.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: `Delete "${escapeHtml(current.name)}"?`,
      message: `Its ${current.totalCards} card${current.totalCards === 1 ? '' : 's'} come off with it. Nothing in your collection or wanted list changes.`,
      confirmText: 'Delete wishlist',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteWishlist(current.id);
      selectedId = null;
      await load();
    } catch (error) {
      showToast(error.message, 'error');
    }
  });

  panel.querySelector('[data-act="price"]')?.addEventListener('click', () => {
    window.dispatchEvent(new CustomEvent('shopping:price-wishlist', { detail: { id: current.id, name: current.name } }));
  });

  panel.querySelector('[data-act="move"]')?.addEventListener('click', async () => {
    const keep = panel.querySelector('[data-keep]')?.checked;
    const itemIds = ticked.size ? [...ticked] : null;
    const count = itemIds ? itemIds.length : current.items.length;
    try {
      const result = await api.moveWishlistToWanted(current.id, { itemIds, keep });
      showToast(`Moved ${result.copies} card${result.copies === 1 ? '' : 's'} to your wanted list${keep ? ' (kept here too)' : ''}`, 'success', 6000, {
        action: { label: 'View list', onClick: () => window.dispatchEvent(new CustomEvent('shopping:open-list')) },
      });
      ticked.clear();
      await refresh();
    } catch (error) {
      showToast(`Could not move ${count} card${count === 1 ? '' : 's'}: ${error.message}`, 'error');
    }
  });

  panel.querySelector('[data-tick-all]')?.addEventListener('change', (e) => {
    ticked.clear();
    if (e.target.checked) current.items.forEach((i) => ticked.add(i.id));
    panel.querySelectorAll('[data-tick]').forEach((box) => { box.checked = e.target.checked; });
    updateMoveLabel(panel);
  });

  panel.querySelectorAll('.wishlist-row[data-item]').forEach((row) => {
    const itemId = Number(row.dataset.item);
    row.querySelector('[data-tick]')?.addEventListener('change', (e) => {
      if (e.target.checked) ticked.add(itemId); else ticked.delete(itemId);
      updateMoveLabel(panel);
    });
    row.querySelectorAll('[data-step]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await api.updateWishlistItem(itemId, { quantity: Number(btn.dataset.step) });
          await refresh();
        } catch (error) {
          showToast(error.message, 'error');
        }
      });
    });
    row.querySelector('[data-remove]')?.addEventListener('click', async () => {
      try {
        await api.removeWishlistItem(itemId);
        await refresh();
      } catch (error) {
        showToast(error.message, 'error');
      }
    });
    row.querySelector('[data-note]')?.addEventListener('change', async (e) => {
      try {
        await api.updateWishlistItem(itemId, { note: e.target.value });
      } catch (error) {
        showToast('Could not save the note: ' + error.message, 'error');
      }
    });
  });

  // Search to add — the same search the shopping page's box uses.
  const search = panel.querySelector('#wishlist-search');
  const results = panel.querySelector('#wishlist-search-results');
  const run = debounce(async () => {
    const q = search.value.trim();
    if (q.length < 2) { results.classList.add('hidden'); return; }
    try {
      const { cards = [] } = await api.searchForInventoryAdd(q);
      results.innerHTML = cards.length ? cards.map((c) => `
        <div class="search-result-item" data-card-id="${c.card_id}" data-printing-id="${c.cheapest_printing_id || ''}">
          <strong>${escapeHtml(c.name)}</strong>
          ${c.total_owned ? `<span class="wishlist-owned">own ${c.total_owned}</span>` : ''}
        </div>`).join('') : '<div class="search-result-item">No cards found</div>';
      results.classList.remove('hidden');
      results.querySelectorAll('[data-card-id]').forEach((el) => {
        el.addEventListener('click', async () => {
          const body = el.dataset.printingId ? { printingId: Number(el.dataset.printingId) } : { cardId: Number(el.dataset.cardId) };
          try {
            const { added } = await api.addWishlistItem(current.id, body);
            showToast(`Added ${added.name}`, 'success', 1500);
            await refresh();
          } catch (error) {
            showToast('Could not add that card: ' + error.message, 'error');
          }
        });
      });
    } catch (error) {
      console.error('Wishlist search failed:', error);
    }
  }, 250);
  search?.addEventListener('input', run);

  panel.querySelector('[data-act="paste"]')?.addEventListener('click', async () => {
    const textarea = panel.querySelector('#wishlist-paste-text');
    const text = textarea.value.trim();
    if (!text) return showToast('Paste some card lines first', 'warning');
    try {
      const result = await api.addWishlistItemsBulk(current.id, text);
      await refresh();
      const out = document.getElementById('wishlist-paste-result');
      if (out && result.unresolved.length) {
        out.innerHTML = `Added ${result.added.length} of ${result.parsed}. Could not match: ${result.unresolved.map((u) => escapeHtml(u.line || u.name)).join(', ')}`;
        document.querySelector('.wishlist-paste')?.setAttribute('open', '');
      } else {
        showToast(`Added ${result.added.length} line${result.added.length === 1 ? '' : 's'}`, 'success');
      }
    } catch (error) {
      showToast('Could not add those cards: ' + error.message, 'error');
    }
  });
}
