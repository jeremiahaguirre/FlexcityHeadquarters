/**
 * Single sign-on routes. The sign-in ones run before anyone is signed in
 * (mounted with resolveTenant); the settings ones need tenant.configure to look, and an HR
 * administrator for the whole organization to change.
 */
import { randomUUID } from 'node:crypto';
import { addressKey } from '../lib/address.js';
import express, { Router } from 'express';
import { z } from 'zod';
import { appUrl, consumeAuthToken } from '../auth/authTokens.js';
import { authOf, factorProvenRecently, requirePermission, requireRecentAuth, requireModule, requireWholeOrganization } from '../auth/middleware.js';
import { allow } from '../auth/rateLimit.js';
import { isWholeOrgHrAdmin } from '../auth/roles.js';
import { asSsoStrength, epochSeconds, issueRefreshToken, liveSession, lockSessions, signAccessToken } from '../auth/tokens.js';
import { audit, type Tx, withTenant } from '../lib/db.js';
import { HttpError } from '../lib/errors.js';
import { checkIssuerHost, checkIssuerUrl, connectionFor, finishSso, type Linking, samlMetadata, sealClientSecret, spUrls, SsoError, startSso, STATE_COOKIE, stateCookieOpts } from '../services/auth/sso.js';
import { clearPreRuleSsoLinks, preRuleLinksCleared } from '../services/auth/ssoLinks.js';
import { lockResets } from '../services/auth/ssoLinkPasskeys.js';
import { COOKIE, cookieOpts } from './auth.js';
import { h, subdomainOf } from './context.js';
import { formBody } from '../lib/bodyParsers.js';

export const ssoAuthRouter = Router();

/**
 * The account signed in in this browser, if it proved its passkey within the last few minutes (an
 * emailed or texted code is never the factor, D-38): only that account can be linked to a directory account by a sign-in started here.
 */
async function linkingUser(req: express.Request): Promise<Linking | undefined> {
  const raw = req.cookies?.[COOKIE] as string | undefined;
  if (!raw) return undefined;
  const s = await withTenant(req.tenantId!, async (tx) => {
    const seen = await liveSession(tx, raw);
    if (!seen) return null;
    // Sessions being ended right now end first: the session and the version below then belong together.
    await lockSessions(tx, seen.userId, 'rotate');
    const live = await liveSession(tx, raw);
    return live && { ...live, ...(await tx.user.findUniqueOrThrow({ where: { id: live.userId }, select: { sessionsVersion: true } })) };
  });
  if (!s || s.tenantId !== req.tenantId) return undefined;
  return (await factorProvenRecently(s.tenantId, s)) ? { userId: s.userId, sessionsVersion: s.sessionsVersion, familyId: s.familyId } : undefined;
}

ssoAuthRouter.get(
  '/auth/sso/start',
  h(async (req, res) => {
    const sub = subdomainOf(req)!;
    if (!(await allow(`sso:${addressKey(req.ip)}:${req.tenantId}`, 30, 10 * 60_000))) throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'Too many sign-in attempts. Wait a few minutes and try again.');
    const hint = typeof req.query.hint === 'string' && req.query.hint.length < 200 ? req.query.hint : undefined;
    try {
      const s = await startSso(req.tenantId!, sub, hint, typeof req.query.next === 'string' ? req.query.next : undefined, await linkingUser(req));
      res.cookie(STATE_COOKIE, s.cookie, stateCookieOpts(s.protocol));
      res.redirect(302, s.url);
    } catch (e) {
      if (!(e instanceof SsoError)) throw e;
      res.redirect(302, appUrl(sub, `/login?sso=${e.code}`));
    }
  }),
);

/** Where the provider sends people back. Errors go to the sign-in page, never a JSON page. */
async function finish(req: express.Request, res: express.Response, p: 'OIDC' | 'SAML', input: Record<string, unknown>) {
  const sub = subdomainOf(req)!;
  res.clearCookie(STATE_COOKIE, { path: '/api/auth/sso' });
  try {
    const { code, next } = await finishSso(req.tenantId!, sub, p, req.cookies?.[STATE_COOKIE] as string | undefined, input);
    res.redirect(303, appUrl(sub, `/sso?code=${code}${next ? `&next=${encodeURIComponent(next)}` : ''}`));
  } catch (e) {
    if (!(e instanceof SsoError)) throw e;
    res.redirect(303, appUrl(sub, `/login?sso=${e.code}`));
  }
}

