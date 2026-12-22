/**
 * How long a sign-in lasts (the owner's decision 2, SECURITY.md 2.5): signed out after a while with
 * nobody using the app, and after a set time whatever happens. Everyone: 30 minutes and 12 hours.
 * People with HR-level powers (ADMIN_LEVEL, middleware.ts): 15 minutes and 4 hours. And how many at
 * once: 3, or 1 for those powers (sessionCount.ts).
 *
 * A session is one row (UserSession), its id the refresh tokens' family and the access token's `sid`.
 * "Using the app" is a tap, a key or a scroll, not a request: screens refresh by themselves, so the
 * app says with each request how many seconds ago the person last did something (`x-fh-idle`).
 */
import { type Tx, withTenant } from '../lib/db.js';
import { sharedForget } from '../lib/cacheBus.js';
import { HttpError } from '../lib/errors.js';
import { logError } from '../lib/log.js';
import { singleFlight } from '../lib/singleFlight.js';

export interface SessionLimits { idleMs: number; absoluteMs: number; sessions: number }
export const STAFF_LIMITS: SessionLimits = { idleMs: 30 * 60_000, absoluteMs: 12 * 60 * 60_000, sessions: 3 };
export const ADMIN_LIMITS: SessionLimits = { idleMs: 15 * 60_000, absoluteMs: 4 * 60 * 60_000, sessions: 1 };

/** The header's seconds, in milliseconds. Absent (an older app version) or malformed: just now. */
export const idleMsOf = (header: string | undefined): number => (header && /^\d{1,7}$/.test(header) ? Number(header) * 1000 : 0);

export type EndReason = 'idle' | 'absolute' | 'signed_out' | 'ended' | 'reused' | 'replaced';
interface Times { startedAt: Date; lastActiveAt: Date }

/** Which limit the session is past, if any. */
export function pastLimit(s: Times, l: SessionLimits, now = Date.now()): 'idle' | 'absolute' | null {
  if (now - s.startedAt.getTime() >= l.absoluteMs) return 'absolute';
  return now - s.lastActiveAt.getTime() >= l.idleMs ? 'idle' : null;
}

/**
 * The session behind a refresh token family, created at sign-in. A family from before this table
 * existed gets its row at its next refresh, started when its first token was.
 */
export async function ensureSession(tx: Tx, tenantId: string, userId: string, id: string) {
  const found = await tx.userSession.findUnique({ where: { id } });
  if (found) return found;
  const first = await tx.refreshToken.findFirst({ where: { familyId: id }, orderBy: { createdAt: 'asc' }, select: { createdAt: true } });
  const now = new Date();
  // Two refreshes of one family at once: the second keeps the first's row.
  await tx.userSession.createMany({ data: [{ id, tenantId, userId, startedAt: first?.createdAt ?? now, lastActiveAt: now }], skipDuplicates: true });
  return tx.userSession.findUniqueOrThrow({ where: { id } });
}

/**
 * One person's session changes in order. Ending sessions (`end`) waits for refreshes already
 * running and holds new ones off until it commits; refreshes (`rotate`) don't wait for each other
 * (FOR KEY SHARE doesn't conflict with itself, or with ordinary updates of the person's row).
 */
export async function lockSessions(tx: Tx, userId: string, mode: 'rotate' | 'end'): Promise<void> {
  if (mode === 'end') await tx.$queryRaw`SELECT 1 FROM "User" WHERE id = ${userId}::uuid FOR UPDATE`;
  else await tx.$queryRaw`SELECT 1 FROM "User" WHERE id = ${userId}::uuid FOR KEY SHARE`;
}

/** Ends sessions with their refresh tokens (none left out: `{}` is everyone in the organization). Returns how many still had one. */
export async function endSessions(tx: Tx, where: { userId?: string; id?: string | { notIn: string[] } }, reason: EndReason): Promise<number> {
  const at = new Date();
  await tx.userSession.updateMany({ where: { userId: where.userId, id: where.id, endedAt: null }, data: { endedAt: at, endedReason: reason } });
  const { count } = await tx.refreshToken.updateMany({ where: { userId: where.userId, familyId: where.id, revokedAt: null }, data: { revokedAt: at } });
  return count;
}

