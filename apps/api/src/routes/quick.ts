/**
 * Quick punch (the owner's decision 2, D-33): after signing out by itself, a phone the person has
 * signed in on before still lets them clock in or out and answer a working-alone check, with their
 * passkey or kiosk PIN. Nothing else opens: the short token it gives is refused everywhere outside
 * QUICK_ALLOWED (auth/middleware.ts), can't be renewed, and never counts as a sign-in.
 *
 * The device is remembered by a random secret in an HttpOnly cookie (only its hash is stored), from a
 * full sign-in with its second factor. It is forgotten 30 days after the last one, on signing out by
 * hand, after 5 wrong PINs in a row, and whenever the person's sessions are ended (a password change
 * or reset, a passkey removed): it carries their sessions version.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import { type Request, Router } from 'express';
import { z } from 'zod';
import { deviceLabel } from '../auth/deviceLabel.js';
import { authOf } from '../auth/middleware.js';
import { allow } from '../auth/rateLimit.js';
import { signAccessToken } from '../auth/tokens.js';
import { config } from '../config.js';
import type { TrustedDevice, User } from '../generated/prisma/client.js';
import { addressKey } from '../lib/address.js';
import { type Tx, audit, withTenant } from '../lib/db.js';
import { HttpError, notFound } from '../lib/errors.js';
import { kioskPinLocks } from '../lib/metrics.js';
import { localIso } from '../lib/time.js';
import { authenticationOptions, tenantRp, verifyAuthentication } from '../services/auth/passkeys.js';
import { tenantFeatures } from '../services/platform/features.js';
import { view } from '../services/safety/loneWork.js';
import { lockAfterFailure, pinKey, pinMatches, reservePin } from '../services/timeclock/kioskPin.js';
import { h, lookupTenant, subdomainOf } from './context.js';

/** For the sign-in page, without a session. */
export const quickRouter = Router();
/** For someone signed in, or with a quick token: mounted behind requireAuth (features.ts). */
export const quickSignedInRouter = Router();

export const QUICK_COOKIE = 'fh_quick';
export const QUICK_TOKEN_SECONDS = 5 * 60;
export const QUICK_DEVICE_DAYS = 30;
/** Wrong PINs in a row on one device before it is forgotten. */
export const QUICK_PIN_TRIES = 5;
/** Clock in up to 30 minutes before a shift (as the app does, apps/web/src/lib/punch.ts). */
const EARLY_MS = 30 * 60_000;

const uuid = z.string().uuid();
const credential = z.record(z.string(), z.unknown()).refine((v) => JSON.stringify(v).length < 20_000, 'Too large');
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const cookieOpts = () => ({ httpOnly: true, secure: config().NODE_ENV === 'production', sameSite: 'strict' as const, path: '/api/quick' });
const rawOf = (req: Request) => (req.cookies?.[QUICK_COOKIE] as string | undefined) ?? '';
const unknownDevice = () => new HttpError(401, 'QUICK_UNKNOWN', 'Sign in to the app on this device first.');

type Known = { device: TrustedDevice; user: User };

/** The device behind the cookie and its person, while both still count. */
async function known(tx: Tx, raw: string, lock = false): Promise<Known | null> {
  if (!raw) return null;
  const tokenHash = sha(raw);
  // Two sign-ins finishing at once on one device: one after the other.
  if (lock) await tx.$queryRaw`SELECT 1 FROM "TrustedDevice" WHERE "tokenHash" = ${tokenHash} FOR UPDATE`;
  const device = await tx.trustedDevice.findUnique({ where: { tokenHash } });
  if (!device || device.revokedAt || device.expiresAt < new Date()) return null;
  const user = await tx.user.findUnique({ where: { id: device.userId } });
  if (!user || user.status !== 'ACTIVE' || user.processingRestrictedAt || user.anonymizedAt || user.sessionsVersion !== device.sessionsVersion) return null;
  return { device, user };
}

async function limited(req: Request) {
  if (!(await allow(`quick:${addressKey(req.ip)}:${req.tenantId}`, 60, 10 * 60_000))) throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'Too many attempts. Wait a few minutes.');
}

