const first = (ua: string, of: ReadonlyArray<readonly [RegExp, string]>) => of.find(([r]) => r.test(ua))?.[1];

/** "Chrome, Windows": enough for a person to know their own device in a list. Names only, no versions; null when unknown. */
export function deviceLabel(userAgent: string | undefined): string | null {
  const ua = (userAgent ?? '').slice(0, 500);
  const browser = first(ua, [[/Edg(e|A|iOS)?\//, 'Edge'], [/OPR\//, 'Opera'], [/SamsungBrowser\//, 'Samsung Internet'], [/Firefox\/|FxiOS\//, 'Firefox'], [/Chrome\/|CriOS\//, 'Chrome'], [/Safari\//, 'Safari']]);
  const system = first(ua, [[/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Android/, 'Android'], [/Windows/, 'Windows'], [/CrOS/, 'Chromebook'], [/Macintosh|Mac OS X/, 'Mac'], [/Linux/, 'Linux']]);
  return [browser, system].filter(Boolean).join(', ') || null;
}
