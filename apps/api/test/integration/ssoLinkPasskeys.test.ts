/**
 * A single sign-on link from before the linking rule goes together with the passkeys set up through
 * it (review of #172): whoever held the link could have added them, and a passkey is what makes a new
 * link. Also: nobody is locked out by that, and what the audit log says about sign-ins and first
 * passkeys where every staff role needs a passkey (D-38). The WebAuthn checks are stubbed here.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/services/auth/passkeys.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/services/auth/passkeys.js')>();
  return {
    ...real,
    verifyRegistration: async (_rp: unknown, _id: string, _purpose: string, response: { id: string; who: string }) => ({ challenge: { userId: response.who }, credentialId: response.id, publicKey: Buffer.from('test-key'), counter: 0, transports: [] }),
    verifyAuthentication: async (_rp: unknown, _id: string, _purpose: string, _response: unknown, passkey: unknown) => {
      if (!passkey) throw new Error('unknown passkey');
      return { challenge: {}, newCounter: 1 };
    },
  };
});

const { createApp } = await import('../../src/app.js');
const { resetLimits } = await import('../../src/auth/rateLimit.js');
const { hashPassword, issueRefreshToken, lockSessions, signAccessToken } = await import('../../src/auth/tokens.js');
const { withTenant } = await import('../../src/lib/db.js');
const { applyRetention } = await import('../../src/services/privacy/retention.js');
const { forgetFeatures } = await import('../../src/services/platform/features.js');
const { app: appDb, owner, seedTenant } = await import('./fixtures.js');

process.env.LOCAL_KEK_BASE64 ||= randomBytes(32).toString('base64');

const server = createApp();
const SUB = 'ssolinkkeys';
const CLIENT = 'fh-linkkeys-client';
const PASSWORD = 'a long password 12';
let t: Awaited<ReturnType<typeof seedTenant>>;
let idp: Server;
let issuer = '';
let nextClaims: Record<string, unknown> = {};
let pw = '';
const email = (name: string) => `${name}@${SUB}.test`;

beforeAll(async () => {
  const kp = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(kp.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  idp = createServer(async (req, res) => {
    const url = new URL(req.url!, issuer);
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/.well-known/openid-configuration') return res.end(JSON.stringify({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks` }));
    if (url.pathname === '/jwks') return res.end(JSON.stringify({ keys: [jwk] }));
    for await (const _ of req) void _;
    const id_token = await new SignJWT({ ...nextClaims }).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(issuer).setAudience(CLIENT).setSubject(String(nextClaims.sub)).setIssuedAt().setExpirationTime('5m').sign(kp.privateKey);
    res.end(JSON.stringify({ id_token, access_token: 'x', token_type: 'Bearer' }));
  });
  await new Promise<void>((r) => idp.listen(0, '127.0.0.1', r));
  issuer = `http://127.0.0.1:${(idp.address() as { port: number }).port}`;

  t = await seedTenant(SUB, 0);
  pw = await hashPassword(PASSWORD);
  const { id: boss } = await person('boss', ['HR_ADMIN'], { linked: false });
  const token = await signAccessToken({ sub: boss, tid: t.tenant.id, roles: ['HR_ADMIN'], aat: Math.floor(Date.now() / 1000), mfa: true, pk: true });
  // Enforced: passwords and passkeys sign in only the people who can turn it off.
  const r = await request(server).put('/api/sso').set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }).send({ protocol: 'OIDC', enabled: true, enforced: true, idpMfa: true, label: 'Entra', domains: [`${SUB}.test`], oidcIssuer: issuer, oidcClientId: CLIENT, oidcSecret: 'secret' });
  expect(r.status).toBe(200);
  await owner.tenant.update({ where: { id: t.tenant.id }, data: { passkeysRequired: true } });
  forgetFeatures(t.tenant.id);
});
beforeEach(() => resetLimits());
afterAll(async () => {
  idp?.close();
  await appDb.$disconnect();
  await owner.$disconnect();
});

/** Someone whose link, if any, was made before the rule: not checked, and no single sign-on on record. */
async function person(name: string, roles: string[], o: { linked?: boolean } = {}) {
  const u = await owner.user.create({ data: { tenantId: t.tenant.id, roles: roles as never, employmentStatus: 'FULL_TIME', firstName: name, lastName: 'Link', email: email(name), passwordHash: pw, ssoSubject: o.linked === false ? null : `${issuer}|${name}` } });
  return { id: u.id, name };
}
type Person = Awaited<ReturnType<typeof person>>;

