/**
 * Passkey sign-in, setup and the "confirm it's you" second step for
 * organization users. See services/auth/passkeys.ts.
 */
import { randomUUID } from 'node:crypto';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { Router } from 'express';
import { notify, usersWithPermission } from '../services/notifications/notifier.js';
import { z } from 'zod';
import { authOf, requireAuth, requireRecentAuth } from '../auth/middleware.js';
import { epochSeconds, issueRefreshToken, lockSessions, markReauthenticated, revokeOtherSessions, signAccessToken, verifyPassword } from '../auth/tokens.js';
import { forgetSessions } from '../services/people/customRoles.js';
import type { AuthContext } from '../auth/middleware.js';
import { allow, reserve } from '../auth/rateLimit.js';
import { signedInFrom } from '../auth/bruteForce.js';
import { addressKey } from '../lib/address.js';
import { type Tx, audit, withTenant } from '../lib/db.js';
import { codesAllowed } from './mfaCodes.js';
import { HttpError, notFound } from '../lib/errors.js';
import { authenticationOptions, deviceName, registrationOptions, tenantRp, verifyAuthentication, verifyRegistration } from '../services/auth/passkeys.js';
import { COOKIE, cookieOpts } from './auth.js';
import { h, lookupTenant, subdomainOf } from './context.js';
import { permissionsFor } from '../auth/permissions.js';
import { connectionFor, ready } from '../services/auth/sso.js';

const uuid = z.string().uuid();
// Shapes are checked by the WebAuthn library; here we only bound their size.
const credential = z.record(z.string(), z.unknown()).refine((v) => JSON.stringify(v).length < 20_000, 'Too large');

async function rpFor(req: Parameters<typeof subdomainOf>[0]) {
  const sub = subdomainOf(req);
  const t = sub ? await lookupTenant(sub) : null;
  if (!sub || !t) throw notFound('Organization');
  return tenantRp(sub, t.name);
}

const stored = (p: { credentialId: string; publicKey: Uint8Array; counter: number; transports: string[] }) => p;

// ------------------------------------------------------------ Sign in (public)
export const passkeyAuthRouter = Router();

passkeyAuthRouter.post(
  '/auth/passkey/options',
  h(async (req, res) => {
    if (!await allow(`passkey:${addressKey(req.ip)}:${req.tenantId}`, 60, 10 * 60_000)) throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'Too many attempts. Wait a few minutes.');
    // Discoverable credentials: the device offers this organization's passkeys itself.
    res.json(await authenticationOptions(await rpFor(req), 'login', [], { tenantId: req.tenantId }));
  }),
);

passkeyAuthRouter.post(
  '/auth/passkey',
  h(async (req, res) => {
    // The options call is limited, and each challenge is single-use, but a client can fetch many: limit the answers too.
    // Only answers that fail stay counted (the slot is given back on success): an office behind one address can all sign in.
    const slot = await reserve(`passkey-signin:${addressKey(req.ip)}:${req.tenantId}`, 30, 10 * 60_000);
    if (!slot) throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'Too many attempts. Wait a few minutes.');
    const body = z.object({ challengeId: uuid, response: credential }).parse(req.body);
    const response = body.response as unknown as AuthenticationResponseJSON;
    const tenantId = req.tenantId!;
    const rp = await rpFor(req);
    const passkey = await withTenant(tenantId, (tx) => tx.passkey.findUnique({ where: { credentialId: String(response.id ?? '') } }));
    const { newCounter } = await verifyAuthentication(rp, body.challengeId, 'login', response, passkey ? stored(passkey) : null);
    const out = await withTenant(tenantId, async (tx) => {
      // The person before the passkey, as whatever removes passkeys does (ssoLinkPasskeys.ts, a removal, a
      // reset): the other way round, the two can deadlock.
      await lockSessions(tx, passkey!.userId, 'rotate');
      const user = await tx.user.findUniqueOrThrow({ where: { id: passkey!.userId } });
      if (user.status !== 'ACTIVE' || user.processingRestrictedAt || user.anonymizedAt) throw new HttpError(401, 'INVALID_CREDENTIALS', 'This account can’t sign in.');
      // The same doors as password sign-in: closed organizations and single-sign-on-only ones.
      const canConfigure = permissionsFor(user.roles).has('tenant.configure');
      const org = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { disabledAt: true } });
      if (org.disabledAt && !canConfigure) throw new HttpError(403, 'ORG_DISABLED', 'This organization’s account is closed. Contact FlexcityHeadquarters.');
      const sso = await connectionFor(tx);
      if (ready(sso) && sso.enforced && !canConfigure) throw new HttpError(403, 'SSO_REQUIRED', 'Your organization signs in with single sign-on.');
      // Removed while this sign-in waited: it no longer signs anyone in.
      const used = await tx.passkey.updateMany({ where: { id: passkey!.id }, data: { counter: newCounter, lastUsedAt: new Date() } });
      if (!used.count) throw new HttpError(401, 'PASSKEY_UNKNOWN', 'This passkey isn’t registered here. Sign in with your password.');
      // A passkey proves it's them: this network's failures are forgotten and it becomes a known network.
      const knownNetworks = await signedInFrom('org', `${tenantId}:${user.email.toLowerCase()}`, req.ip, user.knownNetworks);
      const stillLocked = !!user.lockedUntil && user.lockedUntil > new Date();
      await tx.user.update({ where: { id: user.id }, data: { knownNetworks, ...(stillLocked ? {} : { failedLoginCount: 0, lockedUntil: null, lockoutLevel: 0 }) } });
      // A passkey is something you have, unlocked by something you are or know: both factors.
      const now = new Date();
      const sid = randomUUID();
      return { user, sid, refresh: await issueRefreshToken(tx, tenantId, user.id, sid, now, now, null, now) };
    });
    await slot();
    res.cookie(COOKIE, out.refresh, cookieOpts());
    res.json({
      accessToken: await signAccessToken({ sub: out.user.id, tid: tenantId, roles: out.user.roles, aat: epochSeconds(), mfa: true, pk: true, sid: out.sid, sv: out.user.sessionsVersion }),
      user: { id: out.user.id, firstName: out.user.firstName, lastName: out.user.lastName, roles: out.user.roles, locale: out.user.locale },
    });
  }),
);

