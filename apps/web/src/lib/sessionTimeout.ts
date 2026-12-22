/** When to warn that this sign-in is about to end, and when to ask the API first (components/auth/SessionTimeout.tsx). */

/** GET /api/me/session: seconds left, by the API's clock. Null for a support visit. */
export interface SessionLeft { idleLeft: number; left: number; idleMinutes: number }
/** The same as moments on this device's clock. */
export interface Ends { idleAt: number; endsAt: number; askedAt: number }
export const endsFrom = (s: SessionLeft, askedAt: number): Ends => ({ idleAt: askedAt + s.idleLeft * 1000, endsAt: askedAt + s.left * 1000, askedAt });

export const IDLE_WARN_MS = 2 * 60_000;
export const END_WARN_MS = 5 * 60_000;
/** Someone using a screen that makes no requests (a long form): the API hears about it this often. */
export const REPORT_MS = 3 * 60_000;
/** During the warning, another tab may be in use: ask again this often. */
const RECHECK_MS = 20_000;

/**
 * 'ask': talk to the API now (it records this person's activity and answers with the time left, or
 * signs out). 'idle' and 'ending': show that warning. The device never signs anyone out by itself.
 */
export function timeoutStep(e: Ends, now: number, lastInput: number): 'ask' | 'idle' | 'ending' | 'none' {
  if (now >= Math.min(e.idleAt, e.endsAt)) return 'ask';
  const since = now - e.askedAt;
  if (lastInput > e.askedAt && since >= REPORT_MS) return 'ask';
  if (e.idleAt - now <= IDLE_WARN_MS) return lastInput > e.askedAt || since >= RECHECK_MS ? 'ask' : 'idle';
  return e.endsAt - now <= END_WARN_MS ? 'ending' : 'none';
}
