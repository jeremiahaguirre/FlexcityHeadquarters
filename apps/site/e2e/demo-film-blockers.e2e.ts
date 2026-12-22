import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { PlaywrightBlocker, Request } from '@ghostery/adblocker-playwright';
import { type Page, expect, test } from '@playwright/test';

/**
 * The demo page's film is part of the website, so ad blockers must leave it alone. This loads the
 * built page in English and French, at 16:9 (desktop) and 9:16 (phone), with a real blocker engine
 * (Ghostery's, which reads EasyList-syntax lists) and pinned snapshots of EasyList, EasyPrivacy,
 * Liste FR and uBlock Origin's own filters (e2e/filterlists, see its README). It then checks that:
 * - the film and every element in the hero stay visible, with a real size;
 * - none of its files (video, poster, captions) is blocked, under our own host or the production one;
 * - everything the page loads is same-origin.
 * The naming rule this protects is in src/lib/fhFilm.ts.
 */
const LISTS = ['easylist', 'easyprivacy', 'liste-fr', 'ublock'];
const PROD = 'https://flexcity-headquarters-iota.vercel.app';
const LABEL = { en: 'FlexcityHeadquarters in 20 seconds: video with sound and captions', fr: 'FlexcityHeadquarters en 20 secondes : vidéo avec son et sous-titres' };

let engine: PlaywrightBlocker | undefined;
const blocker = () =>
  (engine ??= PlaywrightBlocker.parse(LISTS.map((l) => gunzipSync(readFileSync(join(__dirname, 'filterlists', `${l}.txt.gz`))).toString('utf8')).join('\n'), { loadCosmeticFilters: true, loadNetworkFilters: true }));

const hero = (page: Page) => page.locator('section', { has: page.locator('h1') });

/** Elements in the hero (the section holding the h1) that are not rendered: a CSS-path for each. */
const hiddenInHero = (page: Page) =>
  page.evaluate(() => {
    const hero = document.querySelector('h1')!.closest('section')!;
    const path = (el: Element) => {
      const parts: string[] = [];
      for (let e: Element | null = el; e && e !== hero; e = e.parentElement) parts.unshift(`${e.tagName.toLowerCase()}:nth-child(${[...(e.parentElement?.children ?? [])].indexOf(e) + 1})`);
      return parts.join('>');
    };
    return [...hero.querySelectorAll('*')]
      .filter((e) => {
        const cs = getComputedStyle(e);
        return cs.display === 'none' || cs.visibility === 'hidden';
      })
      .map(path)
      .sort();
  });

/** Every class, id and href on the page, as a blocker's content script collects them. */
const domFeatures = (page: Page) =>
  page.evaluate(() => {
    const all = [...document.querySelectorAll('*')];
    return {
      classes: [...new Set(all.flatMap((e) => [...e.classList]))],
      ids: [...new Set(all.map((e) => e.id).filter(Boolean))],
      hrefs: [...new Set([...document.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')!))],
    };
  });

for (const lang of ['en', 'fr'] as const) {
  test(`${lang}: the film stays visible and loads with EasyList, EasyPrivacy, Liste FR and uBlock filters on`, async ({ page, isMobile, baseURL }) => {
    test.setTimeout(90_000);
    const cut = isMobile ? '9x16' : '16x9';
    const origin = new URL(baseURL!).origin;
    const path = `/${lang}/demo/`;

    // Without a blocker first: what the hero hides by design (e.g. the motto and button on a phone).
    await page.goto(path);
    await expect(hero(page).getByLabel(LABEL[lang])).toBeVisible();
    const hiddenByDesign = await hiddenInHero(page);

    const requests: string[] = [];
    const failed: string[] = [];
    const film: { url: string; status: number }[] = [];
    page.on('request', (r) => requests.push(r.url()));
    page.on('requestfailed', (r) => failed.push(`${r.url()} ${r.failure()?.errorText}`));
    page.on('response', (r) => {
      if (r.url().includes('/clips/fh-film-')) film.push({ url: new URL(r.url()).pathname, status: r.status() });
    });
    const b = blocker();
    await b.enableBlockingInPage(page);
    await page.goto(path);

    // Found by its label and place, not by class, so a renamed class can't hide a regression.
    const video = hero(page).getByLabel(LABEL[lang]);
    const frame = video.locator('xpath=..');
    await expect(video).toBeVisible();
    expect(await frame.getAttribute('data-cut')).toBe(cut);

    // A blocker keeps adding rules for the classes, ids and links it finds: do one last full pass for
    // this host and for the production host, as an extension would, and inject what it returns.
    const dom = await domFeatures(page);
    for (const url of [`${origin}${path}`, `${PROD}${path}`]) {
      const { hostname } = new URL(url);
      const { styles } = b.getCosmeticsFilters({ url, hostname, domain: hostname === 'localhost' ? 'localhost' : 'vercel.app', ...dom, getBaseRules: true, getInjectionRules: false, getExtendedRules: false, getRulesFromHostname: true, getRulesFromDOM: true });
      if (styles) await page.addStyleTag({ content: styles });
    }
    await page.waitForTimeout(300);

    // The film: rendered, a real size, inside the hero, and nothing in the hero newly hidden.
    for (const el of [frame, video]) {
      await expect(el).toBeVisible();
      const box = (await el.boundingBox())!;
      expect(box.width).toBeGreaterThan(100);
      expect(box.height).toBeGreaterThan(100);
    }
    expect(await frame.evaluate((e) => getComputedStyle(e).display)).not.toBe('none');
    await expect(hero(page).locator('video')).toHaveCount(1);
    expect(await hiddenInHero(page)).toEqual(hiddenByDesign);

    // Its files: fetched and served, and not matched by any network rule, here or in production.
    const src = `/clips/fh-film-${lang}-${cut}.mp4`;
    await expect.poll(() => film.some((f) => f.url === src && f.status < 400)).toBe(true);
    expect(failed.filter((f) => f.includes('/clips/'))).toEqual([]);
    const files = [[src, 'media'], [`/clips/fh-film-${lang}-${cut}.jpg`, 'image'], [`/clips/fh-film-${lang}.vtt`, 'other']] as const;
    for (const host of [origin, PROD]) {
      for (const [file, type] of files) {
        const { match } = b.match(Request.fromRawDetails({ url: `${host}${file}`, sourceUrl: `${host}${path}`, type }));
        expect(match, `${host}${file} (${type}) blocked`).toBe(false);
      }
    }

    // Everything the page asked for is on our own origin.
    expect(requests.filter((u) => !u.startsWith('data:') && !u.startsWith('blob:') && new URL(u).origin !== origin)).toEqual([]);
  });
}