/** Someone who may not come back in (or everyone here, `{}`): sessions end, and quick punch forgets their devices for good. */
export async function endAccess(tx: Tx, where: { userId?: string }): Promise<void> {
  await endSessions(tx, where, 'ended');
  await tx.trustedDevice.updateMany({ where: { userId: where.userId, revokedAt: null }, data: { revokedAt: new Date() } });
}

type Clock = Times & { admittedAt: Date | null; at: number; userId: string; endedAt: Date | null; endedReason: string | null };
const CACHE_MS = 30_000;
/** How far behind the stored activity may be. It errs on the early side: a sign-out can come this much sooner, never later. */
const TOUCH_MS = 30_000;
const MAX_CACHED = 20_000;
const clocks = new Map<string, Clock>();
const flight = singleFlight<Clock | null>();
/** Drops a session's cached times in every API process (the key is the session's id). */
export const forgetSessionClock = sharedForget('session-clock', (id) => {
  flight.forget(id);
  if (id) clocks.delete(id);
  else clocks.clear();
});

async function clockOf(tenantId: string, id: string, fresh = false): Promise<Clock | null> {
  const hit = clocks.get(id);
  if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return hit;
  if (fresh) flight.forget(id);
  return flight.run(id, async () => {
    const gen = flight.generation;
    const s = await withTenant(tenantId, (tx) => tx.userSession.findUnique({ where: { id }, select: { userId: true, startedAt: true, lastActiveAt: true, admittedAt: true, endedAt: true, endedReason: true } }));
    const clock = s && { ...s, at: Date.now() };
    if (clock && flight.fresh(gen)) {
      if (clocks.size >= MAX_CACHED) clocks.clear();
      clocks.set(id, clock);
    }
    return clock;
  });
}

/** Seconds left, for the app's warning. */
export function timeLeft(s: Times, l: SessionLimits) {
  const left = (from: Date, ms: number) => Math.max(0, Math.round((from.getTime() + ms - Date.now()) / 1000));
  return { idleLeft: left(s.lastActiveAt, l.idleMs), left: left(s.startedAt, l.absoluteMs), idleMinutes: l.idleMs / 60_000 };
}

const REFUSED: Record<string, HttpError> = {
  idle: new HttpError(401, 'SESSION_IDLE', 'You were signed out because the app wasn’t used for a while. Sign in again.'),
  absolute: new HttpError(401, 'SESSION_EXPIRED', 'You’ve been signed in for the longest time allowed. Sign in again.'),
  replaced: new HttpError(401, 'SESSION_REPLACED', 'You were signed out here because you signed in on another device.'),
};
/** The answer for a session that is over: what ended it, when that was one of the limits. */
export const sessionRefusal = (why: string | null): HttpError => REFUSED[why ?? ''] ?? new HttpError(401, 'SESSION_ENDED', 'This session was signed out. Sign in again.');

/**
 * Refuses (401) a session that has ended or is past a limit, and ends it for good; otherwise records
 * the person's activity. The stored row decides every refusal, never only this process's copy.
 */
export async function useSession(s: { tenantId: string; userId: string; id: string; limits: SessionLimits; idleMs: number }): Promise<Times & { admittedAt: Date | null }> {
  const over = (c: Clock | null) => (!c || c.userId !== s.userId ? 'ended' : c.endedAt ? (c.endedReason ?? 'ended') : pastLimit(c, s.limits));
  let clock = await clockOf(s.tenantId, s.id);
  if (over(clock)) clock = await clockOf(s.tenantId, s.id, true);
  const why = over(clock);
  if (why || !clock) {
    if (clock && !clock.endedAt && (why === 'idle' || why === 'absolute')) {
      await withTenant(s.tenantId, (tx) => endSessions(tx, { userId: s.userId, id: s.id }, why));
      await forgetSessionClock(s.id);
    }
    throw sessionRefusal(why);
  }
  const active = new Date(Date.now() - s.idleMs);
  if (active.getTime() - clock.lastActiveAt.getTime() >= TOUCH_MS) {
    clock.lastActiveAt = active;
    // Activity that can't be recorded never fails the request itself: at worst the sign-out comes early.
    await withTenant(s.tenantId, (tx) => tx.userSession.updateMany({ where: { id: s.id, endedAt: null, lastActiveAt: { lt: active } }, data: { lastActiveAt: active } })).catch((e: unknown) => logError('session activity not recorded', e));
  }
  return { startedAt: clock.startedAt, lastActiveAt: clock.lastActiveAt, admittedAt: clock.admittedAt };
}
