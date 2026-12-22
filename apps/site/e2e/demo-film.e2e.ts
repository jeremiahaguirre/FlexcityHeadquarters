import { expect, test } from '@playwright/test';

/**
 * The demo page's video ad, in its banner, in English and French: the page's own language cut and
 * captions, the landscape cut on a desktop (1280 px) and the portrait one on a phone (390 px), inside
 * the hero and on screen without scrolling, playing muted with a "play with sound" button (or still,
 * with reduced motion), and no Content-Security-Policy violation (the server sends vercel.json's headers).
 */
const LABEL = { en: 'FlexcityHeadquarters in 20 seconds: video with sound and captions', fr: 'FlexcityHeadquarters en 20 secondes : vidéo avec son et sous-titres' };
const TRACK = { en: 'English', fr: 'Français' };
const SOUND = { en: 'Play with sound', fr: 'Lire avec le son' };
const H264 = 'video/mp4; codecs="avc1.640020, mp4a.40.2"';

for (const lang of ['en', 'fr'] as const) {
  test(`${lang}: the demo page plays its own language cut with its captions, within the CSP`, async ({ page, isMobile }) => {
    const violations: string[] = [];
    const errors: string[] = [];
    await page.addInitScript(() => {
      const w = window as unknown as { __csp: string[] };
      w.__csp = [];
      document.addEventListener('securitypolicyviolation', (e) => w.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
    });
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
      if (/content security policy/i.test(m.text())) violations.push(m.text());
    });
    const media: string[] = [];
    page.on('request', (r) => {
      if (/\/clips\/fh-film-/.test(r.url())) media.push(new URL(r.url()).pathname);
    });

    const res = await page.goto(`/${lang}/demo/`);
    expect(res?.headers()['content-security-policy']).toContain("media-src 'self'");

    const cut = isMobile ? '9x16' : '16x9';
    const video = page.getByLabel(LABEL[lang]);
    // In the banner, once only, and on screen without scrolling.
    // Within <main>: the hidden old-browser notice outside it is a section with an h1 too.
    const hero = page.locator('main section', { has: page.locator('h1') });
    await expect(hero.locator('video')).toHaveCount(1);
    await expect(video).toHaveCount(1);
    await expect(hero.getByLabel(LABEL[lang])).toBeVisible();
    expect(page.viewportSize()?.width).toBe(isMobile ? 390 : 1280);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    const box = (await video.boundingBox())!;
    const vh = page.viewportSize()!.height;
    expect(box.y).toBeGreaterThan(0);
    expect(box.y + 120, 'at least 120 px of the video above the fold').toBeLessThan(vh);
    if (!isMobile) expect(box.y + box.height, 'the whole 16:9 video above the fold').toBeLessThanOrEqual(vh);
    // On a phone it sits under the title and lead.
    if (isMobile) expect(box.y).toBeGreaterThan((await hero.locator('h1 ~ p').first().boundingBox())!.y);

    await expect(video.locator('source')).toHaveAttribute('src', `/clips/fh-film-${lang}-${cut}.mp4`);
    await expect(video).toHaveAttribute('poster', `/clips/fh-film-${lang}-${cut}.jpg`);
    await expect(video).toHaveAttribute('controls', '');
    await expect(video).toHaveAttribute('preload', 'metadata');
    const track = video.locator('track');
    await expect(track).toHaveAttribute('kind', 'captions');
    await expect(track).toHaveAttribute('src', `/clips/fh-film-${lang}.vtt`);
    await expect(track).toHaveAttribute('srclang', lang);
    await expect(track).toHaveAttribute('label', TRACK[lang]);
    await expect(track).toHaveAttribute('default', '');

    // Captions on by default and actually loaded from our own origin.
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.textTracks[0]?.mode)).toBe('showing');
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => (v.querySelector('track') as HTMLTrackElement).readyState)).toBe(2);
    expect(await video.evaluate((v: HTMLVideoElement) => v.textTracks[0]?.cues?.length ?? 0)).toBeGreaterThan(0);

    // A banner: muted and looping, playing on its own (where this Chromium decodes H.264), and a play-with-sound button.
    expect(await video.evaluate((v: HTMLVideoElement) => ({ muted: v.muted, loop: v.loop, autoplayAttr: v.hasAttribute('autoplay') }))).toEqual({ muted: true, loop: true, autoplayAttr: false });
    if (await video.evaluate((v: HTMLVideoElement, t: string) => v.canPlayType(t), H264)) {
      await expect.poll(() => video.evaluate((v: HTMLVideoElement) => !v.paused && v.currentTime > 0)).toBe(true);
    }
    await expect(hero.getByRole('button', { name: SOUND[lang] })).toBeVisible();

    // Only this language and this cut were ever requested.
    const other = lang === 'en' ? 'fr' : 'en';
    const otherCut = cut === '16x9' ? '9x16' : '16x9';
    expect(media.length).toBeGreaterThan(0);
    expect(media.filter((p) => p.includes(`/fh-film-${other}`) || p.includes(`-${otherCut}.`))).toEqual([]);

    expect(await page.evaluate(() => (window as unknown as { __csp: string[] }).__csp)).toEqual([]);
    expect(violations).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test('en: the banner pauses and plays from the keyboard', async ({ page, isMobile }) => {
  test.skip(isMobile, 'keyboard check on the desktop layout');
  await page.goto('/en/demo/');
  const video = page.getByLabel(LABEL.en);
  test.skip(!(await video.evaluate((v: HTMLVideoElement, t: string) => v.canPlayType(t), H264)), 'this Chromium build has no H.264 decoder');
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => !v.paused)).toBe(true);
  await video.focus();
  await expect(video).toBeFocused();
  await page.keyboard.press('Space');
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
  await page.keyboard.press('Space');
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => !v.paused)).toBe(true);
});

