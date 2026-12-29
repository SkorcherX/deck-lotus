/**
 * "Ask to borrow or trade" — a dialog for one card another user holds.
 *
 * Sends the same requests the trade shop does (a loan request, or a shopping
 * request the owner answers by giving the card, or by picking something of
 * yours in return), so nothing moves
 * until the owner agrees. Owners and copies are read fresh when it opens: a
 * page can sit open long enough for a copy to be lent to somebody else.
 */
import api from '../services/api.js';
import { showLoading, hideLoading, showToast } from './ui.js';

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));
}

/** `ownerId` starts on that person's copy; without it, the first one listed. */
export async function askOwner({ cardId, cardName, ownerId = null }) {
  let owners;
  showLoading();
  try {
    ({ otherOwners: owners = [] } = await api.getCardOwnershipAndUsage(cardId));
  } catch (error) {
    showToast(error.message || 'Could not see who owns this card', 'error');
    return;
  } finally {
    hideLoading();
  }

  const copies = owners.flatMap((o) => o.printings
    .filter((p) => p.available > 0)
    .map((p) => ({ ...p, userId: o.userId, username: o.username })));
  if (!copies.length) {
    showToast(`Nobody has a copy of ${cardName} to spare any more`, 'warning');
    return;
  }

  const first = Math.max(0, copies.findIndex((c) => c.userId === ownerId));
  const overlay = document.createElement('div');
  overlay.className = 'modal';
  overlay.innerHTML = `
    <div class="modal-content modal-sm confirm-dialog edhrec-deck-picker" role="dialog" aria-modal="true" aria-labelledby="ask-owner-title">
      <h2 id="ask-owner-title">Ask for ${escapeHtml(cardName)}</h2>
      <p>Nothing moves until the owner agrees.</p>
      <div class="edhrec-deck-list" role="radiogroup" aria-label="Whose copy">
        ${copies.map((c, i) => `
          <label class="edhrec-deck-option">
            <input type="radio" name="ask-copy" value="${i}" ${i === first ? 'checked' : ''}>
            <span>
              <strong>${escapeHtml(c.username)}</strong>
              <span class="edhrec-muted">${escapeHtml(c.set_name || c.set_code)} · ${escapeHtml(c.set_code.toUpperCase())} #${escapeHtml(c.collector_number || '?')}${c.is_foil ? ' · Foil' : ''} · ${c.available} available</span>
            </span>
          </label>`).join('')}
      </div>
      <div class="ask-owner-fields">
        <label>How many <input type="number" data-field="quantity" min="1" value="1" /></label>
        <label>Note <input type="text" data-field="note" maxlength="200" placeholder="Optional" /></label>
      </div>
      <div class="modal-footer">
        <button type="button" class="btn btn-ghost" data-act="cancel">Cancel</button>
        <button type="button" class="btn btn-secondary" data-act="trade" title="Yours to keep. They can give it to you, or pick something of yours in return">Ask to keep</button>
        <button type="button" class="btn btn-primary" data-act="borrow" title="It stays theirs, and you give it back">Ask to borrow</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  const quantity = overlay.querySelector('[data-field="quantity"]');
  const chosen = () => copies[Number(overlay.querySelector('[name="ask-copy"]:checked').value)];
  const syncMax = () => {
    quantity.max = chosen().available;
    if (Number(quantity.value) > chosen().available) quantity.value = chosen().available;
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const close = () => {
    overlay.remove();
    document.removeEventListener('keydown', onKey);
  };

  const send = async (kind) => {
    if (!quantity.reportValidity()) return;
    const copy = chosen();
    const items = [{ printingId: copy.printing_id, isFoil: !!copy.is_foil, quantity: Number(quantity.value) || 1 }];
    const note = overlay.querySelector('[data-field="note"]').value.trim() || null;
    const buttons = overlay.querySelectorAll('[data-act]');
    buttons.forEach((b) => { b.disabled = true; });
    try {
      if (kind === 'borrow') await api.requestLoans(copy.userId, items, note);
      else await api.createTradeRequest(copy.userId, items, note);
      close();
      const page = kind === 'borrow' ? 'loans' : 'trades';
      window.dispatchEvent(new CustomEvent(`${page}:changed`));
      showToast(
        kind === 'borrow'
          ? `Asked ${copy.username} to lend you ${cardName}`
          : `Asked ${copy.username} for ${cardName}. They can give it to you, or pick something of yours in return`,
        'success', 6000,
        { action: { label: `View ${page}`, onClick: () => window.dispatchEvent(new CustomEvent('navigate', { detail: { page } })) } }
      );
    } catch (error) {
      buttons.forEach((b) => { b.disabled = false; });
      showToast(error.message || 'Could not send the request', 'error');
    }
  };

  overlay.addEventListener('change', (e) => { if (e.target.name === 'ask-copy') syncMax(); });
  overlay.addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'cancel' || e.target === overlay) close();
    else if (act) send(act);
  });
  document.addEventListener('keydown', onKey);
  syncMax();
  overlay.querySelector('[name="ask-copy"]:checked').focus();
}