ssoAuthRouter.get('/auth/sso/oidc/callback', h((req, res) => finish(req, res, 'OIDC', req.query as Record<string, unknown>)));
ssoAuthRouter.post('/auth/sso/saml/acs', formBody({ extended: false, limit: '512kb' }), h((req, res) => finish(req, res, 'SAML', { SAMLResponse: String(req.body?.SAMLResponse ?? ''), RelayState: String(req.body?.RelayState ?? '') })));

ssoAuthRouter.get(
  '/auth/sso/saml/metadata',
  h(async (req, res) => {
    res.type('application/samlmetadata+xml').send(samlMetadata(subdomainOf(req)!));
  }),
);

/** The one-time code from the callback, traded for a session on the organization's own site. */
ssoAuthRouter.post(
  '/auth/sso/exchange',
  h(async (req, res) => {
    const tenantId = req.tenantId!;
    const { code } = z.object({ code: z.string().min(20).max(100) }).parse(req.body);
    if (!(await allow(`sso-x:${addressKey(req.ip)}:${tenantId}`, 30, 10 * 60_000))) throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'Too many attempts. Wait a few minutes.');
    const out = await withTenant(tenantId, async (tx) => {
      const t = await consumeAuthToken(tx, code, ['SSO', 'SSO_MFA'], 'rotate');
      if (!t) return null;
      const user = await tx.user.findUniqueOrThrow({ where: { id: t.userId } });
      if (user.status !== 'ACTIVE' || user.processingRestrictedAt) return null;
      const mfa = t.purpose === 'SSO_MFA';
      // An older code without a recorded strength (issued before this change) counts as weak.
      const sso = asSsoStrength(t.ssoStrength) ?? 'weak';
      const now = new Date();
      const sid = randomUUID();
      const refresh = await issueRefreshToken(tx, tenantId, user.id, sid, now, mfa ? now : null, sso);
      return { user, refresh, mfa, sso, sid };
    });
    if (!out) throw new HttpError(400, 'LINK_EXPIRED', 'This sign-in has expired. Try again.');
    const accessToken = await signAccessToken({ sub: out.user.id, tid: tenantId, roles: out.user.roles, aat: epochSeconds(), mfa: out.mfa, sso: out.sso, sid: out.sid, sv: out.user.sessionsVersion });
    res.cookie(COOKIE, out.refresh, cookieOpts());
    res.json({ accessToken, user: { id: out.user.id, firstName: out.user.firstName, lastName: out.user.lastName, roles: out.user.roles, locale: out.user.locale } });
  }),
);

/* ---------------- Settings ---------------- */

export const ssoRouter = Router();

const domain = z.string().trim().toLowerCase().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/, 'Enter a domain like kelowna.ca');
const body = z.object({
  protocol: z.enum(['OIDC', 'SAML']),
  enabled: z.boolean(),
  enforced: z.boolean(),
  idpMfa: z.boolean(),
  label: z.string().trim().max(40).nullable().optional(),
  domains: z.array(domain).max(10).default([]),
  oidcIssuer: z.string().trim().max(300).nullable().optional(),
  oidcClientId: z.string().trim().max(200).nullable().optional(),
  /** Only when changing it; left out keeps the stored one. */
  oidcSecret: z.string().max(500).optional(),
  samlEntryPoint: z.string().trim().url().max(500).nullable().optional(),
  samlIdpIssuer: z.string().trim().max(300).nullable().optional(),
  samlCert: z.string().trim().max(10_000).nullable().optional(),
});

function view(c: Awaited<ReturnType<typeof connectionFor>>, sub: string) {
  return {
    sp: spUrls(sub),
    connection: c
      ? { protocol: c.protocol, enabled: c.enabled, enforced: c.enforced, idpMfa: c.idpMfa, label: c.label, domains: c.domains, oidcIssuer: c.oidcIssuer, oidcClientId: c.oidcClientId, hasSecret: !!c.oidcSecret, samlEntryPoint: c.samlEntryPoint, samlIdpIssuer: c.samlIdpIssuer, samlCert: c.samlCert, lastUsedAt: c.lastUsedAt, updatedAt: c.updatedAt }
      : null,
  };
}

