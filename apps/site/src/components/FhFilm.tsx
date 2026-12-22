'use client';

import { Play, Volume2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
// Relative, not '@/': the component is also loaded by Vitest, which has no path aliases.
import { type Cut, PORTRAIT_QUERY, filmFiles, pickCut } from '../lib/fhFilm';

interface Labels { label: string; captions: string; fallback: string; download: string; sound: string }

const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';

/**
 * The 20-second FH video ad in the demo page's banner, in the page's language with its captions on.
 *
 * As a banner it plays on its own, muted and looping, with a "Play with sound" button that starts it
 * again from the top with the voiceover. People who ask for reduced motion get the poster and the same
 * button instead, and nothing moves until they press it. The native controls stay, so it can always be
 * paused.
 *
 * The cut is chosen here, on the client, before any <video> exists: the page ships a sized frame
 * (16:9, or 9:16 on a narrow portrait screen, by the same media query in CSS, so nothing jumps), and
 * once the script knows the screen it renders one <video> with one source. Only that cut's poster and
 * media are ever requested; the other cut is never downloaded. Turning the phone swaps the cut until
 * the visitor turns the sound on, so someone listening is never restarted.
 */
export function FhFilm({ lang, labels, initialCut = null, initialStill = false }: { lang: 'en' | 'fr'; labels: Labels; initialCut?: Cut | null; initialStill?: boolean }) {
  const [cut, setCut] = useState<Cut | null>(initialCut);
  // still: reduced motion asked for, so nothing plays until the visitor presses play.
  const [still, setStill] = useState(initialStill);
  // sound: the visitor chose to watch with the voiceover (the button, or unmuting or playing it themselves).
  const [sound, setSound] = useState(false);
  const soundRef = useRef(false);
  const ref = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    setStill(!!window.matchMedia?.(REDUCED_MOTION).matches);
    const q = window.matchMedia?.(PORTRAIT_QUERY);
    const decide = () => {
      if (!soundRef.current) setCut(pickCut(!!q?.matches));
    };
    decide();
    q?.addEventListener?.('change', decide);
    return () => q?.removeEventListener?.('change', decide);
  }, []);

  // The banner: muted and looping, started from script (so reduced motion is honoured before anything plays).
  useEffect(() => {
    const v = ref.current;
    if (!v || still || soundRef.current) return;
    v.muted = true;
    void v.play()?.catch(() => undefined);
  }, [cut, still]);

  // Sound on by the native controls counts too: the button goes away and the cut stays put.
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    const heard = () => {
      if (!v.muted && !v.paused) {
        soundRef.current = true;
        setSound(true);
      }
    };
    v.addEventListener('volumechange', heard);
    v.addEventListener('play', heard);
    return () => {
      v.removeEventListener('volumechange', heard);
      v.removeEventListener('play', heard);
    };
  }, [cut]);

  const withSound = () => {
    const v = ref.current;
    soundRef.current = true;
    setSound(true);
    if (!v) return;
    // The button goes away with the focus on it: hand it to the video, so keyboard users land on its controls.
    v.focus({ preventScroll: true });
    v.muted = false;
    v.loop = false;
    v.currentTime = 0;
    void v.play()?.catch(() => undefined);
  };

  const frame = 'fh-film relative overflow-hidden rounded-2xl border border-line bg-surface shadow-lift';
  if (!cut) return <div className={frame} data-testid="fh-film-placeholder" aria-hidden="true" />;
  const f = filmFiles(lang, cut);
  const banner = !still && !sound;
  return (
    <div className={frame} data-cut={cut}>
      {/* key: a new element (and only its own source) when the cut changes */}
      <video key={`${lang}-${cut}`} ref={ref} className="block h-full w-full" controls playsInline muted={banner} loop={banner} preload="metadata" poster={f.poster} width={f.width} height={f.height} aria-label={labels.label}>
        <source src={f.src} type="video/mp4" />
        <track kind="captions" src={f.captions} srcLang={lang} label={labels.captions} default />
        <p>
          {labels.fallback} <a href={f.src}>{labels.download}</a>
        </p>
      </video>
      {sound ? null : still ? (
        <button type="button" onClick={withSound} className="absolute left-1/2 top-1/2 inline-flex min-h-12 -translate-x-1/2 -translate-y-1/2 items-center gap-2 whitespace-nowrap rounded-full bg-brand px-6 text-body-strong text-brand-contrast shadow-lift hover:bg-brand-hover focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2">
          <Play className="h-5 w-5" aria-hidden="true" />
          {labels.sound}
        </button>
      ) : (
        <button type="button" onClick={withSound} className="absolute left-3 top-3 inline-flex min-h-11 items-center gap-2 rounded-full bg-brand px-4 text-small font-semibold text-brand-contrast shadow-lift hover:bg-brand-hover focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2">
          <Volume2 className="h-4 w-4" aria-hidden="true" />
          {labels.sound}
        </button>
      )}
    </div>
  );
}