/** Remembers this device for the person signed in on it (the app calls it after each full sign-in). */
quickSignedInRouter.post(
  '/quick/device',
  h(async (req, res) => {
    const a = authOf(req);
    const raw = rawOf(req);
    const fresh = randomBytes(32).toString('base64url');
    // From the sign-in itself, so opening the app doesn't stretch it.
    const expiresAt = new Date((a.authenticatedAt?.getTime() ?? Date.now()) + QUICK_DEVICE_DAYS * 86_400_000);
    // Someone who neither punches nor works alone has nothing to open here, but the device is no longer the last person's.
    const wanted = a.permissions.has('timeclock.punch') || a.permissions.has('lonework.self');
    const seen = { sessionId: a.session?.id ?? null, device: deviceLabel(req.header('user-agent')) };
    const kept = await withTenant(a.tenantId, async (tx) => {
      const cur = await known(tx, raw, true);
      if (wanted && cur?.user.id === a.userId) {
        await tx.trustedDevice.update({ where: { id: cur.device.id }, data: { expiresAt, failedPins: 0, ...seen } });
        return true;
      }
      // One person per device: the last to sign in on it.
      if (raw) await tx.trustedDevice.updateMany({ where: { tokenHash: sha(raw), revokedAt: null }, data: { revokedAt: new Date() } });
      return false;
    });
    const cookie = { ...cookieOpts(), maxAge: Math.max(0, expiresAt.getTime() - Date.now()) };
    if (kept) res.cookie(QUICK_COOKIE, raw, cookie);
    else if (!wanted) res.clearCookie(QUICK_COOKIE, cookieOpts());
    else if (!(await allow(`quick-device:${a.userId}`, 20, 60 * 60_000))) {
      // Each newly remembered device is a row kept for 30 days.
      res.clearCookie(QUICK_COOKIE, cookieOpts());
      throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'Too many attempts. Wait a few minutes.');
    } else {
      await withTenant(a.tenantId, (tx) => tx.trustedDevice.create({ data: { tenantId: a.tenantId, userId: a.userId, tokenHash: sha(fresh), sessionsVersion: a.sessionsVersion ?? 0, expiresAt, ...seen } }));
      res.cookie(QUICK_COOKIE, fresh, cookie);
    }
    res.status(204).end();
  }),
);

/** Forgets this device: signing out by hand, or "Not you?". The cookie alone is enough. */
quickRouter.delete(
  '/quick/device',
  h(async (req, res) => {
    const raw = rawOf(req);
    if (raw) await withTenant(req.tenantId!, (tx) => tx.trustedDevice.updateMany({ where: { tokenHash: sha(raw), revokedAt: null }, data: { revokedAt: new Date() } }));
    res.clearCookie(QUICK_COOKIE, cookieOpts());
    res.status(204).end();
  }),
);

/** What the sign-in page offers on this device: a first name and the ways to confirm, or null. */
quickRouter.get(
  '/quick',
  h(async (req, res) => {
    const raw = rawOf(req);
    if (!raw) return void res.json(null);
    await limited(req);
    const out = await withTenant(req.tenantId!, async (tx) => {
      const k = await known(tx, raw);
      if (!k) return null;
      return { firstName: k.user.firstName, pin: !!k.user.kioskPinHash && !!k.user.employeeNumber, passkey: (await tx.passkey.count({ where: { userId: k.user.id } })) > 0 };
    });
    if (!out) res.clearCookie(QUICK_COOKIE, cookieOpts());
    res.json(out);
  }),
);

async function rpFor(req: Request) {
  const sub = subdomainOf(req);
  const t = sub ? await lookupTenant(sub) : null;
  if (!sub || !t) throw notFound('Organization');
  return tenantRp(sub, t.name);
}

quickRouter.post(
  '/quick/passkey/options',
  h(async (req, res) => {
    await limited(req);
    const k = await withTenant(req.tenantId!, async (tx) => {
      const found = await known(tx, rawOf(req));
      return found && { userId: found.user.id, passkeys: await tx.passkey.findMany({ where: { userId: found.user.id } }) };
    });
    if (!k) throw unknownDevice();
    if (!k.passkeys.length) throw new HttpError(404, 'NO_PASSKEY', 'No passkey on this account. Use your password.');
    res.json(await authenticationOptions(await rpFor(req), 'quick', k.passkeys, { tenantId: req.tenantId, userId: k.userId }));
  }),
);

/**
 * The kiosk PIN on a known device: throws the refusal. The shared counts and the PIN check use their
 * own connections, so none of it runs inside a transaction (many tries at once would each hold one
 * and wait for another); the place taken before the check keeps parallel guesses under the limit.
 */
async function checkPin({ user, device }: Known, pin: string): Promise<void> {
  const tenantId = user.tenantId;
  const locked = () => new HttpError(429, 'QUICK_LOCKED', 'Too many wrong PINs. Use your passkey or sign in, or try again later.');
  if (!user.kioskPinHash || !user.employeeNumber) throw new HttpError(409, 'QUICK_NO_PIN', 'You haven’t set a kiosk PIN. Use your passkey or sign in.');
  // The same count as the facility kiosk's, so a phone doesn't give more guesses.
  const key = pinKey(tenantId, user.employeeNumber);
  const slot = await reservePin(key);
  if (!slot) throw locked();
  if (await pinMatches(pin, user.kioskPinHash)) return slot();
  const forgotten = await withTenant(tenantId, async (tx) => {
    // One statement per wrong PIN, so parallel ones are counted one by one, and one of them forgets the device.
    const { failedPins } = await tx.trustedDevice.update({ where: { id: device.id }, data: { failedPins: { increment: 1 } }, select: { failedPins: true } });
    if (failedPins < QUICK_PIN_TRIES) return false;
    const { count } = await tx.trustedDevice.updateMany({ where: { id: device.id, revokedAt: null }, data: { revokedAt: new Date() } });
    if (count) await audit(tx, { tenantId, actorId: null, action: 'quick.device_forgotten', entity: 'User', entityId: user.id, after: { wrongPins: QUICK_PIN_TRIES } });
    return true;
  });
  const lock = await lockAfterFailure(key);
  if (lock) {
    kioskPinLocks.inc({ scope: 'employee' });
    await withTenant(tenantId, (tx) => audit(tx, { tenantId, actorId: null, action: 'quick.pin_locked', entity: 'User', entityId: user.id, after: { locks: lock.locks } }));
  }
  if (forgotten) throw new HttpError(401, 'QUICK_FORGOTTEN', 'Too many wrong PINs, so this device was forgotten. Sign in to the app.');
  throw lock ? locked() : new HttpError(401, 'QUICK_WRONG_PIN', 'That PIN isn’t right.');
}

