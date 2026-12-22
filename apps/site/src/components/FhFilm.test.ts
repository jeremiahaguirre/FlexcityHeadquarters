import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { copy } from '../content/copy';
import { FILM_SECONDS, type Cut, PORTRAIT_QUERY, filmFiles, filmLd, pickCut } from '../lib/fhFilm';
import { FhFilm } from './FhFilm';

const SITE = resolve(__dirname, '../..');
/** Length in seconds of an MP4, from its movie header (mvhd) box. */
function mp4Seconds(file: string) {
  const b = readFileSync(file);
  const at = b.indexOf('mvhd') + 4;
  const v1 = b[at] === 1;
  const scale = b.readUInt32BE(at + (v1 ? 20 : 12));
  const length = v1 ? Number(b.readBigUInt64BE(at + 24)) : b.readUInt32BE(at + 16);
  return length / scale;
}

const render = (lang: 'en' | 'fr', cut: Cut | null) => renderToStaticMarkup(createElement(FhFilm, { lang, labels: copy(lang).demo.film, initialCut: cut }));

describe('the demo page video ad', () => {
  it('picks the 9:16 cut only for narrow screens held upright', () => {
    expect(pickCut(true)).toBe('9x16');
    expect(pickCut(false)).toBe('16x9');
    expect(PORTRAIT_QUERY).toBe('(orientation: portrait) and (max-width: 767px)');
  });

  it.each([
    ['en', '16x9'],
    ['en', '9x16'],
    ['fr', '16x9'],
    ['fr', '9x16'],
  ] as const)('%s page, %s cut: that language’s video, poster and captions, and nothing else', (lang, cut) => {
    const html = render(lang, cut);
    const other = lang === 'en' ? 'fr' : 'en';
    const otherCut = cut === '16x9' ? '9x16' : '16x9';
    expect(html).toContain(`<source src="/clips/fh-film-${lang}-${cut}.mp4" type="video/mp4"/>`);
    expect(html).toContain(`poster="/clips/fh-film-${lang}-${cut}.jpg"`);
    expect(html).toMatch(new RegExp(`<track kind="captions" src="/clips/fh-film-${lang}\\.vtt" srclang="${lang}" label="${copy(lang).demo.film.captions}" default=""/>`, 'i'));
    expect(html).toContain(`aria-label="${copy(lang).demo.film.label}"`);
    // One video, one source: the other language and the other cut are never requested.
    expect(html.match(/<video/g)).toHaveLength(1);
    expect(html.match(/<source/g)).toHaveLength(1);
    expect(html).not.toContain(`/clips/fh-film-${other}`);
    expect(html).not.toContain(`-${otherCut}.`);
  });

  it('as a banner: muted, looping, inline, captions on, poster first, with a "play with sound" button', () => {
    for (const lang of ['en', 'fr'] as const) {
      const html = render(lang, '16x9');
      expect(html).toMatch(/<video[^>]* controls=""/);
      expect(html).toMatch(/<video[^>]* playsInline=""/i);
      expect(html).toMatch(/<video[^>]* muted=""/);
      expect(html).toMatch(/<video[^>]* loop=""/);
      expect(html).toMatch(/<video[^>]* poster="\/clips\/fh-film-/);
      expect(html).toMatch(/<track [^>]*default=""/);
      // Started from script once reduced motion is known, never by the autoplay attribute.
      expect(html).not.toMatch(/autoplay/i);
      expect(html).toMatch(new RegExp(`<button type="button"[^>]*>.*${copy(lang).demo.film.sound}</button>`));
    }
    expect(copy('en').demo.film.sound).toBe('Play with sound');
    expect(copy('fr').demo.film.sound).toBe('Lire avec le son');
  });

  it('with reduced motion: nothing muted or looping to start, the poster and a play-with-sound button', () => {
    const html = renderToStaticMarkup(createElement(FhFilm, { lang: 'en', labels: copy('en').demo.film, initialCut: '16x9', initialStill: true }));
    expect(html).toMatch(/<video[^>]* poster="\/clips\/fh-film-en-16x9\.jpg"/);
    expect(html).not.toMatch(/autoplay|muted|loop/i);
    expect(html).toMatch(/<button type="button"[^>]*>.*Play with sound<\/button>/);
  });

  it('before the screen is known, renders an empty sized frame and no video at all', () => {
    const html = render('en', null);
    expect(html).not.toMatch(/<video|\.mp4|\.jpg|\.vtt/);
    expect(html).toContain('fh-film');
  });

  it('every file it points at is committed, the videos at web size', () => {
    for (const lang of ['en', 'fr'] as const) {
      for (const cut of ['16x9', '9x16'] as const) {
        const f = filmFiles(lang, cut);
        for (const p of [f.src, f.poster, f.captions]) expect(existsSync(join(SITE, 'public', p)), p).toBe(true);
        expect(statSync(join(SITE, 'public', f.src)).size, f.src).toBeLessThan(2.5 * 1024 * 1024);
        expect(statSync(join(SITE, 'public', f.poster)).size, f.poster).toBeLessThan(150 * 1024);
        expect(readFileSync(join(SITE, 'public', f.captions), 'utf8')).toMatch(/^WEBVTT\n/);
      }
    }
  });

  it.each(['en', 'fr'] as const)('%s VideoObject: both posters as thumbnails, and the real length of the files', (lang) => {
    const ld = filmLd(lang, 'https://example.test', copy(lang).demo.film);
    expect(ld.thumbnailUrl).toEqual([`https://example.test/clips/fh-film-${lang}-16x9.jpg`, `https://example.test/clips/fh-film-${lang}-9x16.jpg`]);
    expect(ld.contentUrl).toBe(`https://example.test/clips/fh-film-${lang}-16x9.mp4`);
    expect(ld.inLanguage).toBe(lang === 'fr' ? 'fr-CA' : 'en-CA');
    expect(ld.duration).toBe(`PT${FILM_SECONDS}S`);
    for (const cut of ['16x9', '9x16'] as const) {
      expect(Math.round(mp4Seconds(join(SITE, 'public', filmFiles(lang, cut).src))), `${lang} ${cut}`).toBe(FILM_SECONDS);
    }
  });

  it('the Content-Security-Policy allows media from our own origin only', () => {
    const v = JSON.parse(readFileSync(join(SITE, 'vercel.json'), 'utf8')) as { headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }> };
    const csp = v.headers.find((h) => h.source === '/(.*)')!.headers.find((h) => h.key === 'Content-Security-Policy')!.value;
    expect(csp).toMatch(/(^|; )media-src 'self'(;|$)/);
    expect(csp).not.toMatch(/\*|https?:|data:|blob:/);
    // The same rule in the page itself, for static hosts that send no headers.
    expect(readFileSync(join(SITE, 'src/app/[lang]/layout.tsx'), 'utf8')).toContain(`content="media-src 'self'"`);
  });
});