// ------------------------------------------- Confirm it's you (signed in)
passkeyAuthRouter.post(
  '/auth/step-up/options',
  requireAuth,
  h(async (req, res) => {
    const a = authOf(req);
    const mine = await withTenant(a.tenantId, (tx) => tx.passkey.findMany({ where: { userId: a.userId } }));
    if (!mine.length) throw new HttpError(404, 'NO_PASSKEY', 'No passkey on this account. Use your password.');
    res.json(await authenticationOptions(await rpFor(req), 'step-up', mine.map(stored), { tenantId: a.tenantId, userId: a.userId }));
  }),
);

/** Proves it's still you, with a passkey or your password; the session counts as freshly signed in. */
passkeyAuthRouter.post(
  '/auth/step-up',
  requireAuth,
  h(async (req, res) => {
    const a = authOf(req);
    const body = z.union([z.object({ challengeId: uuid, response: credential }), z.object({ password: z.string().min(1) })]).parse(req.body);
    if (!await allow(`stepup:${a.userId}`, 10, 10 * 60_000)) throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'Too many attempts. Wait a few minutes.');
    if ('password' in body) {
      const user = await withTenant(a.tenantId, (tx) => tx.user.findUniqueOrThrow({ where: { id: a.userId } }));
      if (!user.passwordHash || !(await verifyPassword(body.password, user.passwordHash))) throw new HttpError(401, 'WRONG_PASSWORD', 'That password isn’t right.');
    } else {
      const response = body.response as unknown as AuthenticationResponseJSON;
      const passkey = await withTenant(a.tenantId, (tx) => tx.passkey.findFirst({ where: { credentialId: String(response.id ?? ''), userId: a.userId } }));
      const { newCounter } = await verifyAuthentication(await rpFor(req), body.challengeId, 'step-up', response, passkey ? stored(passkey) : null);
      await withTenant(a.tenantId, (tx) => tx.passkey.update({ where: { id: passkey!.id }, data: { counter: newCounter, lastUsedAt: new Date() } }));
    }
    const usedPasskey = !('password' in body);
    const raw = req.cookies?.[COOKIE] as string | undefined;
    const marked = await withTenant(a.tenantId, (tx) => markReauthenticated(tx, a.userId, raw, new Date(), usedPasskey, usedPasskey));
    // A password step-up doesn't settle what single sign-on didn't prove; the token keeps it (so does the refresh row).
    res.json({ accessToken: await signAccessToken({ sub: a.userId, tid: a.tenantId, roles: a.roles, aat: epochSeconds(), mfa: a.mfa || usedPasskey, ...(usedPasskey || a.passkey ? { pk: true } : {}), ...(!usedPasskey && a.ssoStrength ? { sso: a.ssoStrength } : {}), sid: a.session?.id ?? marked, sv: a.sessionsVersion }) });
  }),
);

