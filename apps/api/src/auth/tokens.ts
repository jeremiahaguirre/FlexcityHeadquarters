/**
 * Session tokens and passwords: short-lived signed access tokens, rotating refresh tokens kept as
 * hashes (a reused one revokes its whole family), and scrypt password hashes.
 */
import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { AccessRole } from '../generated/prisma/client.js';
import { SignJWT, jwtVerify } from 'jose';
import { config } from '../config.js';
import type { Tx } from '../lib/db.js';
import { STAFF_LIMITS, endSessions, ensureSession, pastLimit } from './sessions.js';

const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export interface AccessClaims {
  sub: string; // user id
  tid: string; // tenant id
  roles: AccessRole[];
  /** When the person last proved who they are (epoch seconds). Absent = unknown, never "recent". */
  aat?: number;
  /** This session proved a second factor (a passkey, or a code by email or text). */
  mfa?: boolean;
  /** This session proved a passkey (RefreshToken.passkeyAt): the factor every city staff role needs (D-38). */
  pk?: boolean;
  /** The session it belongs to (UserSession, RefreshToken.familyId): its limits and end apply on every request. */
  sid?: string;
  /** An FH support visit (SupportSession id): read-only, consent-based. */
  sup?: string;
  /** Quick punch (routes/quick.ts): opens punches and working-alone check-ins only. */
  quick?: boolean;
  /** Signed in by single sign-on: what the provider proved (RefreshToken.ssoStrength). */
  sso?: SsoStrength;
  /** The person's sessions version when it was issued (User.sessionsVersion); absent = 0. */
  sv?: number;
}

/**
 * What an identity provider proved: no phishing-resistant method, one, or one within 15 minutes.
 * 'legacy' marks a session that was already open at the release (its migration): it is held to the
 * rule like 'weak', but it may not have come from single sign-on at all, so it gets none of the
 * allowances made for a real SSO sign-in.
 */
export type SsoStrength = 'weak' | 'phr' | 'phr_fresh' | 'legacy';
const SSO_STRENGTHS: readonly string[] = ['weak', 'phr', 'phr_fresh', 'legacy'];
export const asSsoStrength = (v: unknown): SsoStrength | undefined => (typeof v === 'string' && SSO_STRENGTHS.includes(v) ? (v as SsoStrength) : undefined);

const secret = () => new TextEncoder().encode(config().JWT_SECRET);

export async function signAccessToken(claims: AccessClaims, ttlSeconds?: number): Promise<string> {
  return new SignJWT({ tid: claims.tid, roles: claims.roles, ...(claims.aat ? { aat: claims.aat } : {}), ...(claims.mfa ? { mfa: true } : {}), ...(claims.pk ? { pk: true } : {}), ...(claims.sid ? { sid: claims.sid } : {}), ...(claims.sup ? { sup: claims.sup } : {}), ...(claims.quick ? { quick: true } : {}), ...(claims.sso ? { sso: claims.sso } : {}), ...(claims.sv ? { sv: claims.sv } : {}) })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(claims.sub)
    .setIssuedAt()
    .setExpirationTime(ttlSeconds ? `${ttlSeconds}s` : `${config().ACCESS_TOKEN_TTL_SECONDS}s`)
    .sign(secret());
}

