import { describe, expect, it } from 'vitest';
import { hasBlockedWord, isPersonalPassword } from '../../src/auth/commonPasswords.js';
import { passwordRule } from '../../src/routes/auth.js';

const ok = (p: string) => passwordRule.safeParse(p).success;

describe('password rules', () => {
  it('needs 12 characters, letters with numbers or symbols, and some variety', () => {
    expect(ok('river-otter-paddle-42')).toBe(true);
    expect(ok('Short-pass1')).toBe(false); // 11
    expect(ok('onlyletterslong')).toBe(false);
    expect(ok('123456789012345')).toBe(false);
    expect(ok('aaaa1111aaaa')).toBe(false); // two different characters
    expect(ok('x'.repeat(130) + '1')).toBe(false); // over 128
  });

  it('refuses common passwords with numbers or symbols bolted on', () => {
    expect(ok('Password2026!')).toBe(false);
    expect(ok('lifeguard!!!2026')).toBe(false);
    expect(ok('qwertyuiop12')).toBe(false);
  });

  it('refuses job words and cities’ names as words of their own, and FH’s name anywhere (decision 4)', () => {
    const cities = [{ name: 'City of New Riverton', subdomain: 'riverton-bc' }, { name: 'Ville de Mont-Érable', subdomain: 'erable' }];
    const blocked = (p: string) => hasBlockedWord(p, cities);
    for (const w of 'admin root supervisor guard lifeguard hr steward frontdesk waterworks dev staging prod production operator'.split(' ')) expect(blocked(`river-${w}42-otter`), w).toBe(true);
    for (const p of ['FRONT-desk-paddle-42', 'my-flexcity-otter-42', 'FlexcityHeadquarters!42', 'otter+New.Riverton+42', 'NewRiverton-otter-42', 'riverton-bc-otter-42', 'otter-monterable-42', 'paddle-ÉRABLE-42']) expect(blocked(p), p).toBe(true);
    // Inside a longer word, one word of a longer name, or a word that names no city.
    for (const p of ['safeguard-otter-42', 'product-chrome-42', 'riverton-otter-42', 'city-of-otters-42', 'kelowna-paddle-42']) expect(blocked(p), p).toBe(false);
    expect(ok('Kelowna!!!2026')).toBe(true); // no city's name is on the fixed list
    // The owner's own example: a job word joined to others is allowed.
    expect([ok('MyLifeguardPass1'), blocked('MyLifeguardPass1')]).toEqual([true, false]);
  });

  it('refuses the person’s own city anywhere, whatever comes before its name', () => {
    const own = (organization: string, password: string) => isPersonalPassword(password, { organization });
    expect([own('Ville d’Amos', 'MyAmosPaddle2026'), own('Ville de L’Assomption', 'myassomption42'), own('Strathcona County', 'MyStrathcona-42')]).toEqual([true, true, true]);
    expect([own('Ville d’Amos', 'river-otter-42'), own('Strathcona County', 'county-paddle-42')]).toEqual([false, false]);
  });

  it('knows a city by its full name, its name without “City of” and its subdomain', () => {
    const check = (name: string, subdomain: string, refused: string[], allowed: string[]) => {
      for (const p of refused) expect(hasBlockedWord(p, [{ name, subdomain }]), `${name}: ${p}`).toBe(true);
      for (const p of allowed) expect(hasBlockedWord(p, [{ name, subdomain }]), `${name}: ${p}`).toBe(false);
    };
    check('Ville de Rivière-du-Loup', 'rdl', ['riviere-du-loup-42', 'RiviereDuLoup-2026', 'paddle-rdl-2026'], ['Riviere-Loup-2026']);
    check('Town of Lac La Biche', 'llb', ['lac-la-biche-42!', 'LacLaBiche-2026!'], ['lac-biche-paddle-42']);
    check('Town of La Tuque', 'latuque-qc', ['LaTuque-2026!!', 'la-tuque-paddle-42'], ['tuque-paddle-2026']);
    check('City of Otterbrook', 'ob1', ['CityOfOtterbrook42!', 'otterbrook-2026!', 'OTTERBROOK42paddle'], ['city-of-otters-42', 'ob-paddle-canoe-42']);
    check('Town of The Pas', 'thepas', ['ThePas-paddle-42'], ['je-ne-sais-pas-42']);
    check('100 Mile House', 'port-21', ['100MileHouse-otter', '100-mile-house!!'], ['mile-house-paddle-42', 'any-port-in-a-storm-42']);
    check('Strathcona County', 'sc1', ['strathcona-2026!', 'StrathconaCounty42'], ['county-paddle-42']);
    check('Halifax Regional Municipality', 'hrm', ['Halifax-2026!!', 'halifax-regional-municipality'], ['regional-paddle-42']);
    check('The Corporation of the City of Victoria', 'cov', ['Victoria-2026!!', 'CityOfVictoria-26'], ['corporation-paddle-42', 'city-of-otters-42']);
    check('Corporation of Delta', 'cod', ['delta-paddle-42'], ['corporation-paddle-42']);
    check('Cité de Dorval', 'cdd', ['dorval-paddle-42'], ['cite-paddle-42']);
    check('Ville d’Amos', 'va1', ['amos-paddle-42', 'VilleDAmos-2026'], ['famous-paddle-42']);
    check('Ville de L’Assomption', 'va2', ['assomption-paddle-42', 'l-assomption-2026', 'LAssomption-2026'], ['ville-paddle-2026']);
    check('Municipal District of Greenview No. 16', 'md16', ['Greenview-paddle-42', 'greenview-16-otter'], ['municipal-paddle-42']);
    check('Rural Municipality of Corman Park No. 344', 'rm344', ['CormanPark-paddle-42'], ['rural-park-paddle-42']);
    check('Summer Village of Ghost Lake', 'sv1', ['GhostLake-paddle-42'], ['summer-lake-paddle-42', 'summer-village-42']);
    check('Village nordique de Kuujjuaq', 'vn1', ['Kuujjuaq-paddle-42'], ['nordique-paddle-42']);
    check('Municipalité des Cantons-Unis de Stoneham-et-Tewkesbury', 'mcu', ['StonehamEtTewkesbury-42'], ['cantons-paddle-42']);
    check('United Counties of Prescott and Russell', 'ucpr', ['PrescottAndRussell-42'], ['united-paddle-42']);
    check('Communauté rurale de Beaubassin-Est', 'crb', ['BeaubassinEst-paddle-42'], ['communaute-paddle-42']);
    check('Region of Peel', 'rop', ['peel-paddle-2026'], ['region-paddle-42']);
    check('City of Otter Falls, BC', 'of1', ['OtterFalls-paddle-42'], ['falls-paddle-42']);
    check('M.R.C. de Papineau', 'mp1', ['papineau-paddle-42'], ['paddle-river-42']);
    check('Québec City', 'qc1', ['quebec-paddle-42', 'QuebecCity-2026'], ['city-paddle-otter-42']);
    check('Regional District of Otter Bay', 'city1', ['otter-bay-2026', 'RegionalDistrictOfOtterBay'], ['my-city-paddle-42!', 'regional-paddle-42']);
  });

  it('refuses the person’s own details or the organization’s name, ignoring accents and case', () => {
    const me = { email: 'jeremie.tremblay@kelowna.ca', firstName: 'Jérémie', lastName: 'Tremblay', organization: 'City of Kelowna', subdomain: 'kelowna' };
    expect(isPersonalPassword('JEREMIE-rocks-2026', me)).toBe(true);
    expect(isPersonalPassword('blue-tremblay-77', me)).toBe(true);
    expect(isPersonalPassword('Kelowna!Summer9', me)).toBe(true);
    expect(isPersonalPassword('jeremietremblay#1', me)).toBe(true); // the email name
    // "City" and "of" are not the organization's name.
    expect(isPersonalPassword('city-of-rivers-42', me)).toBe(false);
    expect(isPersonalPassword('river-otter-paddle-42', me)).toBe(false);
    // Two-letter names don't block ordinary words.
    expect(isPersonalPassword('jo-anne-paddle-42', { firstName: 'Jo', lastName: 'Li' })).toBe(false);
  });
});