// ------------------------------------------------ Manage my passkeys
export const myPasskeysRouter = Router();

/** A session that really came from single sign-on ('legacy' may not have) and still owes a passkey. */
const unprovenSso = (a: AuthContext) => a.passkeyRequired && a.ssoStrength !== undefined && a.ssoStrength !== 'legacy';

/**
 * While a required second factor is missing, someone holding only the password
 * may add a first passkey, but not add more or remove any.
 */
async function enrolmentOnly(a: AuthContext, existing: number, tx?: Tx) {
  if (a.mfaPending && existing > 0) throw new HttpError(403, 'MFA_REQUIRED', 'Confirm with your passkey to continue.');
  // Where the organization accepts emailed or texted codes, a password alone doesn't make a first
  // passkey (SEC-02): that would turn a stolen password into a full second-factor session, and a
  // backdoor that outlives a password reset. Confirm with a code first; then add a passkey.
  // A session that really signed in through single sign-on and owes a passkey (WP-38) can't use a
  // code at all, so it enrols its first passkey directly; that enrolment is audited and the person and
  // the HR admins are told (addPasskey). A session only marked at the release ('legacy') may have been
  // a password sign-in, so the code-first rule still applies to it; it signs in again to enrol.
  const ssoOwesPasskey = unprovenSso(a);
  // Where every role needs a passkey (D-38), a code confirmed in this session (or a reset link used)
  // is what opens a first passkey; it is never the factor itself.
  if (a.mfaPending && !ssoOwesPasskey && !a.codeConfirmed && existing === 0 && (await codesAllowed(a.tenantId, tx))) throw new HttpError(403, 'MFA_CODE_FIRST', 'Confirm with a sign-in code first, then add a passkey.');
}

/** The person hears of every passkey added to or removed from their account. */
async function tellOwner(tx: Tx, a: AuthContext, template: 'passkey_added' | 'passkey_removed', name: string) {
  const u = await tx.user.findUniqueOrThrow({ where: { id: a.userId }, select: { email: true, locale: true } });
  await tx.emailOutbox.create({ data: { tenantId: a.tenantId, toEmail: u.email, template, locale: u.locale, params: { name } } });
}

myPasskeysRouter.get(
  '/me/passkeys',
  h(async (req, res) => {
    const a = authOf(req);
    const list = await withTenant(a.tenantId, (tx) => tx.passkey.findMany({ where: { userId: a.userId }, orderBy: { createdAt: 'asc' } }));
    res.json(list.map((p) => ({ id: p.id, name: p.name, createdAt: p.createdAt, lastUsedAt: p.lastUsedAt })));
  }),
);

myPasskeysRouter.post(
  '/me/passkeys/options',
  requireRecentAuth,
  h(async (req, res) => {
    const a = authOf(req);
    const [user, mine] = await withTenant(a.tenantId, (tx) => Promise.all([tx.user.findUniqueOrThrow({ where: { id: a.userId } }), tx.passkey.findMany({ where: { userId: a.userId } })]));
    await enrolmentOnly(a, mine.length);
    if (mine.length >= 10) throw new HttpError(400, 'TOO_MANY_PASSKEYS', 'Remove a passkey before adding another.');
    res.json(await registrationOptions(await rpFor(req), { id: user.id, email: user.email, displayName: `${user.firstName} ${user.lastName}` }, mine.map(stored), 'register', { tenantId: a.tenantId, userId: a.userId }));
  }),
);

/**
 * Adds a passkey. The web sends this to /api/auth/passkeys, where the refresh cookie (path
 * /api/auth) comes along: a first passkey set up as the required second factor then marks the whole
 * session, so it survives a reload and token refreshes. /api/me/passkeys stays for older builds; it
 * can only give the second factor to the answer's access token.
 */
