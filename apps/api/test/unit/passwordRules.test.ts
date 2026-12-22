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