quickRouter.post(
  '/quick/unlock',
  h(async (req, res) => {
    await limited(req);
    const body = z.union([z.object({ pin: z.string().regex(/^\d{4,6}$/) }), z.object({ challengeId: uuid, response: credential })]).parse(req.body);
    const tenantId = req.tenantId!;
    const raw = rawOf(req);
    const k = await withTenant(tenantId, (tx) => known(tx, raw));
    if (!k) throw unknownDevice();
    let proven: { id: string; counter: number } | null = null;
    if ('pin' in body) await checkPin(k, body.pin);
    else {
      const response = body.response as unknown as AuthenticationResponseJSON;
      const passkey = await withTenant(tenantId, (tx) => tx.passkey.findFirst({ where: { credentialId: String(response.id ?? ''), userId: k.user.id } }));
      const { newCounter } = await verifyAuthentication(await rpFor(req), body.challengeId, 'quick', response, passkey);
      proven = { id: passkey!.id, counter: newCounter };
    }
    const out = await withTenant(tenantId, async (tx) => {
      // Still this person's device, and still theirs to open: anything may have ended it while this was checked.
      const still = await known(tx, raw);
      if (!still || still.user.id !== k.user.id) return null;
      if (proven) {
        const used = await tx.passkey.updateMany({ where: { id: proven.id, userId: k.user.id }, data: { counter: proven.counter, lastUsedAt: new Date() } });
        if (!used.count) return null; // removed meanwhile
      } else if (still.device.failedPins) await tx.trustedDevice.update({ where: { id: k.device.id }, data: { failedPins: 0 } });
      await audit(tx, { tenantId, actorId: k.user.id, action: 'quick.unlock', entity: 'User', entityId: k.user.id, after: { with: proven ? 'passkey' : 'pin' } });
      return still.user;
    });
    if (!out) throw unknownDevice();
    res.json({ accessToken: await signAccessToken({ sub: out.id, tid: tenantId, roles: out.roles, quick: true, sv: out.sessionsVersion }, QUICK_TOKEN_SECONDS) });
  }),
);

/** Everything the quick screen shows: the open punch, the shift to clock in for (or where), and a working-alone session. */
quickSignedInRouter.get(
  '/quick/state',
  h(async (req, res) => {
    const a = authOf(req);
    const features = await tenantFeatures(a.tenantId);
    const punches = a.permissions.has('timeclock.punch') && features.timeclock;
    const alone = a.permissions.has('lonework.self') && features.loneWork;
    res.json(
      await withTenant(a.tenantId, async (tx) => {
        const now = Date.now();
        const u = await tx.user.findUniqueOrThrow({ where: { id: a.userId }, select: { firstName: true } });
        const open = punches ? await tx.timePunch.findFirst({ where: { userId: a.userId, clockOut: null }, include: { facility: { select: { name: true, timezone: true } } } }) : null;
        const shift =
          punches && !open
            ? await tx.shift.findFirst({ where: { userId: a.userId, status: 'PUBLISHED', startsAt: { lte: new Date(now + EARLY_MS) }, endsAt: { gt: new Date(now) } }, orderBy: { startsAt: 'asc' }, include: { facility: { select: { name: true, timezone: true } } } })
            : null;
        const choose = punches && !open && !shift;
        const lone = alone ? await tx.loneWorkSession.findFirst({ where: { userId: a.userId, status: { not: 'ENDED' } }, orderBy: { startedAt: 'desc' } }) : null;
        return {
          userId: a.userId,
          firstName: u.firstName,
          punches,
          open: open && { id: open.id, localClockIn: localIso(open.clockIn, open.facility.timezone), facility: open.facility.name },
          shift: shift && { id: shift.id, facilityId: shift.facilityId, facility: shift.facility.name, localStartsAt: localIso(shift.startsAt, shift.facility.timezone) },
          facilities: choose ? await tx.facility.findMany({ select: { id: true, name: true }, orderBy: { name: 'asc' } }) : [],
          positions: choose ? (await tx.userPosition.findMany({ where: { userId: a.userId }, select: { position: { select: { id: true, name: true, nameFr: true } } } })).map((p) => p.position) : [],
          loneWork: lone && view(lone),
        };
      }),
    );
  }),
);
