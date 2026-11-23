/**
 * "Which wishlist?" — a small popover shared by every page with a Wishlist
 * button. Lists the user's wishlists (last used first) and offers a new one.
 * Resolves to `{ id, name }`, or null if dismissed.
 */
import api from '../services/api.js';
import { popover, showToast } from './ui.js';

const LAST_KEY = 'deckLotus.wishlist.last';

function lastUsed() {
  try { return Number(localStorage.getItem(LAST_KEY)) || null; } catch { return null; }
}

function remember(id) {
  try { localStorage.setItem(LAST_KEY, String(id)); } catch { /* not remembered */ }
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));
}

export async function pickWishlist(anchorEl) {
  let lists = [];
  try {
    ({ wishlists: lists = [] } = await api.getWishlists());
  } catch (error) {
    showToast('Could not load your wishlists: ' + error.message, 'error');
    return null;
  }
  const last = lastUsed();
  lists.sort((a, b) => (b.id === last) - (a.id === last));

  return new Promise((resolve) => {
    const content = document.createElement('div');
    content.className = 'wishlist-picker';
    content.innerHTML = `
      <div class="wishlist-picker-title">Add to wishlist</div>
      ${lists.map((l) => `
        <button type="button" class="wishlist-picker-item" data-id="${l.id}">
          <i class="ph ph-heart"></i><span>${escapeHtml(l.name)}</span>
          <small>${l.totalCards}</small>
        </button>`).join('')}
      <form class="wishlist-picker-new">
        <input type="text" maxlength="80" placeholder="${lists.length ? 'Or a new list…' : 'Name your first wishlist'}" aria-label="New wishlist name" />
        <button type="submit" class="btn btn-sm btn-primary">Create</button>
      </form>
    `;

    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (value) remember(value.id);
      pop.close();
      resolve(value);
    };

    const pop = popover(anchorEl, content, { align: 'right' });
    // popover() closes itself on outside click / Esc; treat that as cancel.
    const observer = new MutationObserver(() => {
      if (!document.body.contains(pop.el)) {
        observer.disconnect();
        if (!settled) { settled = true; resolve(null); }
      }
    });
    observer.observe(document.body, { childList: true });

    content.querySelectorAll('.wishlist-picker-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        const list = lists.find((l) => l.id === Number(btn.dataset.id));
        finish({ id: list.id, name: list.name });
      });
    });
    content.querySelector('form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = content.querySelector('input').value.trim();
      if (!name) return;
      try {
        const created = await api.createWishlist({ name });
        finish({ id: created.id, name: created.name });
      } catch (error) {
        showToast('Could not create the wishlist: ' + error.message, 'error');
      }
    });
    (content.querySelector('.wishlist-picker-item') || content.querySelector('input')).focus();
  });
}