export async function verifyAccessToken(token: string): Promise<AccessClaims> {
  const { payload } = await jwtVerify(token, secret(), { algorithms: ['HS256'] });
  if (typeof payload.sub !== 'string' || typeof payload.tid !== 'string' || !Array.isArray(payload.roles)) {
    throw new Error('Malformed token');
  }
  return { sub: payload.sub, tid: payload.tid, roles: payload.roles as AccessRole[], aat: typeof payload.aat === 'number' ? payload.aat : undefined, mfa: payload.mfa === true, ...(payload.pk === true ? { pk: true } : {}), ...(typeof payload.sid === 'string' ? { sid: payload.sid } : {}), ...(typeof payload.sup === 'string' ? { sup: payload.sup } : {}), ...(payload.quick !== undefined ? { quick: true } : {}), ...(asSsoStrength(payload.sso) ? { sso: asSsoStrength(payload.sso) } : {}), ...(typeof payload.sv === 'number' ? { sv: payload.sv } : {}) };
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/**
 * Issue an opaque refresh token. Only its hash is stored. A new `familyId` starts a session
 * (sessions.ts); no refresh token outlives its session's longest possible time.
 */
export async function issueRefreshToken(
  tx: Tx,
  tenantId: string,
  userId: string,
  familyId: string = randomUUID(),
  authenticatedAt: Date = new Date(),
  mfaAt: Date | null = null,
  ssoStrength: SsoStrength | null = null,
  passkeyAt: Date | null = null,
): Promise<string> {
  const raw = randomBytes(32).toString('base64url');
  const { startedAt } = await ensureSession(tx, tenantId, userId, familyId);
  await tx.refreshToken.create({
    data: {
      tenantId,
      userId,
      familyId,
      authenticatedAt,
      mfaAt,
      ssoStrength,
      passkeyAt,
      tokenHash: sha256(raw),
      expiresAt: new Date(startedAt.getTime() + STAFF_LIMITS.absoluteMs),
    },
  });
  return raw;
}

/**
 * Rotate a refresh token. Presenting an already-revoked token means it was
 * stolen and replayed: the whole family is revoked and the user must log in again.
 * A session past everyone's limits ends here (`ended`). The shorter ones for HR-level powers are
 * requireAuth's: refreshing isn't activity, so nothing is lost by the time it looks.
 */
export async function rotateRefreshToken(
  tx: Tx,
  raw: string,
): Promise<{ ended: 'idle' | 'absolute' } | { ended?: undefined; userId: string; tenantId: string; sessionId: string; startedAt: Date; token: string; authenticatedAt: Date; mfa: boolean; passkey: boolean; ssoStrength: SsoStrength | null } | null> {
  const found = await tx.refreshToken.findUnique({ where: { tokenHash: sha256(raw) }, select: { userId: true } });
  if (!found) return null;
  // Waits for an "end other sessions" in progress, then reads the token as it left it: a rotation
  // can't slip a new token past it (SEC-31).
  await lockSessions(tx, found.userId, 'rotate');
  const existing = await tx.refreshToken.findUnique({ where: { tokenHash: sha256(raw) } });
  if (!existing) return null;
  if (existing.revokedAt || existing.expiresAt < new Date()) {
    if (existing.revokedAt) {
      await endSessions(tx, { id: existing.familyId }, 'reused');
    }
    return null;
  }
  const session = await ensureSession(tx, existing.tenantId, existing.userId, existing.familyId);
  const over = pastLimit(session, STAFF_LIMITS);
  if (over || session.endedAt) {
    await endSessions(tx, { id: existing.familyId }, over ?? 'ended');
    return over ? { ended: over } : null;
  }
  // The row as it is once locked: a step-up or second factor that committed meanwhile is carried over.
  const current = await tx.refreshToken.update({ where: { id: existing.id }, data: { revokedAt: new Date() } });
  // Rotation keeps the original sign-in time and second factor: refreshing is not proving who you are.
  const token = await issueRefreshToken(tx, current.tenantId, current.userId, current.familyId, current.authenticatedAt, current.mfaAt, asSsoStrength(current.ssoStrength) ?? null, current.passkeyAt);
  return { userId: current.userId, tenantId: current.tenantId, sessionId: current.familyId, startedAt: session.startedAt, token, authenticatedAt: current.authenticatedAt, mfa: !!current.mfaAt, passkey: !!current.passkeyAt, ssoStrength: asSsoStrength(current.ssoStrength) ?? null };
}

/**
 * Ends every other session of the person (SEC-31): after a password change or a passkey removal,
 * a session someone else holds stops working. The session making the change stays signed in: the
 * one whose refresh cookie came with the request, or else (the cookie is only sent to /api/auth)
 * the one whose last sign-in matches the access token's (`aat`, to the second). Returns how many ended.
 */
export async function revokeOtherSessions(tx: Tx, userId: string, current: { raw?: string; authenticatedAt?: Date | null }): Promise<number> {
  // No rotation of this person's tokens runs meanwhile, so every family read here is every family there is.
  await lockSessions(tx, userId, 'end');
  // Access tokens from before stop working too (auth/middleware.ts); this session gets a new one by refreshing.
  await tx.user.update({ where: { id: userId }, data: { sessionsVersion: { increment: 1 } } });
  const live = await tx.refreshToken.findMany({ where: { userId, revokedAt: null }, select: { id: true, familyId: true, tokenHash: true, authenticatedAt: true } });
  const byCookie = current.raw ? live.find((t) => t.tokenHash === sha256(current.raw!)) : undefined;
  const sec = (d: Date | null | undefined) => (d ? Math.floor(d.getTime() / 1000) : null);
  const keep = new Set(byCookie ? [byCookie.familyId] : live.filter((t) => current.authenticatedAt && sec(t.authenticatedAt) === sec(current.authenticatedAt)).map((t) => t.familyId));
  return endSessions(tx, { userId, id: { notIn: [...keep] } }, 'ended');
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

/** Signs out the session behind this refresh token, and returns its id. */
export async function revokeRefreshFamily(tx: Tx, raw: string): Promise<string | null> {
  const existing = await tx.refreshToken.findUnique({ where: { tokenHash: sha256(raw) } });
  if (!existing) return null;
  await endSessions(tx, { id: existing.familyId }, 'signed_out');
  return existing.familyId;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, 64);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, saltB64, keyB64] = stored.split('$');
  if (scheme !== 'scrypt' || !saltB64 || !keyB64) return false;
  const expected = Buffer.from(keyB64, 'base64');
  const actual = await scryptAsync(password, Buffer.from(saltB64, 'base64'), expected.length);
  return timingSafeEqual(expected, actual);
}