const addPasskey = h(async (req, res) => {
  const a = authOf(req);
  const body = z.object({ challengeId: uuid, response: credential, name: z.string().trim().min(1).max(60).optional() }).parse(req.body);
  const r = await verifyRegistration(await rpFor(req), body.challengeId, 'register', body.response as unknown as RegistrationResponseJSON);
  if (r.challenge.userId !== a.userId) throw new HttpError(400, 'PASSKEY_FAILED', 'That passkey could not be set up.');
  const p = await withTenant(a.tenantId, async (tx) => {
    // Sessions being ended right now end first (ssoLinkPasskeys.ts, a reset), and this one with them: a
    // passkey added alongside would outlive what ended them.
    await lockSessions(tx, a.userId, 'rotate');
    const { sessionsVersion } = await tx.user.findUniqueOrThrow({ where: { id: a.userId }, select: { sessionsVersion: true } });
    if (sessionsVersion !== (a.sessionsVersion ?? 0)) throw new HttpError(401, 'SESSION_ENDED', 'This session was signed out. Sign in again.');
    await enrolmentOnly(a, await tx.passkey.count({ where: { userId: a.userId } }), tx);
    const afterSso = unprovenSso(a);
    const created = await tx.passkey.create({
      data: { tenantId: a.tenantId, userId: a.userId, credentialId: r.credentialId, publicKey: r.publicKey, counter: r.counter, transports: r.transports, name: body.name ?? deviceName(req.header('user-agent')) },
    });
    // `afterUnprovenSso`: on record for HR; nothing acts on it.
    await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'passkey.add', entity: 'User', entityId: a.userId, after: { name: created.name, ...(afterSso ? { afterUnprovenSso: true } : {}) } });
    await tellOwner(tx, a, 'passkey_added', created.name);
    // A first passkey added by a session single sign-on didn't prove (WP-38): until HR-issued
    // enrolment exists (WP-4, WP-9), the person and the HR admins are told, so a stolen IdP sign-in
    // that enrols its own passkey is seen.
    if (a.passkeyRequired) {
      const me = await tx.user.findUniqueOrThrow({ where: { id: a.userId }, select: { firstName: true, lastName: true } });
      // HR by permission (users.write), so custom HR roles and overrides count (test/unit/roleLiterals.test.ts).
      const hr = (await usersWithPermission(tx, a.tenantId, 'users.write', [a.userId])).map((id) => ({ id }));
      // After single sign-on, or a first passkey owed under the every-role rule (D-38).
      await notify(tx, a.tenantId, [
        { userId: a.userId, type: afterSso ? 'passkey_added_after_sso' : 'passkey_first_added', link: '/profile' },
        ...hr.map((h) => ({ userId: h.id, type: afterSso ? 'staff_passkey_added_after_sso' : 'staff_passkey_first_added', params: { name: `${me.firstName} ${me.lastName}` }, link: `/manage/staff/person?id=${a.userId}` })),
      ]);
    }
    return created;
  });
  // Setting up a first passkey with the device's lock counts as the second factor.
  if (a.mfaPending) {
    const raw = req.cookies?.[COOKIE] as string | undefined;
    const marked = await withTenant(a.tenantId, (tx) => markReauthenticated(tx, a.userId, raw, new Date(), true, true));
    const accessToken = await signAccessToken({ sub: a.userId, tid: a.tenantId, roles: a.roles, aat: epochSeconds(), mfa: true, pk: true, sid: a.session?.id ?? marked, sv: a.sessionsVersion });
    return void res.status(201).json({ id: p.id, name: p.name, accessToken });
  }
  res.status(201).json({ id: p.id, name: p.name });
});

myPasskeysRouter.post('/me/passkeys', requireRecentAuth, addPasskey);
passkeyAuthRouter.post('/auth/passkeys', requireAuth, requireRecentAuth, addPasskey);

myPasskeysRouter.delete(
  '/me/passkeys/:id',
  requireRecentAuth,
  h(async (req, res) => {
    const a = authOf(req);
    const id = uuid.parse(req.params.id);
    if (a.mfaPending) throw new HttpError(403, 'MFA_REQUIRED', 'Confirm with your passkey to continue.');
    await withTenant(a.tenantId, async (tx) => {
      await lockSessions(tx, a.userId, 'end'); // the person before the passkey, as at sign-in
      const p = await tx.passkey.findFirst({ where: { id, userId: a.userId }, select: { name: true } });
      if (!p) throw notFound('Passkey');
      await tx.passkey.deleteMany({ where: { id, userId: a.userId } });
      // Removing a passkey someone else added ends their sessions too (SEC-31); this one stays.
      const ended = await revokeOtherSessions(tx, a.userId, { raw: req.cookies?.[COOKIE] as string | undefined, authenticatedAt: a.authenticatedAt });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'passkey.remove', entity: 'User', entityId: a.userId, after: { name: p.name, sessionsEnded: ended } });
      await tellOwner(tx, a, 'passkey_removed', p.name);
    });
    await forgetSessions(a.userId);
    res.status(204).end();
  }),
);
