/**
 * One-time tokens behind emailed links and short sign-in hand-offs (password reset, invitation, SSO,
 * text-message check). Only a hash is stored; each purpose has its own lifetime.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { AuthTokenPurpose } from '../generated/prisma/client.js';
import { config } from '../config.js';
import type { Tx } from '../lib/db.js';
import { lockSessions } from './tokens.js';

const TTL_MS: Record<AuthTokenPurpose, number> = { RESET: 60 * 60_000, INVITE: 7 * 86_400_000, SSO: 2 * 60_000, SSO_MFA: 2 * 60_000, SMS_VERIFY: 10 * 60_000, EMAIL_CHANGE: 24 * 3_600_000, PASSKEY_RESET: 30 * 60_000 };
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/**
 * Issue a one-time link token. Older unused tokens of the same purpose are retired. The person is locked
 * before those, as in consumeAuthToken: the new row refers to the person, so this would otherwise take
 * the same two the other way round.
 */
export async function issueAuthToken(tx: Tx, tenantId: string, userId: string, purpose: AuthTokenPurpose, extra: { ssoStrength?: string } = {}): Promise<string> {
  await lockSessions(tx, userId, 'rotate');
  await tx.authToken.updateMany({ where: { userId, purpose, usedAt: null }, data: { usedAt: new Date() } });
  const raw = randomBytes(32).toString('base64url');
  await tx.authToken.create({ data: { tenantId, userId, purpose, tokenHash: sha(raw), expiresAt: new Date(Date.now() + TTL_MS[purpose]), ssoStrength: extra.ssoStrength ?? null } });
  return raw;
}

/**
 * Returns the user id if the token is valid, and marks it used, once. The person's sessions are locked
 * first (`mode`, lockSessions), as by everything that ends their sessions and links: the token first
 * could deadlock with it. A link ended while this waited is no good any more. One that isn't valid is
 * refused before any lock, so it takes no longer than an unknown one.
 */
export async function consumeAuthToken(tx: Tx, raw: string, purposes: readonly AuthTokenPurpose[], mode: 'rotate' | 'end'): Promise<{ userId: string; purpose: AuthTokenPurpose; ssoStrength: string | null } | null> {
  const t = await tx.authToken.findUnique({ where: { tokenHash: sha(raw) } });
  if (!t || t.usedAt || t.expiresAt < new Date() || !purposes.includes(t.purpose)) return null;
  await lockSessions(tx, t.userId, mode);
  const used = await tx.authToken.updateMany({ where: { id: t.id, usedAt: null, expiresAt: { gt: new Date() } }, data: { usedAt: new Date() } });
  if (!used.count) return null;
  return { userId: t.userId, purpose: t.purpose, ssoStrength: t.ssoStrength };
}

export function appUrl(subdomain: string, path: string): string {
  return config().PUBLIC_APP_URL.replace('{subdomain}', subdomain) + path;
}
