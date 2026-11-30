/**
 * The static demo's sample city, in French. The recordings (demo-fixtures/) hold what the sample city
 * wrote itself, in English: its announcements and the names of its sites. A real city writes these in
 * its own language; in the demo, someone who switches to French sees them in French too, so the screens
 * aren't half English. Only whole strings listed here change; screen labels translate themselves.
 */
import { LOCALE_COOKIE, type Locale, normalizeLocale } from './i18n';

const SAMPLE_CITY = 'City of Lakeview (demo)';

const FR: Record<string, string> = {
  [SAMPLE_CITY]: 'Ville de Lakeview (démo)',
  'Lakeview Aquatic Centre': 'Centre aquatique Lakeview',
  'Willow Cove Beach': 'Plage Willow Cove',
  'Water Treatment Plant': 'Usine de traitement de l’eau',
  'Annual shutdown starts Monday': 'La fermeture annuelle commence lundi',
  'The leisure pool closes Monday at 6 a.m. for two weeks of maintenance. Lane swim moves to the main tank. Check your schedule for changes.':
    'La piscine récréative ferme lundi à 6 h pour deux semaines d’entretien. Les longueurs se font dans le bassin principal. Vérifiez votre horaire.',
  'Benefits enrolment closes Friday': 'Fin de l’inscription aux avantages sociaux vendredi',
  'Make your dental and health choices in the app by Friday at 4:30 p.m.': 'Faites vos choix d’assurance dentaire et maladie dans l’appli d’ici vendredi 16 h 30.',
};

/** The language the demo is showing: the saved choice (set by the language switch or ?lang=). */
export function demoLocale(): Locale {
  if (typeof document === 'undefined') return 'en-CA';
  const saved = document.cookie.split('; ').find((c) => c.startsWith(`${LOCALE_COOKIE}=`))?.split('=')[1];
  return normalizeLocale(saved);
}

/** A copy of a recorded response with the sample city's own words in French. The recording is not changed. */
export function frenchSample<T>(body: T): T {
  if (typeof body === 'string') return (FR[body] ?? body) as T;
  if (Array.isArray(body)) return body.map((v) => frenchSample(v)) as T;
  // Plain records only: a download (Blob) or anything else passes through untouched.
  if (body && typeof body === 'object' && Object.getPrototypeOf(body) === Object.prototype) {
    return Object.fromEntries(Object.entries(body).map(([k, v]) => [k, frenchSample(v)])) as T;
  }
  return body;
}

/** The sample city's name in the language on screen; any other organization's name as it is. */
export function localizedOrgName(name: string, locale: string): string {
  return name === SAMPLE_CITY && normalizeLocale(locale) === 'fr-CA' ? FR[SAMPLE_CITY]! : name;
}
