/**
 * The passkey reset at release (the owner's decision, 2026-12-22): administrators who have, or had, a
 * single sign-on link from before the linking rule lose every passkey, once, and set up a new one.
 * Whoever held the link could have added a passkey, and a passkey is what makes a new link. Also: nobody
 * is locked out by that, and what the audit log says about sign-ins and first passkeys where every staff
 * role needs a passkey (D-38). The WebAuthn checks are stubbed here.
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
const { issueAuthToken } = await import('../../src/auth/authTokens.js');
const { hashPassword, issueRefreshToken, lockSessions, signAccessToken } = await import('../../src/auth/tokens.js');
const { db, withTenant } = await import('../../src/lib/db.js');
const { errorsTotal } = await import('../../src/lib/metrics.js');
const { lockResets } = await import('../../src/services/auth/ssoLinkPasskeys.js');
const { applyRetention } = await import('../../src/services/privacy/retention.js');
const { clearPreRuleSsoLinks } = await import('../../src/services/auth/ssoLinks.js');
const { forgetActive, forgetCustomPermissions } = await import('../../src/services/people/customRoles.js');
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
const run = async (o: { pageSize?: number } = {}) => {
  await clearPreRuleSsoLinks(t.tenant.id, new Date(), o);
  // The run is another process in production; what it read here before it committed isn't kept.
  forgetActive();
};

/** A passkey with nothing on record about how it came. Returns its credential id. */
async function storePasskey(u: Person, o: { createdAt?: Date } = {}) {
  const id = credential();
  await owner.passkey.create({ data: { tenantId: t.tenant.id, userId: u.id, credentialId: id, publicKey: Buffer.from('k'), counter: 0, transports: [], name: 'Key', ...o } });
  return id;
}
/** A single sign-on on record; by default one from before the linking rule. */
const signedOnBefore = (u: Person, at = new Date('2026-11-15T12:00:00Z')) => owner.auditLog.create({ data: { tenantId: t.tenant.id, actorId: u.id, action: 'auth.sso', entity: 'SsoConnection', entityId: t.tenant.id, at } });
const RESET = 'auth.sso.passkeys_reset';
const resets = (u: Person) => owner.auditLog.count({ where: { entity: 'User', entityId: u.id, action: RESET } });
/** What the person was told about their own account: the in-app notes' types, then the emails' templates, each as they came (rows have no order of their own). */
const told = async (u: Person) => [
  ...(await owner.notification.findMany({ where: { userId: u.id, type: { not: { startsWith: 'staff_' } } }, orderBy: [{ createdAt: 'asc' }, { type: 'asc' }], select: { type: true } })).map((n) => n.type),
  ...(await owner.emailOutbox.findMany({ where: { toEmail: email(u.name) }, orderBy: [{ createdAt: 'asc' }, { template: 'asc' }], select: { template: true } })).map((e) => e.template),
];
/** The organization as it is at the release: the run hasn't been through it (setting up its provider above counted as one). */
const atRelease = () => owner.auditLog.deleteMany({ where: { tenantId: t.tenant.id, entity: 'Tenant', action: RESET } });

const releaseRuns = () => owner.auditLog.count({ where: { tenantId: t.tenant.id, entity: 'Tenant', action: RESET } });
/** HR administrators with a link from before the rule, or one that is already gone, in the order a run takes them. */
async function inIdOrder(people: Array<readonly [name: string, linked: boolean]>): Promise<Person[]> {
  const made: Person[] = [];
  for (const [name, linked] of people) {
    const u = await person(name, ['HR_ADMIN'], { linked });
    if (!linked) await signedOnBefore(u);
    made.push(u);
  }
  return made.sort((a, b) => (a.id < b.id ? -1 : 1));
}
/** While `fn` runs, these people's resets fail at their last step: the email that tells them. */
async function failingFor(people: Person | Person[], fn: () => Promise<void>) {
  const emails = [people].flat().map((u) => `'${email(u.name)}'`).join(', ');
  await owner.$executeRawUnsafe(`CREATE FUNCTION test_stop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."toEmail" IN (${emails}) THEN RAISE EXCEPTION 'stopped here'; END IF; RETURN NEW; END $$`);
  await owner.$executeRawUnsafe('CREATE TRIGGER test_stop BEFORE INSERT ON "EmailOutbox" FOR EACH ROW EXECUTE FUNCTION test_stop()');
  try {
    await fn();
  } finally {
    await owner.$executeRawUnsafe('DROP TRIGGER test_stop ON "EmailOutbox"');
    await owner.$executeRawUnsafe('DROP FUNCTION test_stop()');
  }
}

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
  // It stays: neither the hourly run nor the next single sign-on takes the new passkey or link.
  await run();
  expect(await (await startSso(u))()).toBe('signed-in');
  expect(await passkeys(u)).toBe(1);
}

