import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadFixtures } from './demoFixtures';
import { demoLocale, frenchSample } from './demoFrench';

describe('the demo in French', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('answers the sample city’s own content in French', async () => {
    const f = await loadFixtures('waterworks', '2030-01-15');
    const announcements = frenchSample(f.get('/api/me/announcements')) as Array<{ title: string; body: string }>;
    expect(announcements.map((a) => a.title)).toEqual(['La fermeture annuelle commence lundi', 'Fin de l’inscription aux avantages sociaux vendredi']);
    expect(announcements[0]!.body).toMatch(/^La piscine récréative ferme lundi à 6 h/);
    expect(JSON.stringify(frenchSample(f.get('/api/facilities')))).toContain('Centre aquatique Lakeview');
    expect(JSON.stringify(frenchSample(f.get('/api/facilities')))).not.toMatch(/Aquatic Centre|Treatment Plant|Cove Beach/);
  });

  it('changes only whole sample strings and leaves the recording as it was', async () => {
    const f = await loadFixtures('waterworks', '2030-01-15');
    const before = JSON.stringify(f.get('/api/me/announcements'));
    frenchSample(f.get('/api/me/announcements'));
    expect(JSON.stringify(f.get('/api/me/announcements'))).toBe(before);
    expect(frenchSample({ note: 'Lakeview Aquatic Centre lane 3', n: 4, ok: true, none: null })).toEqual({ note: 'Lakeview Aquatic Centre lane 3', n: 4, ok: true, none: null });
  });

  it('names the sample city in the language on screen', async () => {
    vi.stubEnv('NEXT_PUBLIC_DEMO', '1');
    vi.resetModules();
    const { localizedOrgName } = await import('./demo');
    vi.unstubAllEnvs();
    expect(localizedOrgName('City of Lakeview (demo)', 'fr-CA')).toBe('Ville de Lakeview (démo)');
    expect(localizedOrgName('City of Lakeview (demo)', 'en-CA')).toBe('City of Lakeview (demo)');
    expect(localizedOrgName('Ville de Québec', 'fr-CA')).toBe('Ville de Québec');
  });

  it('keeps a real organization’s name, and no sample name, in a live build', async () => {
    vi.stubEnv('NEXT_PUBLIC_DEMO', '');
    vi.resetModules();
    const { localizedOrgName } = await import('./demo');
    vi.unstubAllEnvs();
    expect(localizedOrgName('City of Lakeview (demo)', 'fr-CA')).toBe('City of Lakeview (demo)');
  });

  it('follows the saved language', () => {
    expect(demoLocale()).toBe('en-CA');
    vi.stubGlobal('document', { cookie: 'theme=dark; fc_locale=fr-CA' });
    expect(demoLocale()).toBe('fr-CA');
    vi.stubGlobal('document', { cookie: 'fc_locale=en-CA' });
    expect(demoLocale()).toBe('en-CA');
  });

  it('serves the signed-in demo in French when French is chosen, and in English otherwise', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('sessionStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) });
    vi.stubEnv('NEXT_PUBLIC_DEMO', '1');
    vi.resetModules();
    const { demoApi } = await import('./demoApi');
    const { DEMO_PASSWORD } = await import('./demo');
    await demoApi('/api/auth/login', { method: 'POST', body: { email: 'waterworks@demo.flexcity', password: DEMO_PASSWORD } });
    vi.stubGlobal('document', { cookie: 'fc_locale=fr-CA' });
    const fr = await demoApi<Array<{ title: string }>>('/api/me/announcements');
    expect(fr[0]!.title).toBe('La fermeture annuelle commence lundi');
    vi.stubGlobal('document', { cookie: 'fc_locale=en-CA' });
    const en = await demoApi<Array<{ title: string }>>('/api/me/announcements');
    expect(en[0]!.title).toBe('Annual shutdown starts Monday');
    vi.unstubAllEnvs();
  });
});
