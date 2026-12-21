/**
 * Every city staff role signs in with a passkey (the owner's decision, D-38), and passkey resets
 * (D-35): who can send one, and what using it does.
 */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { hashPassword, issueRefreshToken, signAccessToken } from '../../src/auth/tokens.js';
import { COOKIE } from '../../src/routes/auth.js';
import { createHash } from 'node:crypto';
import { forgetFeatures } from '../../src/services/platform/features.js';
import { app as appDb, owner, seedTenant } from './fixtures.js';

const server = createApp();
const SUB = 'passkeyall';
let t: Awaited<ReturnType<typeof seedTenant>>;
const id: Record<string, string> = {};
const now = () => Math.floor(Date.now() / 1000);
const as = (token: string) => ({
  get: (p: string) => request(server).get(p).set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }),
  post: (p: string, b: object = {}) => request(server).post(p).set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }).send(b),
});
// Signed with the person's current sessions version, as a fresh sign-in would be.
const tok = async (name: string, roles: string[], extra: object = {}) => signAccessToken({ sub: id[name]!, tid: t.tenant.id, roles: roles as never, aat: now(), sv: (await owner.user.findUniqueOrThrow({ where: { id: id[name]! } })).sessionsVersion, ...extra });
const PROTECTED = '/api/notifications';

beforeAll(async () => {
  t = await seedTenant(SUB, 0);
  await owner.tenant.update({ where: { id: t.tenant.id }, data: { passkeysRequired: true } });
  forgetFeatures(t.tenant.id);
  const mk = async (name: string, roles: string[]) => {
    const u = await owner.user.create({ data: { tenantId: t.tenant.id, roles: roles as never, employmentStatus: 'FULL_TIME', firstName: name, lastName: 'Pk', email: `${name}@${SUB}.test`, passwordHash: 'x' } });
    id[name] = u.id;
    if (!['guard', 'lost'].includes(name)) await owner.userPosition.create({ data: { tenantId: t.tenant.id, userId: u.id, positionId: t.position.id } });
  };
  await mk('guard', ['STAFF']);
  await mk('hr', ['HR_ADMIN']);
  await mk('hr2', ['HR_ADMIN']);
  await mk('sup', ['AQUATIC_SUPERVISOR']);
  await mk('mgr', ['STAFF']);
  await mk('lost', ['STAFF']);
  await mk('other', ['STAFF']);
  // "lost" works in the Pools department, which "mgr" manages; "other" is elsewhere.
  const pools = await owner.department.create({ data: { tenantId: t.tenant.id, name: 'Pools' } });
  const poolPos = await owner.position.create({ data: { tenantId: t.tenant.id, name: 'Pool guard', departmentId: pools.id } });
  await owner.userPosition.create({ data: { tenantId: t.tenant.id, userId: id.lost!, positionId: poolPos.id } });
  await owner.departmentManager.create({ data: { tenantId: t.tenant.id, departmentId: pools.id, userId: id.mgr! } });
});
afterAll(async () => {
  await appDb.$disconnect();
  await owner.$disconnect();
});

describe('every city staff role needs a passkey (D-38)', () => {
  it('a password-only session of an ordinary staff member owes a passkey; a passkey session doesn’t', async () => {
    const plain = await tok('guard', ['STAFF']);
    expect((await as(plain).get(PROTECTED)).body.code).toBe('MFA_REQUIRED');
    expect((await as(plain).get('/api/me')).body.mfaRequired).toBe(true);
    expect((await as(await tok('guard', ['STAFF'], { mfa: true, pk: true })).get(PROTECTED)).status).toBe(200);
  });

  it('a code is never the factor: it only opens a first passkey, for someone who has none', async () => {
    const plain = await tok('guard', ['STAFF']);
    expect((await as(plain).get('/api/auth/mfa/options')).body.codes).toBe(true);
    expect((await as(plain).post('/api/auth/mfa/code', { channel: 'email' })).status).toBe(202);
    const sent = await owner.emailOutbox.findFirstOrThrow({ where: { tenantId: t.tenant.id, template: 'mfa_code', toEmail: `guard@${SUB}.test` }, orderBy: { createdAt: 'desc' } });
    const v = await as(plain).post('/api/auth/mfa/code/verify', { code: (sent.params as { code: string }).code });
    expect([v.status, v.body.passkeyNext]).toEqual([200, true]);
    // The session the code gives still owes a passkey…
    expect((await as(v.body.accessToken).get(PROTECTED)).body.code).toBe('MFA_REQUIRED');
    // …and once there is one, codes aren't offered at all.
    await owner.passkey.create({ data: { tenantId: t.tenant.id, userId: id.guard!, credentialId: `cred-guard-${Date.now()}`, publicKey: Buffer.from('k'), counter: 0, transports: [], name: 'Phone' } });
    expect((await as(plain).get('/api/auth/mfa/options')).body.codes).toBe(false);
    expect((await as(plain).post('/api/auth/mfa/code', { channel: 'email' })).body.code).toBe('PASSKEY_REQUIRED');
  });

  it('single sign-on: OIDC with phishing-resistant proof counts for every staff role; without it (or SAML), a passkey is owed', async () => {
    expect((await as(await tok('guard', ['STAFF'], { mfa: true, sso: 'phr' })).get(PROTECTED)).status).toBe(200);
    expect((await as(await tok('guard', ['STAFF'], { mfa: true, sso: 'weak' })).get(PROTECTED)).body.code).toBe('MFA_REQUIRED');
  });
});