ssoRouter.get(
  '/sso',
  requirePermission('tenant.configure'),
  requireWholeOrganization('tenant.configure'),
  h(async (req, res) => {
    const a = authOf(req);
    res.json(view(await withTenant(a.tenantId, connectionFor), subdomainOf(req)!));
  }),
);

const PEM = /^(-----BEGIN CERTIFICATE-----)?[\sA-Za-z0-9+/=]+(-----END CERTIFICATE-----)?$/;

function assertHrAdmin(a: Parameters<typeof isWholeOrgHrAdmin>[0]) {
  if (!isWholeOrgHrAdmin(a)) throw new HttpError(403, 'SSO_HR_ONLY', 'Only an HR administrator for the whole organization can change single sign-on.');
}

/**
 * Who signs everyone in is the most sensitive setting there is: whoever controls the provider can sign
 * in as anyone it names (SEC-06). Only an HR administrator for the whole organization, with a passkey
 * (or single sign-on that proved its equivalent; a code never counts, D-38) and a recent sign-in, and
 * never a support visit.
 */
function assertStrongAdmin(a: ReturnType<typeof authOf>) {
  if (a.support) throw new HttpError(403, 'SUPPORT_READ_ONLY', 'FH support can look, not change anything.');
  assertHrAdmin(a);
  if (!a.mfa) throw new HttpError(403, 'PASSKEY_REQUIRED', 'Sign in with your passkey to change single sign-on.');
}

/** Thrown by unlinkEveryone to undo the change: saveProvider then clears the old links and saves it again. */
class OldLinksLeft extends Error {}

/**
 * No account stays bound to the old provider; under lockResets (saveProvider). Links from before the linking rule go through their own
 * clearing first, with their holders' passkeys and sessions: emptied here, nothing would show them.
 */
async function unlinkEveryone(tx: Tx, tenantId: string) {
  if (!(await preRuleLinksCleared(tx, tenantId))) throw new OldLinksLeft('Single sign-on links from before the linking rule are left');
  await tx.user.updateMany({ where: { ssoSubject: { not: null } }, data: { ssoSubject: null } });
}

/**
 * The change may be saved long after the request was checked: old links are cleared in between, or
 * another change is waited for. So who asks is read again, and held until it is saved. Not their
 * sessions version: the clearing may have reset this very person.
 */
async function assertStillAdmin(tx: Tx, userId: string) {
  await lockSessions(tx, userId, 'end');
  const u = await tx.user.findUnique({ where: { id: userId }, select: { roles: true, status: true, processingRestrictedAt: true, anonymizedAt: true } });
  if (!u || u.status !== 'ACTIVE' || u.processingRestrictedAt || u.anonymizedAt) throw new HttpError(401, 'ACCOUNT_INACTIVE', 'This account is no longer active.');
  assertHrAdmin(u); // an HR administrator's reach is always the whole organization (scopeOf)
}

/**
 * Saves a change to the provider in one transaction. When it empties the links while some are left from
 * before the rule, those are cleared first, in as many transactions as that takes (ssoLinks.ts). If that
 * fails, so does the request, with the provider as it was; trying again goes on from there.
 * Changes take turns, before `save` reads the connection: the same one sent twice finds itself done.
 */
async function saveProvider<T>({ tenantId, userId }: { tenantId: string; userId: string }, save: (tx: Tx) => Promise<T>): Promise<T> {
  const inTurn = async (tx: Tx) => {
    await lockResets(tx, tenantId); // the hourly run changes several accounts at once too
    await assertStillAdmin(tx, userId);
    return save(tx);
  };
  try {
    return await withTenant(tenantId, inTurn);
  } catch (e) {
    if (!(e instanceof OldLinksLeft)) throw e;
    await clearPreRuleSsoLinks(tenantId, new Date(), { unlinking: true });
    return withTenant(tenantId, inTurn);
  }
}

