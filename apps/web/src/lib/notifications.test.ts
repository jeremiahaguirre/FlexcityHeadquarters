import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import en from '../locales/en-CA.json';
import fr from '../locales/fr-CA.json';

/** Every notification type the API can send needs words in the bell. */
function apiSources(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (f === 'generated') return []; // the API's generated Prisma client
    return statSync(p).isDirectory() ? apiSources(p) : p.endsWith('.ts') ? [p] : [];
  });
}

describe('notification text', () => {
  it('covers every notification type the API sends', () => {
    const types = new Set<string>();
    for (const file of apiSources(join(__dirname, '../../../api/src'))) {
      for (const m of readFileSync(file, 'utf8').matchAll(/\buserId[^}\n]*?\btype: '([a-z_]+)'/g)) types.add(m[1]!);
    }
    expect(types.size).toBeGreaterThan(10);
    const missing = [...types].filter((t) => !(t in en.notifications));
    expect(missing).toEqual([]);
  });

  // Built from parts in the API (services/auth/ssoLinkPasskeys.ts), so the check above can't see them.
  it('says what to do about a cleared single sign-on link only as far as it is true', () => {
    const notes = (dict: { notifications: Record<string, unknown> }) => (type: string) => String(dict.notifications[type] ?? '');
    for (const [say, ifStillUsed, linkStays, linkAgain] of [
      [notes(en), 'your organization still uses single sign-on', 'link stays as it is', /links? (it|your (directory )?account) again/],
      [notes(fr), 'votre organisation utilise encore l’authentification unique', 'reste tel quel', /reliera?|liez de nouveau/],
    ] as const) {
      for (const suffix of ['', '_passkeys']) {
        // The city may have turned single sign-on off since.
        for (const type of ['sso_link_cleared', 'sso_link_cleared_relink']) expect(say(type + suffix)).toContain(ifStillUsed);
        // Someone who linked again under the rule keeps that link.
        for (const type of ['sso_link_kept', 'staff_sso_link_kept']) expect(say(type + suffix)).toContain(linkStays);
        expect(say(`staff_sso_link_kept${suffix}`)).not.toMatch(linkAgain);
      }
      expect(say('staff_sso_link_cleared')).toContain(ifStillUsed);
    }
  });
});