describe('passkey resets (D-35)', () => {
  const hrTok = () => tok('hr', ['HR_ADMIN'], { mfa: true, pk: true });
  const link = async (name: string) => {
    const m = await owner.emailOutbox.findFirstOrThrow({ where: { tenantId: t.tenant.id, template: 'passkey_reset', toEmail: `${name}@${SUB}.test` }, orderBy: { createdAt: 'desc' } });
    return new URL(String((m.params as { link: string }).link)).searchParams.get('token')!;
  };

  it('HR and the person’s own department manager can send one; supervisors, other managers and the person can’t', async () => {
    expect((await as(await hrTok()).post(`/api/users/${id.lost}/passkey-reset`)).status).toBe(202);
    const mgr = await tok('mgr', ['STAFF'], { mfa: true, pk: true });
    expect((await as(mgr).post(`/api/users/${id.lost}/passkey-reset`)).status).toBe(202);
    // Someone outside their department: refused (outside a manager's scope, the person isn't even found).
    expect([403, 404]).toContain((await as(mgr).post(`/api/users/${id.other}/passkey-reset`)).status);
    expect(await owner.emailOutbox.count({ where: { tenantId: t.tenant.id, template: 'passkey_reset', toEmail: `other@${SUB}.test` } })).toBe(0);
    // A supervisor: refused, whether or not the person is in their scope.
    const sup = await tok('sup', ['AQUATIC_SUPERVISOR'], { mfa: true, pk: true });
    expect([403, 404]).toContain((await as(sup).post(`/api/users/${id.lost}/passkey-reset`)).status);
    // A manager by custom role: refused too.
    const role = await owner.customRole.create({ data: { tenantId: t.tenant.id, name: 'Performance lead', permissions: ['users.read', 'performance.manage'] } });
    await owner.userCustomRole.create({ data: { tenantId: t.tenant.id, userId: id.other!, customRoleId: role.id } });
    expect([403, 404]).toContain((await as(await tok('other', ['STAFF'], { mfa: true, pk: true })).post(`/api/users/${id.lost}/passkey-reset`)).status);
    // Anyone else with no limit to their access reaches the rule itself, and it says no.
    expect((await as(await tok('guard', ['STAFF'], { mfa: true, pk: true })).post(`/api/users/${id.lost}/passkey-reset`)).body.code).toBe('PASSKEY_RESET_NOT_ALLOWED');
    expect(await owner.emailOutbox.count({ where: { tenantId: t.tenant.id, template: 'passkey_reset', toEmail: `lost@${SUB}.test` } })).toBe(2);
    expect((await as(await hrTok()).post(`/api/users/${id.hr}/passkey-reset`)).body.code).toBe('PASSKEY_RESET_SELF');
  });

  it('is audited, and the person and the HR administrators are told', async () => {
    const rows = await owner.auditLog.findMany({ where: { tenantId: t.tenant.id, action: 'passkey.reset_sent', entityId: id.lost }, select: { actorId: true, after: true } });
    expect(rows.map((r) => (r.after as { via: string }).via).sort()).toEqual(['department_manager', 'hr']);
    expect(await owner.notification.count({ where: { userId: id.lost, type: 'passkey_reset_sent' } })).toBe(2);
    expect(await owner.notification.count({ where: { userId: id.hr2, type: 'staff_passkey_reset_sent' } })).toBe(2);
  });

  it('works once, from the person’s own session: their passkeys go and they can set up a new one', async () => {
    await owner.passkey.create({ data: { tenantId: t.tenant.id, userId: id.lost!, credentialId: `cred-lost-${Date.now()}`, publicKey: Buffer.from('k'), counter: 0, transports: [], name: 'Lost phone' } });
    const token = await link('lost');
    const mine = await tok('lost', ['STAFF']);
    // A session opened with the lost passkey (in someone else's hands, perhaps).
    const stolen = await tok('lost', ['STAFF'], { mfa: true, pk: true });
    expect((await as(stolen).get(PROTECTED)).status).toBe(200);
    // Someone else's session can't use it.
    expect((await as(await tok('other', ['STAFF'])).post('/api/auth/passkey-reset', { token })).body.code).toBe('RESET_LINK_INVALID');
    const r = await as(mine).post('/api/auth/passkey-reset', { token });
    expect([r.status, r.body.removed]).toEqual([200, 1]);
    // Every other session ends with it (review of #172).
    expect((await as(stolen).get(PROTECTED)).body.code).toBe('SESSION_ENDED');
    expect(await owner.passkey.count({ where: { userId: id.lost } })).toBe(0);
    // The session may now set up a first passkey (not the code-first refusal); it still owes one.
    const opts = await as(r.body.accessToken).post('/api/me/passkeys/options', {});
    expect(opts.status).toBe(200);
    expect((await as(r.body.accessToken).get(PROTECTED)).body.code).toBe('MFA_REQUIRED');
    expect((await as(r.body.accessToken).post('/api/auth/passkey-reset', { token })).body.code).toBe('RESET_LINK_INVALID');
    expect(await owner.auditLog.count({ where: { tenantId: t.tenant.id, action: 'passkey.reset_used', entityId: id.lost } })).toBe(1);
  });

  it('a Dev console admin can send one (behind the console’s passkey step-up in production)', async () => {
    const email = `dev-reset-${Date.now()}@flexcity.dev`;
    await owner.platformAdmin.create({ data: { email, name: 'Reset Dev', passwordHash: await hashPassword('correct horse battery') } });
    const login = await request(server).post('/api/platform/auth/login').set('x-fh-platform', '1').send({ email, password: 'correct horse battery' });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const send = () => request(server).post(`/api/platform/tenants/${t.tenant.id}/users/${id.guard}/passkey-reset`).set('x-fh-platform', '1').set('Cookie', cookie).send({});
    expect((await send()).status).toBe(202);
    const row = await owner.auditLog.findFirstOrThrow({ where: { tenantId: t.tenant.id, action: 'passkey.reset_sent', entityId: id.guard } });
    expect(row.after).toMatchObject({ via: 'dev_console' });
    expect(await owner.platformAudit.count({ where: { tenantId: t.tenant.id, action: 'passkey_reset_sent' } })).toBe(1);
  });

  it('from the browser: the session is marked, so a refresh still lets it set up a passkey; other links stop working (review of #172)', async () => {
    await as(await hrTok()).post(`/api/users/${id.lost}/passkey-reset`);
    const token = await link('lost');
    // A second link sent at the same moment (issued concurrently, so not retired by the first).
    const other = 'x'.repeat(43);
    await owner.authToken.create({ data: { tenantId: t.tenant.id, userId: id.lost!, purpose: 'PASSKEY_RESET', tokenHash: createHash('sha256').update(other).digest('hex'), expiresAt: new Date(Date.now() + 30 * 60_000) } });
    const cookie = await issueRefreshToken(owner as never, t.tenant.id, id.lost!, undefined, new Date(), null);
    const lostTok = await signAccessToken({ sub: id.lost!, tid: t.tenant.id, roles: ['STAFF'], aat: now(), sv: (await owner.user.findUniqueOrThrow({ where: { id: id.lost! } })).sessionsVersion });
    const used = await request(server).post('/api/auth/passkey-reset').set('x-tenant-subdomain', SUB).set('Cookie', `${COOKIE}=${cookie}`).auth(lostTok, { type: 'bearer' }).send({ token });
    expect(used.status).toBe(200);
    const refreshed = await request(server).post('/api/auth/refresh').set('x-tenant-subdomain', SUB).set('Cookie', `${COOKIE}=${cookie}`);
    expect(refreshed.status).toBe(200);
    expect((await as(refreshed.body.accessToken).post('/api/me/passkeys/options', {})).status).toBe(200);
    expect((await as(refreshed.body.accessToken).post('/api/auth/passkey-reset', { token: other })).body.code).toBe('RESET_LINK_INVALID');
  });

  it('links sent at the same moment: only one is left to use (review of #172)', async () => {
    const hr = as(await hrTok());
    await owner.authToken.deleteMany({ where: { userId: id.lost, purpose: 'PASSKEY_RESET' } });
    const sent = await Promise.all(Array.from({ length: 4 }, () => hr.post(`/api/users/${id.lost}/passkey-reset`)));
    expect(sent.map((r) => r.status)).toEqual([202, 202, 202, 202]);
    expect(await owner.authToken.count({ where: { userId: id.lost, purpose: 'PASSKEY_RESET' } })).toBe(4);
    expect(await owner.authToken.count({ where: { userId: id.lost, purpose: 'PASSKEY_RESET', usedAt: null } })).toBe(1);
  });

  it('with someone else’s cookie: their session isn’t marked as confirmed (review of #172)', async () => {
    await as(await hrTok()).post(`/api/users/${id.lost}/passkey-reset`);
    const token = await link('lost');
    // A password-only session of another person, who has no passkey.
    const theirs = await issueRefreshToken(owner as never, t.tenant.id, id.other!, undefined, new Date(), null);
    const used = await request(server).post('/api/auth/passkey-reset').set('x-tenant-subdomain', SUB).set('Cookie', `${COOKIE}=${theirs}`).auth(await tok('lost', ['STAFF']), { type: 'bearer' }).send({ token });
    // The caller's own reset still works…
    expect(used.status).toBe(200);
    expect((await as(used.body.accessToken).post('/api/me/passkeys/options', {})).status).toBe(200);
    // …and the other person's session still has to confirm with a code first.
    const refreshed = await request(server).post('/api/auth/refresh').set('x-tenant-subdomain', SUB).set('Cookie', `${COOKIE}=${theirs}`);
    expect(refreshed.status).toBe(200);
    expect((await as(refreshed.body.accessToken).post('/api/me/passkeys/options', {})).body.code).toBe('MFA_CODE_FIRST');
  });

  it('works while the organization is suspended for billing (review of #172)', async () => {
    await owner.billingAccount.upsert({ where: { tenantId: t.tenant.id }, create: { tenantId: t.tenant.id, legalName: 'City', email: 'ap@passkeyall.test', province: 'BC', plan: 'MUNICIPAL', level: 'MULTI_COMPLEX', items: {} }, update: {} });
    const due = new Date(Date.now() - 40 * 86_400_000);
    const inv = await owner.invoice.create({ data: { tenantId: t.tenant.id, number: `T-${Date.now()}`, status: 'SENT', periodStart: due, periodEnd: due, issueDate: due, dueDate: due, subtotalCents: 100, taxLines: [], totalCents: 100, billTo: {}, createdById: id.hr!, lines: { create: [{ position: 1, kind: 'facility', description: 'Licence', quantity: 1, unitCents: 100, amountCents: 100 }] } } });
    forgetFeatures(t.tenant.id);
    try {
      await as(await hrTok()).post(`/api/users/${id.lost}/passkey-reset`).catch(() => undefined);
      await owner.authToken.updateMany({ where: { userId: id.lost, purpose: 'PASSKEY_RESET', usedAt: null }, data: { usedAt: new Date() } });
      const fresh = 'y'.repeat(43);
      await owner.authToken.create({ data: { tenantId: t.tenant.id, userId: id.lost!, purpose: 'PASSKEY_RESET', tokenHash: createHash('sha256').update(fresh).digest('hex'), expiresAt: new Date(Date.now() + 30 * 60_000) } });
      const lostTok = await signAccessToken({ sub: id.lost!, tid: t.tenant.id, roles: ['STAFF'], aat: now(), sv: (await owner.user.findUniqueOrThrow({ where: { id: id.lost! } })).sessionsVersion });
      expect((await as(lostTok).get('/api/me')).body.billing).toMatchObject({ stage: 'suspended' });
      expect((await as(lostTok).post('/api/auth/passkey-reset', { token: fresh })).status).toBe(200);
    } finally {
      await owner.invoice.update({ where: { id: inv.id }, data: { status: 'VOID' } }).catch(async () => owner.invoice.update({ where: { id: inv.id }, data: { paidCents: 100 } }));
      forgetFeatures(t.tenant.id);
    }
  });

  it('expires after 30 minutes', async () => {
    await as(await hrTok()).post(`/api/users/${id.lost}/passkey-reset`);
    const token = await link('lost');
    await owner.authToken.updateMany({ where: { userId: id.lost, purpose: 'PASSKEY_RESET', usedAt: null }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await as(await tok('lost', ['STAFF'])).post('/api/auth/passkey-reset', { token })).body.code).toBe('RESET_LINK_INVALID');
  });
});
