/**
 * When the person last did something here (a tap, a key, a scroll), for automatic sign-out. Screens
 * refresh by themselves, so a request says nothing about whether anyone is there: each one carries
 * this instead (`x-fh-idle`, seconds), and the API decides (apps/api/src/auth/sessions.ts).
 */
const KEY = 'fh-last-input';
/** Kept for this tab only, so a page that reloads by itself (a new version) doesn't look like someone using it. */
const store = {
  read(): number | null {
    try {
      const n = Number(sessionStorage.getItem(KEY));
      return n > 0 && n <= Date.now() ? n : null;
    } catch {
      return null;
    }
  },
  write(at: number) {
    try {
      sessionStorage.setItem(KEY, String(at));
    } catch {
      /* storage blocked: this tab's memory still counts */
    }
  },
};

let last: number | null = null;
let written = 0;
/** Opening the app in a new tab counts as using it. */
export const lastInput = (): number => (last ??= store.read() ?? Date.now());
export function noteInput(now = Date.now()) {
  last = now;
  if (now - written < 5000) return;
  written = now;
  store.write(now);
}
export const idleHeader = (now = Date.now()): Record<string, string> => ({ 'x-fh-idle': String(Math.max(0, Math.round((now - lastInput()) / 1000))) });

export function installActivity(target: Pick<Window, 'addEventListener' | 'removeEventListener'> = window): () => void {
  // Only what a person does: script-made events (isTrusted false) don't count.
  const on = (e: Event) => void (e.isTrusted && noteInput());
  const events = ['pointerdown', 'click', 'keydown', 'input', 'wheel', 'touchmove'] as const;
  for (const e of events) target.addEventListener(e, on, { capture: true, passive: true });
  return () => {
    for (const e of events) target.removeEventListener(e, on, { capture: true });
  };
}

/** For tests: a fresh tab. */
export function resetActivity() {
  last = null;
  written = 0;
}