export const epochSeconds = (d: Date = new Date()) => Math.floor(d.getTime() / 1000);

/**
 * Marks the session behind this refresh token as just re-authenticated (step-up), only when it is
 * `userId`'s own: the cookie and the access token of a request can belong to different people, and
 * proving who you are says nothing about someone else's session (review of #172). The stored row
 * decides: with no cookie, or one that isn't theirs, there is no such row and nothing is marked.
 * `mfa`: it was done with a passkey or a one-time code, so the session now has a second factor.
 * `passkey`: it was a passkey, which also settles what single sign-on didn't prove (ssoStrength).
 * Returns the marked session's id, for the new access token: one from before sessions had an id (`sid`)
 * gets it here, so confirming who you are never renews a token no limit applies to.
 */
export async function markReauthenticated(tx: Tx, userId: string, raw: string | undefined, at: Date = new Date(), mfa = false, passkey = false): Promise<string | undefined> {
  const existing = await tx.refreshToken.findUnique({ where: { tokenHash: sha256(raw ?? ''), userId } });
  if (!existing) return undefined;
  // Waits for a refresh rotating this family right now, so the token it issues is marked too
  // (the update below then sees it); without this the mark could land only on the revoked one.
  await tx.$queryRaw`SELECT id FROM "RefreshToken" WHERE "familyId" = ${existing.familyId}::uuid AND "revokedAt" IS NULL FOR UPDATE`;
  await tx.refreshToken.updateMany({ where: { familyId: existing.familyId, revokedAt: null }, data: { authenticatedAt: at, ...(mfa ? { mfaAt: at } : {}), ...(passkey ? { ssoStrength: null, passkeyAt: at } : {}) } });
  return (await ensureSession(tx, existing.tenantId, userId, existing.familyId)).id;
}

/** The browser's current session (not rotated, nothing changed), or null when it has ended. */
export async function liveSession(tx: Tx, raw: string): Promise<{ userId: string; tenantId: string; familyId: string; authenticatedAt: Date; mfaAt: Date | null; passkeyAt: Date | null } | null> {
  const s = await tx.refreshToken.findUnique({ where: { tokenHash: sha256(raw) }, select: { userId: true, tenantId: true, familyId: true, authenticatedAt: true, mfaAt: true, passkeyAt: true, revokedAt: true, expiresAt: true } });
  if (!s || s.revokedAt || s.expiresAt < new Date()) return null;
  const session = await tx.userSession.findUnique({ where: { id: s.familyId } });
  if (session && (session.endedAt || pastLimit(session, STAFF_LIMITS))) return null;
  return { userId: s.userId, tenantId: s.tenantId, familyId: s.familyId, authenticatedAt: s.authenticatedAt, mfaAt: s.mfaAt, passkeyAt: s.passkeyAt };
}