const post = (p: string, body: object, s: { cookie?: string; token?: string } = {}) => {
  const r = request(server).post(p).set('x-tenant-subdomain', SUB).set('Cookie', s.cookie ?? '');
  return (s.token ? r.auth(s.token, { type: 'bearer' }) : r).send(body);
};
const cookieOf = (r: request.Response, name: string) => String(([] as string[]).concat(r.headers['set-cookie'] ?? []).find((c) => c.startsWith(`${name}=`)) ?? '').split(';')[0]!;
interface Session { cookie: string; token: string }
const sessionOf = (r: request.Response): Session => ({ cookie: cookieOf(r, 'fc_refresh'), token: r.body.accessToken as string });

/** The session the old link opened: single sign-on that proved no phishing-resistant method. */
async function linkSession(u: Person): Promise<Session> {
  const raw = await issueRefreshToken(owner as never, t.tenant.id, u.id, undefined, new Date(), null, 'weak');
  const r = await post('/api/auth/refresh', {}, { cookie: `fc_refresh=${raw}` });
  expect(r.status).toBe(200);
  return sessionOf(r);
}
const credential = () => `cred-${randomBytes(6).toString('hex')}`;
const addPasskey = (u: Person, s: Session, id = credential()) => post('/api/auth/passkeys', { challengeId: randomUUID(), response: { id, who: u.id }, name: 'Key' }, s);
const passkeySignIn = (id: string) => post('/api/auth/passkey', { challengeId: randomUUID(), response: { id } });
const passkeys = (u: Person) => owner.passkey.count({ where: { userId: u.id } });
const account = (u: Person) => owner.user.findUniqueOrThrow({ where: { id: u.id }, select: { ssoSubject: true, ssoLinkCheckedAt: true, sessionsVersion: true } });
const lastAudit = async (u: Person, action: string) => (await owner.auditLog.findFirstOrThrow({ where: { tenantId: t.tenant.id, action, OR: [{ entityId: u.id }, { actorId: u.id }] }, orderBy: { at: 'desc' } })).after as Record<string, unknown>;

/** Leaves for the provider from this browser; `back` returns with the provider's answer. */
async function startSso(u: Person, s?: Session, claims: Record<string, unknown> = {}) {
  const start = await request(server).get('/api/auth/sso/start').set('x-tenant-subdomain', SUB).set('Cookie', s?.cookie ?? '');
  expect(start.status).toBe(302);
  const to = new URL(start.headers.location!);
  return async () => {
    nextClaims = { nonce: to.searchParams.get('nonce'), email: email(u.name), sub: u.name, ...claims };
    const r = await request(server).get(`/api/auth/sso/oidc/callback?code=c&state=${to.searchParams.get('state')}`).set('x-tenant-subdomain', SUB).set('Cookie', cookieOf(start, 'fc_sso'));
    const l = new URL(r.headers.location!);
    return l.pathname === '/login' ? l.searchParams.get('sso') : 'signed-in';
  };
}
const daily = () => withTenant(t.tenant.id, (tx) => applyRetention(tx), { prisma: appDb });