ssoRouter.put(
  '/sso',
  requirePermission('tenant.configure'),
  requireWholeOrganization('tenant.configure'),
  requireModule('sso'),
  requireRecentAuth,
  h(async (req, res) => {
    const a = authOf(req);
    assertStrongAdmin(a);
    const b = body.parse(req.body);
    if (b.protocol === 'OIDC') {
      if (b.oidcIssuer) {
        checkIssuerUrl(b.oidcIssuer);
        await checkIssuerHost(b.oidcIssuer);
      }
      if (b.enabled && !(b.oidcIssuer && b.oidcClientId)) throw new HttpError(400, 'SSO_INCOMPLETE', 'Enter the issuer and application (client) ID before turning single sign-on on.');
    } else {
      if (b.samlCert && !PEM.test(b.samlCert)) throw new HttpError(400, 'BAD_CERT', 'Paste the signing certificate (Base64), including the BEGIN and END lines.');
      if (b.enabled && !(b.samlEntryPoint && b.samlCert)) throw new HttpError(400, 'SSO_INCOMPLETE', 'Enter the sign-in URL and signing certificate before turning single sign-on on.');
    }
    if (b.enforced && !b.enabled) throw new HttpError(400, 'SSO_INCOMPLETE', 'Turn single sign-on on before making it the only way to sign in.');
    const secret = b.oidcSecret ? await sealClientSecret(a.tenantId, b.oidcSecret) : undefined;
    const c = await saveProvider(a, async (tx) => {
      const before = await connectionFor(tx);
      const data = {
        protocol: b.protocol,
        enabled: b.enabled,
        enforced: b.enforced,
        idpMfa: b.idpMfa,
        label: b.label ?? null,
        domains: b.domains,
        oidcIssuer: b.oidcIssuer ?? null,
        oidcClientId: b.oidcClientId ?? null,
        ...(secret ? { oidcSecret: secret } : {}),
        samlEntryPoint: b.samlEntryPoint ?? null,
        samlIdpIssuer: b.samlIdpIssuer ?? null,
        samlCert: b.samlCert ?? null,
      };
      // A different identity provider: no account stays bound to the old one, and every HR administrator is told.
      const providerChanged = !before || before.protocol !== data.protocol || before.oidcIssuer !== data.oidcIssuer || before.oidcClientId !== data.oidcClientId || before.samlEntryPoint !== data.samlEntryPoint || before.samlCert !== data.samlCert || before.samlIdpIssuer !== data.samlIdpIssuer;
      if (providerChanged) await unlinkEveryone(tx, a.tenantId);
      const c = before ? await tx.ssoConnection.update({ where: { id: before.id }, data }) : await tx.ssoConnection.create({ data: { tenantId: a.tenantId, ...data } });
      if (providerChanged || (data.enabled && !before?.enabled)) {
        const admins = await tx.user.findMany({ where: { status: 'ACTIVE', roles: { has: 'HR_ADMIN' } }, select: { email: true, locale: true } });
        for (const ad of admins) await tx.emailOutbox.create({ data: { tenantId: a.tenantId, toEmail: ad.email, template: 'sso_changed', locale: ad.locale, params: { protocol: data.protocol, enabled: String(data.enabled) } } });
      }
      const { oidcSecret: _s, ...after } = data as typeof data & { oidcSecret?: unknown };
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'sso.configure', entity: 'SsoConnection', entityId: c.id, after: { ...after, secretChanged: !!secret } });
      return c;
    });
    res.json(view(c, subdomainOf(req)!));
  }),
);

ssoRouter.delete(
  '/sso',
  requirePermission('tenant.configure'),
  requireWholeOrganization('tenant.configure'),
  requireRecentAuth,
  h(async (req, res) => {
    const a = authOf(req);
    assertStrongAdmin(a);
    await saveProvider(a, async (tx) => {
      const c = await connectionFor(tx);
      if (!c) return;
      // Accounts can be bound to a new provider afterwards.
      await unlinkEveryone(tx, a.tenantId);
      await tx.ssoConnection.delete({ where: { id: c.id } });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'sso.remove', entity: 'SsoConnection', entityId: c.id });
    });
    res.status(204).end();
  }),
);
