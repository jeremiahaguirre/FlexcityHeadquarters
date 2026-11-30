/** The two cuts of the FH video ad: landscape for most screens, portrait for phones held upright. */
export type Cut = '16x9' | '9x16';

/** Narrow screens held upright get the 9:16 cut; everything else gets 16:9 (same query as .ad-frame in globals.css). */
export const PORTRAIT_QUERY = '(orientation: portrait) and (max-width: 767px)';

export const pickCut = (narrowPortrait: boolean): Cut => (narrowPortrait ? '9x16' : '16x9');

/** The self-hosted files for one language and cut (public/clips): the video, its poster and the captions in that language. */
export function adFiles(lang: 'en' | 'fr', cut: Cut) {
  const base = `/clips/ad-${lang}-${cut}`;
  return { src: `${base}.mp4`, poster: `${base}.jpg`, captions: `/clips/ad-${lang}.vtt`, width: cut === '16x9' ? 1280 : 720, height: cut === '16x9' ? 720 : 1280 };
}

/** Length of every cut, in whole seconds (the masters run 20.0 s). */
export const AD_SECONDS = 20;

/**
 * schema.org VideoObject for the demo page's ad in one language: the landscape cut as the content,
 * both posters (16:9 and 9:16) as thumbnails, and the length as an ISO 8601 duration.
 */
export function adVideoLd(lang: 'en' | 'fr', siteUrl: string, text: { name: string; description: string }) {
  const cuts: Cut[] = ['16x9', '9x16'];
  return {
    '@context': 'https://schema.org',
    '@type': 'VideoObject',
    name: text.name,
    description: text.description,
    thumbnailUrl: cuts.map((cut) => `${siteUrl}${adFiles(lang, cut).poster}`),
    contentUrl: `${siteUrl}${adFiles(lang, '16x9').src}`,
    uploadDate: '2026-11-23',
    duration: `PT${AD_SECONDS}S`,
    inLanguage: lang === 'fr' ? 'fr-CA' : 'en-CA',
  };
}