/** Back in from nothing but the password: a code (where the city uses them), a new first passkey, then the link. */
async function getsBackIn(u: Person, codes: boolean) {
  const login = await post('/api/auth/login', { email: email(u.name), password: PASSWORD });
  expect(login.status).toBe(200);
  let s = sessionOf(login);
  // The password alone, or with a code, still doesn't link.
  expect(await (await startSso(u, s))()).toBe('SSO_LINK_FIRST');
  if (codes) {
    expect((await addPasskey(u, s)).body.code).toBe('MFA_CODE_FIRST');
    expect((await post('/api/auth/mfa/code', { channel: 'email' }, s)).status).toBe(202);
    const sent = await owner.emailOutbox.findFirstOrThrow({ where: { tenantId: t.tenant.id, template: 'mfa_code', toEmail: email(u.name) }, orderBy: { createdAt: 'desc' } });
    const v = await post('/api/auth/mfa/code/verify', { code: (sent.params as { code: string }).code }, s);
    expect(v.status).toBe(200);
    s = { ...s, token: v.body.accessToken };
    expect(await (await startSso(u, s))()).toBe('SSO_LINK_FIRST');
  }
  const added = await addPasskey(u, s);
  expect(added.status).toBe(201);
  expect(await lastAudit(u, 'passkey.add')).not.toHaveProperty('afterUnprovenSso');
  expect(await (await startSso(u, s))()).toBe('signed-in');
  expect(await account(u)).toMatchObject({ ssoSubject: `${issuer}|${u.name}`, ssoLinkCheckedAt: expect.any(Date) });
  // It stays: neither the daily run nor the next single sign-on takes the new passkey or link.
  await daily();
  expect(await (await startSso(u))()).toBe('signed-in');
  expect(await passkeys(u)).toBe(1);
}

describe('clearing a link from before the rule in the daily run', () => {
  it('removes the passkeys set up through it and any added since, tells everyone, and the person gets back in', async () => {
    const u = await person('daily', ['HR_ADMIN']);
    const s = await linkSession(u);
    const evil = credential();
    const first = await addPasskey(u, s, evil);
    expect(first.status).toBe(201);
    expect(await lastAudit(u, 'passkey.add')).toMatchObject({ afterUnprovenSso: true });
    // With that one, a second, on record as an ordinary passkey.
    const second = await addPasskey(u, { ...s, token: first.body.accessToken });
    expect(second.status).toBe(201);
    expect(await lastAudit(u, 'passkey.add')).not.toHaveProperty('afterUnprovenSso');

    await daily();
    expect(await passkeys(u)).toBe(0);
    expect((await account(u)).ssoSubject).toBeNull();
    expect(await lastAudit(u, 'auth.sso.link_cleared')).toEqual({ reason: 'keeps_password', passkeysRemoved: 2 });
    expect((await passkeySignIn(evil)).status).not.toBe(200);
    expect((await post('/api/auth/refresh', {}, s)).status).toBe(401);
    // In the app for the person and the other HR administrators, and by email for the person, who is signed out.
    const boss = await owner.user.findFirstOrThrow({ where: { email: email('boss') } });
    expect(await owner.notification.count({ where: { userId: u.id, type: 'sso_link_cleared_passkeys' } })).toBe(1);
    expect(await owner.notification.count({ where: { userId: boss.id, type: 'staff_sso_link_cleared_passkeys', params: { path: ['name'], equals: 'daily Link' } } })).toBe(1);
    expect(await owner.emailOutbox.count({ where: { toEmail: email('daily'), template: 'sso_passkeys_removed' } })).toBe(1);

    await getsBackIn(u, true);
  });

  it('keeps passkeys that didn’t come through it', async () => {
    // Set up under their own sign-in: no such enrolment on record.
    const own = await person('own', ['HR_ADMIN']);
    await owner.passkey.create({ data: { tenantId: t.tenant.id, userId: own.id, credentialId: credential(), publicKey: Buffer.from('k'), counter: 0, transports: [], name: 'Mine' } });
    // The older of two, from before the enrolment through the link.
    const both = await person('both', ['HR_ADMIN']);
    expect((await addPasskey(both, await linkSession(both))).status).toBe(201);
    await owner.passkey.create({ data: { tenantId: t.tenant.id, userId: both.id, credentialId: credential(), publicKey: Buffer.from('k'), counter: 0, transports: [], name: 'Older', createdAt: new Date(Date.now() - 86_400_000) } });
    await daily();
    expect((await account(own)).ssoSubject).toBeNull();
    expect(await passkeys(own)).toBe(1);
    expect(await lastAudit(own, 'auth.sso.link_cleared')).toEqual({ reason: 'keeps_password', passkeysRemoved: 0 });
    expect(await owner.notification.count({ where: { userId: own.id, type: 'sso_link_cleared' } })).toBe(1);
    expect(await owner.emailOutbox.count({ where: { toEmail: email('own') } })).toBe(0);
    expect((await owner.passkey.findMany({ where: { userId: both.id }, select: { name: true } })).map((p) => p.name)).toEqual(['Older']);
    // A link that isn't cleared takes nothing with it: ordinary staff keep both.
    const staff = await person('plain', ['STAFF']);
    expect((await addPasskey(staff, await linkSession(staff))).status).toBe(201);
    await daily();
    expect((await account(staff)).ssoSubject).not.toBeNull();
    expect(await passkeys(staff)).toBe(1);
  });

  it('a custom-role administrator gets back in through their next single sign-on', async () => {
    const u = await person('custom', ['STAFF']);
    const role = await owner.customRole.create({ data: { tenantId: t.tenant.id, name: 'City admin', permissions: ['users.read', 'users.write'] } });
    await owner.userCustomRole.create({ data: { tenantId: t.tenant.id, userId: u.id, customRoleId: role.id } });
    expect((await addPasskey(u, await linkSession(u))).status).toBe(201);
    await daily();
    expect(await passkeys(u)).toBe(0);
    expect(await lastAudit(u, 'auth.sso.link_cleared')).toEqual({ reason: 'custom_admin', passkeysRemoved: 1 });
    expect(await owner.notification.count({ where: { userId: u.id, type: 'sso_link_cleared_relink_passkeys' } })).toBe(1);
    expect(await owner.emailOutbox.count({ where: { toEmail: email('custom'), template: 'sso_passkeys_removed_relink' } })).toBe(1);
    expect(await (await startSso(u))()).toBe('signed-in');
    expect((await addPasskey(u, await linkSession(u))).status).toBe(201);
    await daily();
    expect(await passkeys(u)).toBe(1);
  });
});

