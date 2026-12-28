/**
 * The formats a card may lead a deck in, from MTGJSON's leadership skills.
 *
 * Nearly every creature carries a skills object, most of them saying only
 * `pauper_commander: true` — so the object being present means nothing, and
 * each flag has to be read. Returns [] when the card cannot lead anything.
 */
const FORMATS = [
  ['commander', 'Commander'],
  ['brawl', 'Brawl'],
  ['oathbreaker', 'Oathbreaker'],
  ['pauper_commander', 'Pauper Commander'],
  ['predh', 'Pre-EDH'],
];

export function commanderFormats(leadershipSkills) {
  if (!leadershipSkills) return [];
  try {
    const skills = typeof leadershipSkills === 'string' ? JSON.parse(leadershipSkills) : leadershipSkills;
    return FORMATS.filter(([key]) => skills?.[key] === true).map(([, label]) => label);
  } catch {
    return [];
  }
}
