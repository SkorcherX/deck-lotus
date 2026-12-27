/**
 * The large card image shown while the mouse is over a card, in the shared
 * #card-preview element. Used by the deck builder and the EDHREC page.
 *
 * Whether to show it is decided per event, from the pointer that caused it,
 * and never from `maxTouchPoints` or `ontouchstart`: a Windows PC with a
 * touchscreen or pen reports touch points while being used with a mouse, and
 * that check silently turned the preview off there. A tap still does nothing.
 */
const PREVIEW_WIDTH = 250;
const PREVIEW_HEIGHT = Math.round(PREVIEW_WIDTH * 680 / 488);
const MARGIN = 8;

/** Can the pointer behind this event hover? Pass a pointer event. */
export const isHoverPointer = (e) => e.pointerType !== 'touch';

/**
 * @param {string} url     card image, any Scryfall size
 * @param {Element} anchor what is being hovered
 * @param {'over'|'beside'} placement
 *   over: bottom-left corners lined up, growing up and right from a thumbnail,
 *   so it covers rows already read and never the names below.
 *   beside: to the right of a text link (left if there is no room), so the
 *   row stays readable.
 */
export function showCardPreview(url, anchor, placement = 'over') {
  const preview = document.getElementById('card-preview');
  const img = document.getElementById('card-preview-img');
  if (!url || !preview || !img) return;

  // The normal image is usually cached and shows at once; the large one
  // replaces it when it arrives. Setting the large one directly left the
  // *previous* card on screen until the download finished.
  const large = url.replace('/normal/', '/large/');
  img.src = url;
  img.dataset.want = large;
  if (large !== url) {
    const loader = new Image();
    loader.onload = () => { if (img.dataset.want === large) img.src = large; };
    loader.src = large;
  }

  const box = anchor.getBoundingClientRect();
  let left = box.left;
  let top = box.bottom - PREVIEW_HEIGHT;
  if (placement === 'beside') {
    left = box.right + 16;
    if (left + PREVIEW_WIDTH > window.innerWidth - MARGIN) left = box.left - PREVIEW_WIDTH - 16;
    top = box.top + box.height / 2 - PREVIEW_HEIGHT / 2;
  }

  const clamp = (value, max) => Math.max(MARGIN, Math.min(value, max - MARGIN));
  preview.style.left = `${clamp(left, window.innerWidth - PREVIEW_WIDTH)}px`;
  preview.style.top = `${clamp(top, window.innerHeight - PREVIEW_HEIGHT)}px`;
  preview.style.right = 'auto';
  preview.classList.remove('hidden');
}

export function hideCardPreview() {
  document.getElementById('card-preview')?.classList.add('hidden');
  const img = document.getElementById('card-preview-img');
  if (img) delete img.dataset.want;
}