describe('replacing such a link at sign-in', () => {
  it('a passkey set up through it doesn’t authorize the new link: everything goes, and the clearing is kept', async () => {
    const u = await person('signin', ['HR_ADMIN']);
    const evil = credential();
    const s = await linkSession(u);
    expect((await addPasskey(u, s, evil)).status).toBe(201);
    const withPasskey = await passkeySignIn(evil);
    expect(withPasskey.status).toBe(200);
    // Two sign-ins started from that session: neither links, the second not even once the link is gone.
    const [one, two] = [await startSso(u, sessionOf(withPasskey), { sub: 'someone-else' }), await startSso(u, sessionOf(withPasskey), { sub: 'someone-else' })];
    const before = await account(u);
    expect(await one()).toBe('SSO_LINK_FIRST');
    expect(await account(u)).toMatchObject({ ssoSubject: null, ssoLinkCheckedAt: null, sessionsVersion: before.sessionsVersion + 1 });
    expect(await passkeys(u)).toBe(0);
    expect(await lastAudit(u, 'auth.sso.link_cleared')).toEqual({ reason: 'linked_again', passkeysRemoved: 1 });
    expect(await lastAudit(u, 'auth.sso.refused')).toMatchObject({ code: 'SSO_LINK_FIRST' });
    expect((await post('/api/auth/refresh', {}, sessionOf(withPasskey))).status).toBe(401);
    expect(await owner.notification.count({ where: { userId: u.id, type: 'sso_link_cleared_passkeys' } })).toBe(1);
    expect(await two()).toBe('SSO_LINK_FIRST');
    expect((await account(u)).ssoSubject).toBeNull();

    // Where the city turned codes off, the password opens the first passkey directly.
    await owner.tenant.update({ where: { id: t.tenant.id }, data: { mfaCodes: false } });
    try {
      await getsBackIn(u, false);
    } finally {
      await owner.tenant.update({ where: { id: t.tenant.id }, data: { mfaCodes: true } });
    }
  });

  it('nor does removing that passkey between leaving for the provider and coming back', async () => {
    const u = await person('removed', ['HR_ADMIN']);
    const evil = credential();
    expect((await addPasskey(u, await linkSession(u), evil)).status).toBe(201);
    const s = sessionOf(await passkeySignIn(evil));
    const back = await startSso(u, s, { sub: 'someone-else' });
    const { id } = await owner.passkey.findFirstOrThrow({ where: { userId: u.id } });
    expect((await request(server).delete(`/api/me/passkeys/${id}`).set('x-tenant-subdomain', SUB).auth(s.token, { type: 'bearer' })).status).toBe(204);
    expect(await back()).toBe('SSO_LINK_FIRST');
    // Started again from the session the removal kept: still refused, by the enrolment on record.
    expect(await (await startSso(u, s, { sub: 'someone-else' }))()).toBe('SSO_LINK_FIRST');
    expect(await account(u)).toMatchObject({ ssoSubject: null });
  });

  it('a passkey of their own links as before, and stays', async () => {
    const u = await person('mine', ['HR_ADMIN']);
    const id = credential();
    await owner.passkey.create({ data: { tenantId: t.tenant.id, userId: u.id, credentialId: id, publicKey: Buffer.from('k'), counter: 0, transports: [], name: 'Mine' } });
    expect(await (await startSso(u, sessionOf(await passkeySignIn(id))))()).toBe('signed-in');
    expect(await passkeys(u)).toBe(1);
    expect(await lastAudit(u, 'auth.sso.link_cleared')).toEqual({ reason: 'linked_again', passkeysRemoved: 0 });
  });

  it('a link made under the rule and not stamped yet keeps its passkeys', async () => {
    const u = await person('under', ['HR_ADMIN']);
    // Their first single sign-on came after the rule took effect here.
    await owner.auditLog.create({ data: { tenantId: t.tenant.id, actorId: u.id, action: 'auth.sso', entity: 'SsoConnection', entityId: t.tenant.id } });
    const id = credential();
    expect((await addPasskey(u, await linkSession(u), id)).status).toBe(201);
    expect(await (await startSso(u, sessionOf(await passkeySignIn(id))))()).toBe('signed-in');
    expect(await passkeys(u)).toBe(1);
  });
});

