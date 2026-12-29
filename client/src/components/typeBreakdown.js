/**
 * The "Card Types" stat: a row per type that opens to its average mana value
 * and how many cards sit at each cost. Used by the deck page and by a shared
 * deck, which has no filtering and so passes no `onPick`.
 */
import { typeBreakdown, pluralType } from '../../../src/shared/typeBreakdown.js';
import { cmcColor } from '../utils/theme.js';

const fixed = (n) => String(Number(n.toFixed(1)));

function details(entry, active, clickable) {
  if (entry.type === 'Land') {
    return `<div class="type-facts"><span><strong>${entry.basics}</strong> basic</span><span><strong>${entry.nonbasics}</strong> nonbasic</span></div>`;
  }

  const most = Math.max(...entry.costs.map((c) => c.count));
  const tag = clickable ? 'button' : 'div';

  return `
    <div class="type-facts">
      <span>Average mana cost <strong>${entry.average.toFixed(2)}</strong></span>
      ${entry.averagePower != null
        ? `<span title="Average power and toughness, leaving out creatures with a * in either">Average size <strong>${fixed(entry.averagePower)} / ${fixed(entry.averageToughness)}</strong></span>`
        : ''}
    </div>
    ${entry.costs.map(({ cmc, count }) => {
      const on = active?.type === entry.type && active.cmc === cmc;
      const words = `${count} ${pluralType(entry.type, count).toLowerCase()} at mana cost ${cmc}`;
      return `
        <${tag} class="type-cost-row ${on ? 'filtered' : ''}" ${clickable
          ? `type="button" data-type="${entry.type}" data-cmc="${cmc}" aria-pressed="${on}" aria-label="${words}" title="${words}. Click to ${on ? 'show the whole deck' : 'show only these'}"`
          : `title="${words}"`}>
          <span class="type-cost-value" style="background:${cmcColor(cmc)}">${cmc}</span>
          <span class="type-cost-track"><span class="type-cost-fill" style="width:${(count / most) * 100}%;background:${cmcColor(cmc)}"></span></span>
          <span class="type-cost-count">${count}</span>
        </${tag}>`;
    }).join('')}`;
}

/**
 * `open` is a Set of type names the caller keeps, so rows stay open when the
 * panel is redrawn after an edit or a filter click.
 */
export function renderTypeBreakdown(el, cards, { open, active = null, onPick = null }) {
  el.innerHTML = `
    <div class="type-list">
      ${typeBreakdown(cards).map((entry) => `
        <details class="type-group" data-group="${entry.type}" ${open.has(entry.type) ? 'open' : ''}>
          <summary class="type-list-item">
            <i class="ph ph-caret-right type-caret" aria-hidden="true"></i>
            <span class="type-name">${entry.type}</span>
            <span class="type-stats">${entry.count} (${entry.percent.toFixed(1)}%)</span>
          </summary>
          <div class="type-details">${details(entry, active, !!onPick)}</div>
        </details>`).join('')}
    </div>`;

  el.querySelectorAll('.type-group').forEach((group) => {
    group.addEventListener('toggle', () => {
      if (group.open) open.add(group.dataset.group);
      else open.delete(group.dataset.group);
    });
  });

  if (onPick) {
    el.querySelectorAll('button.type-cost-row').forEach((row) => {
      row.addEventListener('click', () => onPick({ type: row.dataset.type, cmc: Number(row.dataset.cmc) }));
    });
  }
}