describe('clearing a link from before the rule in the hourly run', () => {
  it('removes the person’s passkeys, tells everyone, and the person gets back in', async () => {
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

    await run();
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

  it('removes every passkey, however it was added, and none of anyone who isn’t affected', async () => {
    // Nothing on record about how it came: under the provider's phishing-resistant proof, before the flag, a 'legacy' session.
    const own = await person('own', ['HR_ADMIN']);
    await storePasskey(own);
    // One older than the enrolment through the link, and that one.
    const both = await person('both', ['HR_ADMIN']);
    expect((await addPasskey(both, await linkSession(both))).status).toBe(201);
    await storePasskey(both, { createdAt: new Date(Date.now() - 86_400_000) });
    // Not affected: an administrator without a link, one whose link the rule made, and ordinary staff, active or not.
    const never = await person('never', ['HR_ADMIN'], { linked: false });
    const ruled = await person('ruled', ['HR_ADMIN']);
    await signedOnBefore(ruled, new Date());
    const staff = await person('plain', ['STAFF']);
    const seasonal = await person('seasonal', ['STAFF']);
    await owner.user.update({ where: { id: seasonal.id }, data: { status: 'INACTIVE' } });
    for (const u of [never, ruled, staff, seasonal]) await storePasskey(u);
    await run();
    for (const [u, removed] of [[own, 1], [both, 2]] as const) {
      expect(await account(u)).toMatchObject({ ssoSubject: null });
      expect(await passkeys(u)).toBe(0);
      expect(await lastAudit(u, 'auth.sso.link_cleared')).toEqual({ reason: 'keeps_password', passkeysRemoved: removed });
      expect(await owner.notification.count({ where: { userId: u.id, type: 'sso_link_cleared_passkeys' } })).toBe(1);
      expect(await owner.emailOutbox.count({ where: { toEmail: email(u.name), template: 'sso_passkeys_removed' } })).toBe(1);
    }
    for (const u of [never, ruled, staff, seasonal]) expect(await passkeys(u)).toBe(1);
    for (const u of [ruled, staff, seasonal]) expect((await account(u)).ssoSubject).not.toBeNull();
    expect(await owner.emailOutbox.count({ where: { toEmail: { in: [never, ruled, staff, seasonal].map((u) => email(u.name)) } } })).toBe(0);
  });

  it('a custom-role administrator gets back in through their next single sign-on', async () => {
    const u = await person('custom', ['STAFF']);
    const role = await owner.customRole.create({ data: { tenantId: t.tenant.id, name: 'City admin', permissions: ['users.read', 'users.write'] } });
    await owner.userCustomRole.create({ data: { tenantId: t.tenant.id, userId: u.id, customRoleId: role.id } });
    expect((await addPasskey(u, await linkSession(u))).status).toBe(201);
    await run();
    expect(await passkeys(u)).toBe(0);
    expect(await lastAudit(u, 'auth.sso.link_cleared')).toEqual({ reason: 'custom_admin', passkeysRemoved: 1 });
    expect(await owner.notification.count({ where: { userId: u.id, type: 'sso_link_cleared_relink_passkeys' } })).toBe(1);
    expect(await owner.emailOutbox.count({ where: { toEmail: email('custom'), template: 'sso_passkeys_removed_relink' } })).toBe(1);
    expect(await (await startSso(u))()).toBe('signed-in');
    expect((await addPasskey(u, await linkSession(u))).status).toBe(201);
    await run();
    expect(await passkeys(u)).toBe(1);
  });
});

/** How many transactions this process opens on its own connection pool while `fn` runs (vi.spyOn can't wrap Prisma 7's $transaction). */
async function transactionsDuring(fn: () => Promise<unknown>): Promise<number> {
  const client = db();
  const original = client.$transaction.bind(client) as (...args: unknown[]) => unknown;
  let n = 0;
  const use = (value: unknown) => Object.defineProperty(client, '$transaction', { configurable: true, writable: true, value });
  use((...args: unknown[]) => (n++, original(...args)));
  try {
    await fn();
  } finally {
    use(original);
  }
  return n;
}

it('a run reads the custom roles together, however many staff are linked, and still finds the administrators among them', async () => {
  const role = await owner.customRole.create({ data: { tenantId: t.tenant.id, name: 'Records admin', permissions: ['audit.read'] } });
  const linkStaff = (prefix: string, n: number) => owner.user.createManyAndReturn({ data: Array.from({ length: n }, (_, i) => ({ tenantId: t.tenant.id, roles: ['STAFF'] as never, employmentStatus: 'FULL_TIME' as const, firstName: prefix, lastName: 'Link', email: email(`${prefix}${i}`), ssoSubject: `${issuer}|${prefix}${i}` })), select: { id: true } });
  const giveRole = (u: { id: string }) => owner.userCustomRole.create({ data: { tenantId: t.tenant.id, userId: u.id, customRoleId: role.id } });
  // From empty caches, as after a worker's start.
  const cold = async () => {
    await forgetFeatures(t.tenant.id);
    await forgetCustomPermissions(t.tenant.id);
    forgetActive();
    return transactionsDuring(() => run());
  };
  // One administrator to reset each time: only the number of linked staff differs.
  await giveRole((await linkStaff('few', 3))[1]!);
  const few = await cold();
  const many = await linkStaff('many', 80);
  const [admin, unlinked] = [many[40]!, many[41]!];
  for (const u of [admin, unlinked]) await giveRole(u);
  await owner.user.update({ where: { id: unlinked.id }, data: { ssoSubject: null } });
  expect(few).toBeGreaterThan(0);
  expect(await cold()).toBe(few);
  const cleared = await owner.auditLog.findMany({ where: { tenantId: t.tenant.id, action: 'auth.sso.link_cleared', entityId: { in: many.map((u) => u.id) } }, select: { entityId: true, after: true } });
  expect(cleared).toEqual([{ entityId: admin.id, after: { reason: 'custom_admin', passkeysRemoved: 0 } }]);
  expect(await owner.user.count({ where: { id: { in: many.map((u) => u.id) }, ssoSubject: { not: null }, ssoLinkCheckedAt: { not: null } } })).toBe(78);
});

describe('administrators whose link from before the rule is already gone', () => {
  it('are found in the audit log at the release, once, and nobody else is', async () => {
    await atRelease();
    // HR changed or removed the provider, which emptied the link; one linked again since, under the rule.
    const gone = await person('gone', ['HR_ADMIN'], { linked: false });
    const again = await person('again', ['HR_ADMIN']);
    await owner.user.update({ where: { id: again.id }, data: { ssoLinkCheckedAt: new Date() } });
    // The clean-up of old links cleared it before it took passkeys along: no count in its audit row.
    const cleaned = await person('cleaned', ['HR_ADMIN'], { linked: false });
    await owner.auditLog.create({ data: { tenantId: t.tenant.id, action: 'auth.sso.link_cleared', entity: 'User', entityId: cleaned.id, after: { reason: 'keeps_password' } } });
    // Not affected: a first single sign-on under the rule, and ordinary staff.
    const later = await person('later', ['HR_ADMIN'], { linked: false });
    const staff = await person('oldstaff', ['STAFF'], { linked: false });
    for (const u of [gone, again, staff]) await signedOnBefore(u);
    await signedOnBefore(later, new Date());
    const everyone = [gone, again, cleaned, later, staff];
    const keys = new Map<string, string>();
    for (const u of everyone) keys.set(u.name, await storePasskey(u));
    const open = sessionOf(await passkeySignIn(keys.get('cleaned')!));

    await run();
    for (const u of [gone, again, cleaned]) {
      expect([u.name, await passkeys(u), await resets(u)]).toEqual([u.name, 0, 1]);
      expect(await lastAudit(u, RESET)).toEqual({ reason: 'keeps_password', passkeysRemoved: 1 });
      // Whoever linked again under the rule keeps that link, and isn't told to link once more.
      expect(await told(u)).toEqual(u === again ? ['sso_link_kept_passkeys', 'sso_passkeys_removed_link_kept'] : ['sso_link_cleared_passkeys', 'sso_passkeys_removed']);
    }
    for (const u of [later, staff]) expect([u.name, await passkeys(u), await resets(u)]).toEqual([u.name, 1, 0]);
    // A session from before could otherwise set up the next passkey.
    expect((await post('/api/auth/refresh', {}, open)).status).toBe(401);
    // The link made under the rule stays.
    expect((await account(again)).ssoSubject).not.toBeNull();

    // Never again: not in a later run, not even one that starts over, and not at sign-in.
    await getsBackIn(cleaned, true);
    await atRelease();
    await run();
    expect(await passkeys(cleaned)).toBe(1);
    // Nor for someone made an administrator after the release.
    await owner.user.update({ where: { id: staff.id }, data: { roles: ['HR_ADMIN'] } });
    await run();
    expect(await (await startSso(staff, sessionOf(await passkeySignIn(keys.get('oldstaff')!))))()).toBe('signed-in');
    expect(await passkeys(staff)).toBe(1);
  });

  it('and who linked again under the rule aren’t told to link again, unless the provider is changing', async () => {
    const boss = await owner.user.findFirstOrThrow({ where: { email: email('boss') } });
    const linkedAgain = async (name: string, roles: string[], key: boolean) => {
      const u = await person(name, roles);
      await owner.user.update({ where: { id: u.id }, data: { ssoLinkCheckedAt: new Date() } });
      await signedOnBefore(u);
      if (key) await storePasskey(u);
      return u;
    };
    await atRelease();
    const custom = await linkedAgain('keptcustom', ['STAFF'], true);
    const role = await owner.customRole.create({ data: { tenantId: t.tenant.id, name: 'Kept admin', permissions: ['users.read', 'users.write'] } });
    await owner.userCustomRole.create({ data: { tenantId: t.tenant.id, userId: custom.id, customRoleId: role.id } });
    const noKey = await linkedAgain('keptnokey', ['HR_ADMIN'], false);
    await run();
    expect(await told(custom)).toEqual(['sso_link_kept_passkeys', 'sso_passkeys_removed_link_kept']);
    expect(await told(noKey)).toEqual(['sso_link_kept']);
    for (const [u, type] of [[custom, 'staff_sso_link_kept_passkeys'], [noKey, 'staff_sso_link_kept']] as const) {
      expect((await account(u)).ssoSubject).not.toBeNull();
      expect(await owner.notification.count({ where: { userId: boss.id, type, params: { path: ['name'], equals: `${u.name} Link` } } })).toBe(1);
    }

    // A change of provider empties every link right after: theirs doesn't stay.
    await atRelease();
    const moving = await linkedAgain('moving', ['HR_ADMIN'], true);
    const token = await signAccessToken({ sub: boss.id, tid: t.tenant.id, roles: ['HR_ADMIN'], aat: Math.floor(Date.now() / 1000), mfa: true, pk: true, sv: boss.sessionsVersion });
    const put = (oidcClientId: string) => request(server).put('/api/sso').set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }).send({ protocol: 'OIDC', enabled: true, enforced: true, idpMfa: true, label: 'Entra', domains: [`${SUB}.test`], oidcIssuer: issuer, oidcClientId, oidcSecret: 'secret' });
    try {
      expect((await put('yet-another-client')).status).toBe(200);
      expect((await account(moving)).ssoSubject).toBeNull();
      expect(await told(moving)).toEqual(['sso_link_cleared_passkeys', 'sso_passkeys_removed', 'sso_changed']); // the last: HR hears of the change
    } finally {
      // The tests after this one sign on with it, also when this one fails.
      expect((await put(CLIENT)).status).toBe(200);
    }
  });

  it('are reset when they link again before the run gets to them, and not again by it', async () => {
    await atRelease();
    const u = await person('early', ['HR_ADMIN'], { linked: false });
    await signedOnBefore(u);
    const s = sessionOf(await passkeySignIn(await storePasskey(u)));
    expect(await (await startSso(u, s, { sub: 'someone-else' }))()).toBe('SSO_LINK_FIRST');
    expect(await account(u)).toMatchObject({ ssoSubject: null });
    expect([await passkeys(u), await resets(u)]).toEqual([0, 1]);
    await getsBackIn(u, true); // runs the release's run too
    expect(await resets(u)).toBe(1);
  });

  it('two runs at once reset each person once', async () => {
    await atRelease();
    const linked = await person('twice', ['HR_ADMIN']);
    const gone = await person('twicegone', ['HR_ADMIN'], { linked: false });
    await signedOnBefore(gone);
    for (const u of [linked, gone]) await storePasskey(u);
    await Promise.all([run(), run({ pageSize: 2 }), run({ pageSize: 3 })]);
    for (const u of [linked, gone]) {
      expect([await passkeys(u), await resets(u)]).toEqual([0, 1]);
      expect(await owner.emailOutbox.count({ where: { toEmail: email(u.name) } })).toBe(1);
    }
    expect(await releaseRuns()).toBe(1);
  });

  it('a run in which one reset fails goes on with the others, leaves that person whole, and the next run finishes', async () => {
    await atRelease();
    const people = await inIdOrder([['cutone', true], ['cuttwo', false], ['cutthree', true]]);
    const [first, stuck, last] = people as [Person, Person, Person];
    for (const u of people) await storePasskey(u);
    await failingFor(stuck, async () => {
      await expect(run({ pageSize: 2 })).rejects.toThrow('stopped here');
      // Those after them don't wait (review of #193).
      for (const u of [first, last]) expect([u.name, await passkeys(u), await resets(u)]).toEqual([u.name, 0, 1]);
      // Nothing half done for the one it failed on, and the organization isn't recorded as gone through.
      expect([await passkeys(stuck), await resets(stuck), await told(stuck)]).toEqual([1, 0, []]);
      expect(await releaseRuns()).toBe(0);
      // The rest of the organization's retention doesn't wait for it.
      const old = await owner.notification.create({ data: { tenantId: t.tenant.id, userId: first.id, type: 'welcome', createdAt: new Date('2020-01-01T00:00:00Z') } });
      await withTenant(t.tenant.id, (tx) => applyRetention(tx), { prisma: appDb });
      expect(await owner.notification.count({ where: { id: old.id } })).toBe(0);
    });
    // Meanwhile the first one is back in, with a new passkey and link: the next run leaves both.
    await getsBackIn(first, true); // runs it
    for (const u of [stuck, last]) expect([u.name, await passkeys(u), await resets(u)]).toEqual([u.name, 0, 1]);
    expect(await resets(first)).toBe(1);
    expect(await resets(last)).toBe(1);
    expect(await releaseRuns()).toBe(1);
    // The organization's row counts them all, not only the last run's.
    const counted = await owner.auditLog.count({ where: { tenantId: t.tenant.id, entity: 'User', action: RESET, actorId: null } });
    expect((await owner.auditLog.findFirstOrThrow({ where: { tenantId: t.tenant.id, entity: 'Tenant', action: RESET } })).after).toEqual({ people: counted });
  });

  it('when several resets fail, each is reported', async () => {
    await atRelease();
    const people = await inIdOrder([['failone', true], ['failtwo', true], ['failthree', true]]);
    for (const u of people) await storePasskey(u);
    const reported = errorsTotal.get({ source: 'other' });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await failingFor(people, () => expect(run()).rejects.toThrow('stopped here'));
    quiet.mockRestore();
    // The first is thrown, for the caller to report.
    expect(errorsTotal.get({ source: 'other' })).toBe(reported + 2);
    await run();
    for (const u of people) expect([u.name, await resets(u)]).toEqual([u.name, 1]);
  });

  it('when the run itself stops after resets that failed, each of those is still reported', async () => {
    await atRelease();
    const people = await inIdOrder([['stopone', true], ['stoptwo', true]]);
    for (const u of people) await storePasskey(u);
    // Everyone is on the first page, which is full, so there is a next one to read; reading it fails.
    const everyone = await owner.user.count({ where: { tenantId: t.tenant.id } });
    let pages = 0;
    const o = { get pageSize() { if (++pages > 1) throw new Error('page not read'); return everyone; } };
    const reported = errorsTotal.get({ source: 'other' });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await failingFor(people, () => expect(run(o)).rejects.toThrow('page not read'));
    quiet.mockRestore();
    expect(errorsTotal.get({ source: 'other' })).toBe(reported + 2);
    expect(await releaseRuns()).toBe(0);
    await run();
    for (const u of people) expect([u.name, await resets(u)]).toEqual([u.name, 1]);
  });

  it('someone made an administrator after a run that failed loses their old link too, and is told so (review of #193)', async () => {
    await atRelease();
    const [stuck] = (await inIdOrder([['promotestuck', true]])) as [Person];
    await storePasskey(stuck);
    const staff = [];
    for (const name of ['promoteone', 'promotetwo']) staff.push(await person(name, ['STAFF']));
    const [promoted, other] = staff as [Person, Person];
    for (const u of staff) {
      await storePasskey(u);
      await signedOnBefore(u);
    }
    await failingFor(stuck, async () => {
      await expect(run({ pageSize: 2 })).rejects.toThrow('stopped here');
      await owner.user.update({ where: { id: promoted.id }, data: { roles: ['HR_ADMIN'] } });
    });
    await run({ pageSize: 2 });
    expect([(await account(promoted)).ssoSubject, await passkeys(promoted), await resets(promoted)]).toEqual([null, 0, 1]);
    expect(await told(promoted)).toEqual(['sso_link_cleared_passkeys', 'sso_passkeys_removed']);
    // Who stayed ordinary staff keeps theirs, stamped now.
    expect([await account(other), await passkeys(other)]).toEqual([expect.objectContaining({ ssoSubject: `${issuer}|${other.name}`, ssoLinkCheckedAt: expect.any(Date) }), 1]);
  });

  it('a change of provider that can’t finish the clearing first leaves the provider and the other links as they were', async () => {
    const boss = await owner.user.findFirstOrThrow({ where: { email: email('boss') } });
    const token = await signAccessToken({ sub: boss.id, tid: t.tenant.id, roles: ['HR_ADMIN'], aat: Math.floor(Date.now() / 1000), mfa: true, pk: true, sv: boss.sessionsVersion });
    const put = (oidcClientId: string) => request(server).put('/api/sso').set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }).send({ protocol: 'OIDC', enabled: true, enforced: true, idpMfa: true, label: 'Entra', domains: [`${SUB}.test`], oidcIssuer: issuer, oidcClientId, oidcSecret: 'secret' });
    const remove = () => request(server).delete('/api/sso').set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' });
    const provider = () => owner.ssoConnection.findFirst({ where: { tenantId: t.tenant.id } });
    for (const [n, change, status] of [['put', () => put('stopped-client'), 200], ['del', remove, 204]] as const) {
      await atRelease();
      const [first, stuck, last] = (await inIdOrder([[`${n}one`, true], [`${n}two`, true], [`${n}three`, true]])) as [Person, Person, Person];
      // Linked again under the rule: told that link is gone too, so it goes with the reset, not after it.
      await owner.user.update({ where: { id: first.id }, data: { ssoLinkCheckedAt: new Date() } });
      await signedOnBefore(first);
      const staff = await person(`${n}staff`, ['STAFF']);
      for (const u of [first, stuck, last]) await storePasskey(u);
      const before = await provider();
      await failingFor(stuck, async () => {
        const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        expect((await change()).status).toBe(500);
        quiet.mockRestore();
        expect(await provider()).toEqual(before);
        expect((await account(staff)).ssoSubject).not.toBeNull();
        expect([(await account(stuck)).ssoSubject, await passkeys(stuck), await resets(stuck)]).toEqual([`${issuer}|${stuck.name}`, 1, 0]);
        for (const u of [first, last]) expect([(await account(u)).ssoSubject, await passkeys(u), await resets(u)]).toEqual([null, 0, 1]);
        expect(await told(first)).toEqual(['sso_link_cleared_passkeys', 'sso_passkeys_removed']);
      });
      // Tried again, it finishes in that request: everyone is reset once, then no link is left.
      expect((await change()).status).toBe(status);
      for (const u of [first, stuck, last]) expect([(await account(u)).ssoSubject, await passkeys(u), await resets(u)]).toEqual([null, 0, 1]);
      expect(await owner.user.count({ where: { tenantId: t.tenant.id, ssoSubject: { not: null } } })).toBe(0);
      expect(await releaseRuns()).toBe(1);
      expect((await put(CLIENT)).status).toBe(200);
    }
  });

  it('changing or removing the provider clears old links the same way first', async () => {
    const boss = await owner.user.findFirstOrThrow({ where: { email: email('boss') } });
    const token = await signAccessToken({ sub: boss.id, tid: t.tenant.id, roles: ['HR_ADMIN'], aat: Math.floor(Date.now() / 1000), mfa: true, pk: true, sv: boss.sessionsVersion });
    const put = (oidcClientId: string) => request(server).put('/api/sso').set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }).send({ protocol: 'OIDC', enabled: true, enforced: true, idpMfa: true, label: 'Entra', domains: [`${SUB}.test`], oidcIssuer: issuer, oidcClientId, oidcSecret: 'secret' });
    // No single sign-on on record, so nothing would show the link once it is gone.
    const changed = await person('changed', ['HR_ADMIN']);
    await storePasskey(changed);
    expect((await put('another-client')).status).toBe(200);
    expect([(await account(changed)).ssoSubject, await passkeys(changed), await resets(changed)]).toEqual([null, 0, 1]);
    const removed = await person('providergone', ['HR_ADMIN']);
    await storePasskey(removed);
    expect((await request(server).delete('/api/sso').set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' })).status).toBe(204);
    expect([(await account(removed)).ssoSubject, await passkeys(removed), await resets(removed)]).toEqual([null, 0, 1]);
    expect((await put(CLIENT)).status).toBe(200);
  });

  it('the only HR administrator, without a password, gets back in under enforced single sign-on', async () => {
    const u = await person('alone', ['HR_ADMIN']);
    await storePasskey(u);
    await owner.user.update({ where: { id: u.id }, data: { passwordHash: null } });
    const others = (await owner.user.findMany({ where: { tenantId: t.tenant.id, status: 'ACTIVE', id: { not: u.id }, roles: { has: 'HR_ADMIN' } }, select: { id: true } })).map((x) => x.id);
    await owner.user.updateMany({ where: { id: { in: others } }, data: { status: 'INACTIVE' } });
    try {
      await run();
      expect(await passkeys(u)).toBe(0);
      expect((await post('/api/auth/forgot', { email: email('alone') })).status).toBe(202);
      const sent = await owner.emailOutbox.findFirstOrThrow({ where: { toEmail: email('alone'), template: 'password_reset' } });
      const token = new URL((sent.params as { url: string }).url).searchParams.get('token');
      expect((await post('/api/auth/reset', { token, password: PASSWORD })).status).toBe(200);
      await getsBackIn(u, true);
    } finally {
      await owner.user.updateMany({ where: { id: { in: others } }, data: { status: 'ACTIVE' } });
    }
  });
});

