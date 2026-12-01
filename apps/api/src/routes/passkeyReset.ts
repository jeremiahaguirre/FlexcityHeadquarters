/** Passkey reset links (D-35): sent by HR or the person's department manager, used by the person. */
import { createHash } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { authOf, requireRecentAuth } from '../auth/middleware.js';
import { allow } from '../auth/rateLimit.js';
import { epochSeconds, markReauthenticated, signAccessToken } from '../auth/tokens.js';
import { withTenant } from '../lib/db.js';
import { HttpError } from '../lib/errors.js';
import { resetRightOf, sendPasskeyReset, usePasskeyReset } from '../services/auth/passkeyReset.js';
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

/** From the person's own session (it may still owe a passkey): removes their passkeys so they set up a new one. */
passkeyResetRouter.post(
  '/me/passkey-reset',
  h(async (req, res) => {
    const a = authOf(req);
    const { token } = z.object({ token: z.string().min(20).max(100) }).parse(req.body);
    if (!(await allow(`passkey-reset-use:${a.userId}`, 10, 15 * 60_000))) throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'Too many tries. Wait a few minutes.');
    const raw = req.cookies?.[COOKIE] as string | undefined;
    const removed = await withTenant(a.tenantId, async (tx) => {
      const n = await usePasskeyReset(tx, a, token, sha256);
      // Like a confirmed code: enough to set up a first passkey, never the factor itself. Marked on this
      // browser's session so a refresh keeps it; with no session cookie there is nothing to mark.
      await markReauthenticated(tx, raw ?? '', new Date(), true);
      return n;
    });
    res.json({ removed, accessToken: await signAccessToken({ sub: a.userId, tid: a.tenantId, roles: a.roles, aat: epochSeconds(), mfa: true, ...(a.ssoStrength ? { sso: a.ssoStrength } : {}), sv: a.sessionsVersion }) });
  }),
);
