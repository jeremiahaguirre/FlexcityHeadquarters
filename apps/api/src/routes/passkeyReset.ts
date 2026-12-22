/** Passkey reset links (D-35): sent by HR or the person's department manager, used by the person. */
import { createHash } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { authOf, requireRecentAuth } from '../auth/middleware.js';
import { allow } from '../auth/rateLimit.js';
import { epochSeconds, markReauthenticated, revokeOtherSessions, signAccessToken } from '../auth/tokens.js';
import { withTenant } from '../lib/db.js';
import { HttpError } from '../lib/errors.js';
import { resetRightOf, sendPasskeyReset, usePasskeyReset } from '../services/auth/passkeyReset.js';
import { forgetSessions } from '../services/people/customRoles.js';
import { COOKIE } from './auth.js';
import { h } from './context.js';

export const passkeyResetRouter = Router();
const uuid = z.string().uuid();
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

passkeyResetRouter.post(
  '/users/:id/passkey-reset',
  requireRecentAuth,
  h(async (req, res) => {
    const a = authOf(req);
    const id = uuid.parse(req.params.id);
    if (!(await allow(`passkey-reset:${a.userId}`, 10, 60 * 60_000))) throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'Too many resets sent. Try again later.');
    await withTenant(a.tenantId, async (tx) => {
      const via = await resetRightOf(tx, a, id);
      await sendPasskeyReset(tx, a.tenantId, id, { userId: a.userId, via });
    });
    res.status(202).json({ ok: true });
  }),
);

/**
 * The person uses the link from their own session (it may still owe a passkey). Under /api/auth so
 * the refresh cookie comes along (its path) and the session is marked, and so it works while the
 * organization is suspended for billing, like signing in. Their passkeys go, every other session
 * ends (the lost passkey may be in someone else's hands), and this one may set up a new passkey.
 * Mounted on the signed-in API right after requireAuth, before consent (routes/features.ts).
 */
export const passkeyResetUseRouter = Router();
passkeyResetUseRouter.post(
  '/auth/passkey-reset',
  h(async (req, res) => {
    const a = authOf(req);
    const { token } = z.object({ token: z.string().min(20).max(100) }).parse(req.body);
    if (!(await allow(`passkey-reset-use:${a.userId}`, 10, 15 * 60_000))) throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'Too many tries. Wait a few minutes.');
    const raw = req.cookies?.[COOKIE] as string | undefined;
    const out = await withTenant(a.tenantId, async (tx) => {
      const removed = await usePasskeyReset(tx, a, token, sha256);
      const ended = await revokeOtherSessions(tx, a.userId, { raw, authenticatedAt: a.authenticatedAt });
      // Like a confirmed code: enough to set up a first passkey, never the factor itself.
      const marked = await markReauthenticated(tx, a.userId, raw, new Date(), true);
      const sv = (await tx.user.findUniqueOrThrow({ where: { id: a.userId }, select: { sessionsVersion: true } })).sessionsVersion;
      return { removed, ended, sv, marked };
    });
    await forgetSessions(a.userId);
    res.json({ removed: out.removed, sessionsEnded: out.ended, accessToken: await signAccessToken({ sub: a.userId, tid: a.tenantId, roles: a.roles, aat: epochSeconds(), mfa: true, ...(a.ssoStrength ? { sso: a.ssoStrength } : {}), sid: a.session?.id ?? out.marked, sv: out.sv }) });
  }),
);