describe('a change of provider that waits (review of #193)', () => {
  const change = async (requester: Person) => {
    const { sessionsVersion } = await account(requester);
    const token = await signAccessToken({ sub: requester.id, tid: t.tenant.id, roles: ['HR_ADMIN'], aat: Math.floor(Date.now() / 1000), mfa: true, pk: true, sv: sessionsVersion });
    return {
      put: (oidcClientId: string) => request(server).put('/api/sso').set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }).send({ protocol: 'OIDC', enabled: true, enforced: true, idpMfa: true, label: 'Entra', domains: [`${SUB}.test`], oidcIssuer: issuer, oidcClientId, oidcSecret: 'secret' }).then((r) => r),
      remove: () => request(server).delete('/api/sso').set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }).then((r) => r),
    };
  };
  const provider = () => owner.ssoConnection.findFirst({ where: { tenantId: t.tenant.id } });
  const waiting = (n: number) => vi.waitFor(async () => expect(await lockWaits()).toBeGreaterThanOrEqual(n), { timeout: 5000, interval: 50 });
  /** Starts them while the resets are held up, until each waits for its turn. */
  const together = async (...start: Array<() => Promise<request.Response>>) => {
    let sent: Array<Promise<request.Response>> = [];
    await owner.$transaction(async (tx) => {
      await lockResets(tx as never, t.tenant.id);
      sent = start.map((f) => f());
      await waiting(start.length);
    }, { timeout: 15_000 });
    return (await Promise.all(sent)).map((r) => r.status);
  };

  it.each([['with nothing to clear', false], ['with old links to clear first', true]])('sent twice at once, it is made once, %s', async (_what, old) => {
    const n = old ? 'old' : 'none';
    const boss = await owner.user.findFirstOrThrow({ where: { email: email('boss') } });
    const { put, remove } = await change({ id: boss.id, name: 'boss' });
    const mails = () => owner.emailOutbox.count({ where: { toEmail: email('boss'), template: 'sso_changed' } });
    if (old) await person(`twiceput${n}`, ['HR_ADMIN']);
    const before = await mails();
    expect(await together(() => put(`twice-${n}`), () => put(`twice-${n}`))).toEqual([200, 200]);
    expect(await mails()).toBe(before + 1);
    // Sent again later: a link made with the new provider in between stays.
    const linked = await person(`twicelinked${n}`, ['STAFF']);
    expect((await put(`twice-${n}`)).status).toBe(200);
    expect((await account(linked)).ssoSubject).not.toBeNull();
    if (old) await person(`twicedel${n}`, ['HR_ADMIN']);
    const removals = () => owner.auditLog.count({ where: { tenantId: t.tenant.id, action: 'sso.remove' } });
    const removed = await removals();
    expect(await together(remove, remove)).toEqual([204, 204]);
    expect([await provider(), await removals()]).toEqual([null, removed + 1]);
    expect((await put(CLIENT)).status).toBe(200);
  });

  it('isn’t saved when who asked for it has lost the right to meanwhile, but is when the clearing reset them', async () => {
    const lost = [
      ['inactive', { status: 'INACTIVE' }, [401, 'ACCOUNT_INACTIVE']],
      ['restricted', { processingRestrictedAt: new Date() }, [401, 'ACCOUNT_INACTIVE']],
      ['demoted', { roles: ['STAFF'] }, [403, 'SSO_HR_ONLY']],
    ] as const;
    for (const [name, data, answer] of lost) {
      for (const which of ['put', 'remove'] as const) {
        const requester = await person(`${name}${which}`, ['HR_ADMIN'], { linked: false });
        const old = await person(`${name}${which}old`, ['HR_ADMIN']);
        const staff = await person(`${name}${which}staff`, ['STAFF']);
        const c = await change(requester);
        const before = await provider();
        // Held up in the clearing, at the old link's holder; the requester loses the right there.
        const r = await duringEnding(old, () => (which === 'put' ? c.put('too-late') : c.remove()), () => owner.user.update({ where: { id: requester.id }, data: data as never }));
        expect([name, which, r]).toEqual([name, which, answer]);
        expect(await provider()).toEqual(before);
        expect([await resets(old), (await account(staff)).ssoSubject]).toEqual([1, `${issuer}|${staff.name}`]);
      }
    }
    const reset = await person('askerreset', ['HR_ADMIN']);
    const { put } = await change(reset);
    expect((await put('asker-reset')).status).toBe(200);
    expect([(await account(reset)).ssoSubject, await resets(reset)]).toEqual([null, 1]);
    expect((await (await change({ id: (await owner.user.findFirstOrThrow({ where: { email: email('boss') } })).id, name: 'boss' })).put(CLIENT)).status).toBe(200);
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

  it('nor does a passkey of their own: every one goes, and they get back in', async () => {
    const u = await person('mine', ['HR_ADMIN']);
    const id = await storePasskey(u);
    expect(await (await startSso(u, sessionOf(await passkeySignIn(id))))()).toBe('SSO_LINK_FIRST');
    expect(await passkeys(u)).toBe(0);
    expect(await lastAudit(u, 'auth.sso.link_cleared')).toEqual({ reason: 'linked_again', passkeysRemoved: 1 });
    expect(await owner.emailOutbox.count({ where: { toEmail: email('mine'), template: 'sso_passkeys_removed' } })).toBe(1);
    await getsBackIn(u, true);
  });

  it('signing out between leaving for the provider and coming back stops the link; so does removing a passkey', async () => {
    const u = await person('leaves', ['HR_ADMIN'], { linked: false });
    // The removal keeps this session, but ends the others: which one the passkey was behind isn't known.
    const first = sessionOf(await passkeySignIn(await storePasskey(u)));
    const before = await startSso(u, first);
    const { id } = await owner.passkey.findFirstOrThrow({ where: { userId: u.id } });
    expect((await request(server).delete(`/api/me/passkeys/${id}`).set('x-tenant-subdomain', SUB).set('Cookie', first.cookie).auth(first.token, { type: 'bearer' })).status).toBe(204);
    expect(await before()).toBe('SSO_LINK_FIRST');
    expect((await post('/api/auth/refresh', {}, first)).status).toBe(200);
    const s = sessionOf(await passkeySignIn(await storePasskey(u)));
    const back = await startSso(u, s);
    expect((await post('/api/auth/logout', {}, s)).status).toBe(204);
    expect(await back()).toBe('SSO_LINK_FIRST');
    expect((await account(u)).ssoSubject).toBeNull();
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

/** Connections of this database waiting for a lock right now. */
const lockWaits = async () => Number((await owner.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)[0]!.n);

/** Starts `request` while the person's sessions are locked, waits until it is held up, then does `act` under that lock. */
async function duringEnding(u: Person, start: () => Promise<request.Response>, act: (tx: typeof owner) => Promise<unknown>) {
  let waiting: Promise<request.Response> | undefined;
  await owner.$transaction(async (tx) => {
    await lockSessions(tx as never, u.id, 'end');
    waiting = start();
    // The request is past its own session check and waiting for this transaction.
    await vi.waitFor(async () => expect(await lockWaits()).toBeGreaterThan(0), { timeout: 5000, interval: 50 });
    await act(tx as never);
  }, { timeout: 15_000 });
  const r = await waiting!;
  return [r.status, r.body.code];
}

it('a passkey can’t be added alongside the clearing: it waits, then finds its session ended', async () => {
  const u = await person('race', ['HR_ADMIN'], { linked: false });
  const s = await linkSession(u);
  const r = await duringEnding(u, () => addPasskey(u, s).then((x) => x), (tx) => tx.user.update({ where: { id: u.id }, data: { sessionsVersion: { increment: 1 } } }));
  expect(r).toEqual([401, 'SESSION_ENDED']);
  expect(await passkeys(u)).toBe(0);
});

it('nothing that uses or removes a passkey deadlocks with the clearing: each takes the person first', async () => {
  const u = await person('locks', ['HR_ADMIN'], { linked: false });
  const clear = async (tx: typeof owner) => {
    await tx.passkey.deleteMany({ where: { userId: u.id } });
    await tx.authToken.updateMany({ where: { userId: u.id, usedAt: null }, data: { usedAt: new Date() } });
  };
  // Signing in with it,
  const id = await storePasskey(u);
  const s = sessionOf(await passkeySignIn(id));
  expect(await duringEnding(u, () => passkeySignIn(id).then((x) => x), clear)).toEqual([401, 'PASSKEY_UNKNOWN']);
  // removing it,
  await storePasskey(u);
  const { id: row } = await owner.passkey.findFirstOrThrow({ where: { userId: u.id } });
  expect(await duringEnding(u, () => request(server).delete(`/api/me/passkeys/${row}`).set('x-tenant-subdomain', SUB).auth(s.token, { type: 'bearer' }).then((x) => x), clear)).toEqual([404, 'NOT_FOUND']);
  // and using a passkey reset link.
  await storePasskey(u);
  const token = await issueAuthToken(owner as never, t.tenant.id, u.id, 'PASSKEY_RESET');
  expect(await duringEnding(u, () => post('/api/auth/passkey-reset', { token }, s).then((x) => x), clear)).toEqual([404, 'RESET_LINK_INVALID']);
  // So do the hand-off code of a single sign-on, a password reset link and an email confirmation, which the clearing ends.
  await owner.user.update({ where: { id: u.id }, data: { pendingEmail: email('locksnew'), pendingEmailAt: new Date() } });
  for (const [purpose, use] of ONE_TIME) {
    const raw = await issueAuthToken(owner as never, t.tenant.id, u.id, purpose);
    expect([purpose, await duringEnding(u, () => use(raw).then((x) => x), clear)]).toEqual([purpose, [400, 'LINK_EXPIRED']]);
  }
  // Asking for a new link, by the person or by HR, retires the older ones and adds one: the person first here too.
  const hr = await owner.user.findFirstOrThrow({ where: { email: email('boss') } });
  const hrToken = await signAccessToken({ sub: hr.id, tid: t.tenant.id, roles: ['HR_ADMIN'], aat: Math.floor(Date.now() / 1000), mfa: true, pk: true, sv: hr.sessionsVersion });
  await owner.user.update({ where: { id: u.id }, data: { passwordHash: null } }); // an invitation is for an account not set up yet
  await owner.refreshToken.deleteMany({ where: { userId: u.id } });
  for (const [purpose, ask] of [
    ['RESET', () => post('/api/auth/forgot', { email: email('locks') })],
    ['INVITE', () => post(`/api/users/${u.id}/invite`, {}, { cookie: '', token: hrToken })],
  ] as const) {
    await issueAuthToken(owner as never, t.tenant.id, u.id, purpose);
    expect([purpose, await duringEnding(u, () => ask().then((x) => x), clear)]).toEqual([purpose, [202, undefined]]);
    expect(await owner.authToken.count({ where: { userId: u.id, purpose, usedAt: null } })).toBe(1);
  }
  await owner.user.update({ where: { id: u.id }, data: { passwordHash: pw } });
  expect(await owner.refreshToken.count({ where: { userId: u.id, ssoStrength: 'weak' } })).toBe(0);
  expect(await owner.user.findUniqueOrThrow({ where: { id: u.id }, select: { email: true, passwordHash: true } })).toEqual({ email: email('locks'), passwordHash: pw });
});

it('nor does a single sign-on with saving the settings by the same person: the person comes before the connection', async () => {
  const u = await person('samesave', ['HR_ADMIN'], { linked: false });
  await owner.user.update({ where: { id: u.id }, data: { ssoSubject: `${issuer}|${u.name}`, ssoLinkCheckedAt: new Date() } });
  const back = await startSso(u);
  let signingIn: Promise<string | null> | undefined;
  // What a save does (routes/sso.ts): it holds who asked, then writes the connection.
  await owner.$transaction(async (tx) => {
    await lockSessions(tx as never, u.id, 'end');
    signingIn = back();
    await vi.waitFor(async () => expect(await lockWaits()).toBeGreaterThan(0), { timeout: 5000, interval: 50 });
    await tx.ssoConnection.updateMany({ where: { tenantId: t.tenant.id }, data: { label: 'Entra' } });
  }, { timeout: 15_000 });
  expect(await signingIn).toBe('signed-in');
});

/** The one-time codes and links that take the person's lock, and what uses each. */
const ONE_TIME = [
  ['SSO', (raw: string) => post('/api/auth/sso/exchange', { code: raw })],
  ['RESET', (raw: string) => post('/api/auth/reset', { token: raw, password: 'another long password 34' })],
  ['EMAIL_CHANGE', (raw: string) => post('/api/auth/email-change/confirm', { token: raw })],
] as const;

it('a one-time code or link works once, also when it is used twice at the same moment', async () => {
  const u = await person('twin', ['HR_ADMIN'], { linked: false });
  await owner.user.update({ where: { id: u.id }, data: { pendingEmail: email('twinnew'), pendingEmailAt: new Date() } });
  for (const [purpose, use] of ONE_TIME) {
    const raw = await issueAuthToken(owner as never, t.tenant.id, u.id, purpose);
    let both: Array<Promise<request.Response>> = [];
    await owner.$transaction(async (tx) => {
      await lockSessions(tx as never, u.id, 'end');
      both = [use(raw).then((x) => x), use(raw).then((x) => x)];
      await vi.waitFor(async () => expect(await lockWaits()).toBe(2), { timeout: 5000, interval: 50 });
    }, { timeout: 15_000 });
    const answers = (await Promise.all(both)).map((r) => r.status);
    expect([purpose, answers.filter((x) => x < 300).length, answers.filter((x) => x === 400).length]).toEqual([purpose, 1, 1]);
  }
  expect(await owner.refreshToken.count({ where: { userId: u.id } })).toBe(1);
});

it('a used, expired or unknown code gets one answer, without waiting for anyone’s lock', async () => {
  const u = await person('stale', ['HR_ADMIN'], { linked: false });
  for (const [purpose, use] of ONE_TIME) {
    const [used, expired] = [await issueAuthToken(owner as never, t.tenant.id, u.id, purpose), await issueAuthToken(owner as never, t.tenant.id, u.id, purpose)];
    await owner.authToken.updateMany({ where: { userId: u.id, usedAt: null }, data: { expiresAt: new Date(Date.now() - 1000) } });
    // A code for something else is as unknown as one that never was.
    const other = await issueAuthToken(owner as never, t.tenant.id, u.id, 'PASSKEY_RESET');
    await owner.$transaction(async (tx) => {
      await lockSessions(tx as never, u.id, 'end');
      const answers = await Promise.all([used, expired, other, randomBytes(32).toString('base64url')].map((raw) => use(raw).then((r) => [r.status, r.body.code, r.body.message])));
      expect(answers).toEqual(Array(4).fill([400, 'LINK_EXPIRED', expect.any(String)]));
      expect(new Set(answers.map((a) => a[2])).size).toBe(1);
    }, { timeout: 5000 });
  }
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