for (const lang of ['en', 'fr'] as const) {
  test(`${lang}: "play with sound" starts the ad again from the top, unmuted, once`, async ({ page }) => {
    await page.goto(`/${lang}/demo/`);
    const video = page.getByLabel(LABEL[lang]);
    test.skip(!(await video.evaluate((v: HTMLVideoElement, t: string) => v.canPlayType(t), H264)), 'this Chromium build has no H.264 decoder');
    await page.getByRole('button', { name: SOUND[lang] }).click();
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => ({ playing: !v.paused, muted: v.muted, loop: v.loop }))).toEqual({ playing: true, muted: false, loop: false });
    expect(await video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeLessThan(5);
    await expect(page.getByRole('button', { name: SOUND[lang] })).toHaveCount(0);
  });

  for (const reducedMotion of ['no-preference', 'reduce'] as const) {
    test(`${lang}: "play with sound" from the keyboard leaves the focus on the video (reduced motion: ${reducedMotion})`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion });
      await page.goto(`/${lang}/demo/`);
      const button = page.getByRole('button', { name: SOUND[lang] });
      await button.focus();
      await page.keyboard.press('Enter');
      await expect(button).toHaveCount(0);
      await expect(page.getByLabel(LABEL[lang])).toBeFocused();
    });
  }

  test(`${lang}: with reduced motion, the poster and a play button, and nothing moves until it is pressed`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(`/${lang}/demo/`);
    const video = page.getByLabel(LABEL[lang]);
    await expect(video).toBeVisible();
    await expect(video).toHaveAttribute('poster', /\/clips\/fh-film-/);
    const play = page.getByRole('button', { name: SOUND[lang] });
    await expect(play).toBeVisible();
    await page.waitForTimeout(800);
    expect(await video.evaluate((v: HTMLVideoElement) => ({ paused: v.paused, time: v.currentTime, muted: v.muted, loop: v.loop }))).toEqual({ paused: true, time: 0, muted: false, loop: false });
    if (await video.evaluate((v: HTMLVideoElement, t: string) => v.canPlayType(t), H264)) {
      await play.click();
      await expect.poll(() => video.evaluate((v: HTMLVideoElement) => !v.paused && !v.muted)).toBe(true);
    }
  });
}
