import api from '../services/api.js';
import { confirmDialog, showToast } from './ui.js';

/**
 * The ownership tick, and the question it has to ask before it destroys
 * anything.
 *
 * Pressing this button while a card is owned does not remove *a* copy — it
 * removes every printing and every finish of that card, whatever the
 * quantities were. Sixteen copies of Mountain across five rows is one press.
 * The button is 32px (16px in the deck builder's compact view), rendered fifty
 * times a page, and has no undo.
 *
 * The server is the thing that actually refuses: a request without
 * `confirmRemoveAll` comes back with `requiresConfirmation` and the counts,
 * having written nothing. This helper turns that into the prompt, and exists
 * once because Browse Cards and the deck builder both wire the same button and
 * had drifted into two copies of the same handler.
 *
 * Returns `{ owned, changed }`. `changed: false` means the user backed out and
 * the caller should leave its button exactly as it was — the state on screen
 * is still the truth.
 */
export async function toggleOwnership(cardId, cardName = 'this card') {
  const first = await api.toggleCardOwnership(cardId);

  if (!first.requiresConfirmation) {
    showToast(first.owned ? 'Added to collection' : 'Removed from collection', 'success', 1500);
    return { owned: first.owned, changed: true };
  }

  const copies = first.copyCount;
  const printings = first.printingCount;
  const foils = first.foilCount;

  // The numbers are the whole point of the prompt. "Are you sure?" over a
  // collection you cannot see the size of is not a question anyone can answer.
  const parts = [
    `${copies} cop${copies === 1 ? 'y' : 'ies'}`,
    `${printings} printing${printings === 1 ? '' : 's'}`,
  ];
  if (foils > 0) parts.push(`${foils} foil${foils === 1 ? '' : 's'}`);

  const ok = await confirmDialog({
    title: `Remove all of ${cardName}?`,
    message: `This deletes ${parts.join(', ')} from your collection. `
      + 'To remove a single copy, use the card page instead.',
    confirmText: `Remove all ${copies}`,
    cancelText: 'Keep them',
    danger: true,
  });

  if (!ok) return { owned: true, changed: false };

  const removed = await api.toggleCardOwnership(cardId, { confirmRemoveAll: true });
  showToast(`Removed ${copies} cop${copies === 1 ? 'y' : 'ies'} from collection`, 'success', 2500);
  return { owned: removed.owned, changed: true };
}

/**
 * The deck builder's version of the press. Its dot means "free for this
 * deck" — owned and not held by a deck at least as committed — so the press
 * follows that, not plain ownership. Green takes away *one* copy, never every
 * printing: the rest may be sitting in other decks, and wiping them made each
 * of those decks read as short. Grey adds one, even when the card is owned,
 * because the copies owned are in use elsewhere. `printingId`/`isFoil` name
 * the copy the deck lists, which the server uses first.
 *
 * A borrowed card is not the user's to add or remove. Green with no copy of
 * their own changes nothing, and grey asks first, because recording the
 * lender's card here would count it in two collections.
 *
 * Returns `{ changed }`; the caller reads availability back from the deck,
 * since it depends on every other deck too.
 */
export async function toggleOwnershipOneCopy(cardId, cardName = 'this card', { available, printingId, isFoil, borrowedFrom = [] } = {}) {
  const lenders = borrowedFrom.join(', ');

  if (!available && lenders) {
    const ok = await confirmDialog({
      title: `Add your own ${cardName}?`,
      message: `You are borrowing this card from ${lenders}, and it already counts for your decks. `
        + 'Only add a copy if you own another one.',
      confirmText: 'Add my own copy',
      cancelText: 'Cancel',
    });
    if (!ok) return { changed: false };
  }

  const result = await api.toggleCardOwnership(cardId, available
    ? { removeOne: true, printingId, isFoil }
    : { addOne: true, printingId, isFoil });

  if (result.nothingToRemove) {
    showToast(lenders
      ? `${cardName} is borrowed from ${lenders}, so there is no copy of yours to remove`
      : `You own no copy of ${cardName} to remove`, 'info', 3000);
    return { changed: false };
  }

  const n = result.copyCount;
  if (result.removedOne) {
    showToast(n > 0
      ? `Removed one ${cardName} (${n} left in collection)`
      : `Removed ${cardName} from collection`, 'success', 2000);
  } else {
    showToast(n > 1
      ? `Added one ${cardName} (${n} in collection)`
      : `Added ${cardName} to collection`, 'success', 2000);
  }
  return { changed: true };
}

/**
 * The button's own markup, so its accessible name and its state cannot drift
 * between the four places it is rendered.
 *
 * It used to be an empty 32px circle whose only state signal was a background
 * colour — a screen reader read fifty anonymous buttons, and red/green
 * colourblind users could not tell owned from unowned at all. This is the
 * control that decides whether you own a card, so it says so: a name that
 * names the card and the action, `aria-pressed` for the state, and a `title`
 * for the pointer.
 *
 * The icon differs by state as well as the colour (a filled tick versus an
 * empty ring), which is the part that survives being unable to see the hue.
 */
export function ownershipToggleAttrs(card, { isOwned = card.is_owned, deckDot = false } = {}) {
  const name = card.name || 'this card';
  const lenders = deckDot ? (card.borrowed_from || []).join(', ') : '';
  // With only a borrowed copy there is nothing the press could remove.
  const label = lenders && isOwned && !card.is_owned
    ? `Available: ${name}. Borrowed from ${lenders}.`
    : toggleLabel(name, isOwned, deckDot) + (lenders ? ` Borrowed from ${lenders}.` : '');

  return `data-card-id="${card.id ?? card.card_id}" data-card-name="${escapeAttr(name)}"`
    + ` aria-pressed="${isOwned ? 'true' : 'false'}" aria-label="${escapeAttr(label)}"`
    + ` title="${escapeAttr(label)}"`
    + (deckDot ? ' data-deck-dot="true"' : '');
}

function toggleLabel(name, isOwned, deckDot) {
  if (deckDot) {
    return isOwned
      ? `Available: ${name}. Removes one copy from your collection.`
      : `Not available for this deck: ${name}. Adds one copy to your collection.`;
  }
  return isOwned
    ? `Owned: ${name}. Removes every copy from your collection.`
    : `Not owned: ${name}. Adds one copy to your collection.`;
}

function escapeAttr(value) {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/**
 * Repaint a toggle after a successful change. Colour, icon and the accessible
 * name move together — the name going stale is the failure nobody would see.
 */
export function paintOwnershipToggle(buttonEl, isOwned) {
  const name = buttonEl.dataset.cardName || 'this card';
  const label = toggleLabel(name, isOwned, buttonEl.dataset.deckDot === 'true');

  buttonEl.classList.toggle('owned', isOwned);
  buttonEl.style.background = isOwned
    ? 'rgb(var(--success-rgb) / 0.9)'
    : 'rgb(var(--scrim-rgb) / 0.8)';
  buttonEl.innerHTML = isOwned
    ? '<i class="ph-fill ph-check-circle"></i>'
    : '<i class="ph ph-circle"></i>';
  buttonEl.setAttribute('aria-pressed', isOwned ? 'true' : 'false');
  buttonEl.setAttribute('aria-label', label);
  buttonEl.setAttribute('title', label);
}
