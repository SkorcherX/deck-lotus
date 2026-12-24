// When a price was fetched. The server stores SQLite UTC stamps
// ("2026-12-24 12:00:05") with no zone, which a browser would read as local.
const parse = (stamp) => new Date(stamp.replace(' ', 'T') + 'Z');

export const formatPriceDate = (stamp) =>
  parse(stamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

/** Prices refresh daily, so two missed days means something is wrong. */
export const isPriceDateStale = (stamp) => Date.now() - parse(stamp) > 2 * 86400000;
