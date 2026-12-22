/**
 * Passwords people pick first, and that attackers try first (from public breach-frequency lists),
 * plus the obvious ones for this product. Compared case-insensitively, ignoring digits and symbols
 * at the end ("Password2026!" is "password").
 */
const LIST = `password passw0rd p@ssword p@ssw0rd qwerty qwertyuiop asdfgh asdfghjkl zxcvbnm 123456 1234567 12345678 123456789 1234567890 0987654321
111111 000000 abc123 iloveyou admin administrator welcome letmein monkey dragon football baseball hockey soccer
sunshine princess master shadow superman batman trustno1 starwars whatever freedom secret login changeme default
summer winter spring autumn canada toronto montreal vancouver calgary ottawa edmonton winnipeg quebec
lifeguard swimming pool aquatics recreation flexcity flexcityhq headquarters municipal cityhall staff employee
maple leafs canucks oilers flames jets senators habs`;

const COMMON = new Set(LIST.split(/\s+/).filter(Boolean));
const core = (p: string) => p.toLowerCase().replace(/[^a-z]+$/, '').replace(/^[^a-z]+/, '');

/** Job and system words, refused as a word of their own (owner decision 4): "guard-paddle-42", not "safeguard-42". */
const JOB_WORDS = new Set('admin root supervisor guard lifeguard hr steward frontdesk waterworks dev staging prod production operator'.split(' '));
/** FH's own names, refused anywhere. The longer one contains the shorter. */
const PRODUCT = 'flexcity';
const GENERIC = /^(city|ville|of|de|du|la|le|the|town|municipality|county|district|regional|inc|ltd)$/;
/** A text's words and numbers: accents and case ignored, "River42 Bend" is river, 42, bend. */
const tokens = (v: string): string[] => v.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().match(/[a-z]+|\d+/g) ?? [];
/** Whether some whole words of `text`, next to each other, spell `name`: written apart or together. */
function spells(text: string[], name: string): boolean {
  for (let from = 0; from < text.length; from++) {
    let run = '';
    for (let k = from; k < text.length && run.length < name.length; k++) {
      run += text[k]!;
      if (run === name) return true;
    }
  }
  return false;
}
/** What an organization calls itself around its place name: "City of", "County", "Municipalité de". */
const ORG = '(?:(?:regional|district|resort|rural|metropolitan|specialized|island) (?:municipality|district)|(?:municipal|improvement) district|(?:summer|resort|northern|organized|regional) (?:village|hamlet)|united counties|charter community|municipalite regionale(?: de comte)?|village (?:nordique|cri|naskapi)|cantons unis|communaute (?:rurale|regionale|metropolitaine)|agglomeration|region|first nation|m r c|r m|m d|rm|md|corporation|city|town|village|township|municipality|district|county|hamlet|parish|ville|cite|municipalite|canton|paroisse|comte|mrc)';
const LEAD = new RegExp(`^(?:(?:the|la|le) )?${ORG} (?:of|de|du|des|d) (?=.)`);
const ARTICLE = new RegExp(`^(?:the|la|le) (?=${ORG} )`);
const TRAIL = new RegExp(`(?<=.) ${ORG}$`);
const NOT_A_PLACE = new RegExp(`^(?:${ORG}|of|de|du|des|d|la|le|l|the|regional|\\d+)$`);
/**
 * What a city goes by, joined: its full name, its place name ("The Corporation of the City of X",
 * "X County" and "Ville de X" are X; the words inside X stay) and its subdomain. Not one made only
 * of organization words and numbers.
 */
function cityNames(c: { name: string; subdomain: string }): string[] {
  const full = tokens(c.name).join(' ');
  // "Rural Municipality of X No. 344", "City of X, BC" and "Ville de X (Québec)" are X too.
  let place = tokens(c.name.replace(/(?<=.)[,(].*$/, '')).join(' ').replace(/(?<=.) no \d+$/, '');
  const names = [full, place, place.replace(ARTICLE, '')];
  while (LEAD.test(place)) names.push((place = place.replace(LEAD, '')), place.replace(ARTICLE, ''));
  while (TRAIL.test(place)) names.push((place = place.replace(TRAIL, '')));
  return [...names, place.replace(/^l (?=.)/, ''), tokens(c.subdomain).join(' ')].filter((n) => n.split(' ').some((w) => !NOT_A_PLACE.test(w))).map((n) => n.replaceAll(' ', '')).filter((n) => n.length >= 3);
}

/**
 * True when the password uses a job word as a word of its own, a city's name or subdomain as whole
 * words (apart or together: "new-westminster", "NewWestminster"), or FH's name anywhere (owner
 * decision 4). The person's own city is refused anywhere: isPersonalPassword.
 */
export function hasBlockedWord(password: string, cities: Array<{ name: string; subdomain: string }>): boolean {
  if (fold(password).includes(PRODUCT)) return true;
  const own = tokens(password);
  return own.some((w) => JOB_WORDS.has(w)) || spells(own, 'frontdesk') || cities.some((c) => cityNames(c).some((n) => spells(own, n)));
}

/** True when the password is a well-known one, a repeated character or a keyboard run. */
export function isCommonPassword(password: string, email?: string): boolean {
  const p = password.toLowerCase();
  if (COMMON.has(p) || COMMON.has(core(p))) return true;
  if (/^(.)\1+$/.test(p)) return true;
  // Their own name from their email, with a number on the end.
  const local = email?.split('@')[0]?.toLowerCase().replace(/[^a-z]/g, '');
  if (local && local.length >= 3 && core(p).replace(/[^a-z]/g, '') === local) return true;
  return false;
}

const fold = (v: string) => v.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * True when the password contains the person's own details or their organization's name: their
 * email name, first or last name (3 letters or more), the organization's name or subdomain.
 * Accents, case and punctuation are ignored ("Jérémie-2026!" contains "jeremie").
 */
export function isPersonalPassword(password: string, about: { email?: string | null; firstName?: string | null; lastName?: string | null; organization?: string | null; subdomain?: string | null }): boolean {
  const p = fold(password);
  const parts = [about.email?.split('@')[0], about.firstName, about.lastName, about.subdomain, ...(about.organization ?? '').split(/\s+/).filter((w) => !GENERIC.test(w.toLowerCase()))]
    .map((x) => fold(x ?? ''))
    .concat(cityNames({ name: about.organization ?? '', subdomain: '' }))
    .filter((x) => x.length >= 3);
  return parts.some((x) => p.includes(x));
}