it('a passkey can’t be added alongside the clearing: it waits, then finds its session ended', async () => {
  const u = await person('race', ['HR_ADMIN'], { linked: false });
  const s = await linkSession(u);
  let adding: Promise<request.Response> | undefined;
  await owner.$transaction(async (tx) => {
    await lockSessions(tx as never, u.id, 'end');
    adding = addPasskey(u, s).then((r) => r);
    // The request is past its own session check and waiting for this transaction.
    await vi.waitFor(async () => {
      const [w] = await owner.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      expect(Number(w!.n)).toBeGreaterThan(0);
    }, { timeout: 5000, interval: 50 });
    await tx.user.update({ where: { id: u.id }, data: { sessionsVersion: { increment: 1 } } });
  }, { timeout: 15_000 });
  const r = await adding!;
  expect([r.status, r.body.code]).toEqual([401, 'SESSION_ENDED']);
  expect(await passkeys(u)).toBe(0);
});

describe('the audit log where every staff role needs a passkey (D-38)', () => {
  it('a plain mfa claim, or the city’s switch, isn’t recorded as an accepted second factor for ordinary staff', async () => {
    const u = await person('guard', ['STAFF']);
    // The city's "our provider always requires MFA" switch is on here.
    expect(await (await startSso(u, undefined, { amr: ['pwd', 'mfa'] }))()).toBe('signed-in');
    expect(await lastAudit(u, 'auth.sso')).toMatchObject({ mfa: false, passkeyRequired: true, strength: 'weak' });
    // Phishing-resistant proof is.
    expect(await (await startSso(u, undefined, { amr: ['fido'] }))()).toBe('signed-in');
    expect(await lastAudit(u, 'auth.sso')).toMatchObject({ mfa: true, passkeyRequired: false, strength: 'phr' });
  });

  it('a first passkey is marked as after an unproven single sign-on only when the session came from one', async () => {
    await owner.tenant.update({ where: { id: t.tenant.id }, data: { mfaCodes: false } });
    try {
      // Open at the release, marked 'legacy': it may have been a password sign-in.
      const u = await person('legacy', ['HR_ADMIN'], { linked: false });
      const raw = await issueRefreshToken(owner as never, t.tenant.id, u.id, undefined, new Date(), null, 'legacy');
      expect((await addPasskey(u, sessionOf(await post('/api/auth/refresh', {}, { cookie: `fc_refresh=${raw}` })))).status).toBe(201);
      expect(await lastAudit(u, 'passkey.add')).toEqual({ name: 'Key' });
    } finally {
      await owner.tenant.update({ where: { id: t.tenant.id }, data: { mfaCodes: true } });
    }
  });
});
