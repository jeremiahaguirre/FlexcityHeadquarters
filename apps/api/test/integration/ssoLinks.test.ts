/**
 * Single sign-on links made before the linking rule (PR #107, SEC-06) are removed once, for the
 * accounts that rule protects and for custom-role administrators; everyone else's are kept.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { issueAuthToken } from '../../src/auth/authTokens.js';
import { issueRefreshToken, rotateRefreshToken } from '../../src/auth/tokens.js';
import { withTenant } from '../../src/lib/db.js';
import { clearPreRuleSsoLinks } from '../../src/services/auth/ssoLinks.js';
import { app as appDb, owner, seedTenant } from './fixtures.js';

let t: Awaited<ReturnType<typeof seedTenant>>;
const id: Record<string, string> = {};
let hrSession = '';

beforeAll(async () => {
  t = await seedTenant('ssolinks', 0);
  const mk = async (name: string, roles: string[], link: { subject?: string; checked?: Date } = {}) => {
    const u = await owner.user.create({ data: { tenantId: t.tenant.id, roles: roles as never, employmentStatus: 'FULL_TIME', firstName: name, lastName: 'Link', email: `${name}@ssolinks.test`, ssoSubject: link.subject ?? null, ssoLinkCheckedAt: link.checked ?? null } });
    id[name] = u.id;
  };
  await mk('hr', ['HR_ADMIN'], { subject: 'idp|hr' });
  await mk('hr2', ['HR_ADMIN']);
  await mk('admin', ['STAFF'], { subject: 'idp|admin' });
  await mk('sup', ['AQUATIC_SUPERVISOR'], { subject: 'idp|sup' });
  await mk('staff', ['STAFF'], { subject: 'idp|staff' });
  await mk('relinked', ['HR_ADMIN'], { subject: 'idp|relinked', checked: new Date() });
  // Linked under the rule: their first single sign-on came after it took effect here (review of #169).
  await mk('underRule', ['HR_ADMIN'], { subject: 'idp|underRule' });
  await owner.auditLog.create({ data: { tenantId: t.tenant.id, actorId: id.underRule!, action: 'auth.sso', entity: 'SsoConnection', entityId: t.tenant.id } });
  // Deactivated, with a link from before the rule: checked too.
  await mk('away', ['HR_ADMIN'], { subject: 'idp|away' });
  await owner.user.update({ where: { id: id.away! }, data: { status: 'INACTIVE' } });
  // A session the pre-rule link may have opened.
  hrSession = await issueRefreshToken(owner as never, t.tenant.id, id.hr!, undefined, new Date(), new Date(), 'weak');
  // And its hand-off code, not used yet.
  await issueAuthToken(owner as never, t.tenant.id, id.hr!, 'SSO', { ssoStrength: 'weak' });
  const role = await owner.customRole.create({ data: { tenantId: t.tenant.id, name: 'City admin', permissions: ['users.read', 'users.write'] } });
  await owner.userCustomRole.create({ data: { tenantId: t.tenant.id, userId: id.admin!, customRoleId: role.id } });
});
afterAll(async () => {
  await appDb.$disconnect();
  await owner.$disconnect();
});

describe('single sign-on links made before the linking rule (SEC-06 follow-up)', () => {
  const subject = async (name: string) => (await owner.user.findUniqueOrThrow({ where: { id: id[name]! }, select: { ssoSubject: true, ssoLinkCheckedAt: true } }));

  it('clears the links the rule would have refused, and custom-role administrators’, in the hourly run', async () => {
    expect(await clearPreRuleSsoLinks(t.tenant.id)).toBe(3);
    expect((await subject('hr')).ssoSubject).toBeNull();
    expect((await subject('admin')).ssoSubject).toBeNull();
    // Everyone else keeps theirs, checked once.
    for (const name of ['sup', 'staff']) expect(await subject(name)).toMatchObject({ ssoSubject: `idp|${name}`, ssoLinkCheckedAt: expect.any(Date) });
    // A link made under the rule is left alone; so is one whose first single sign-on came after the rule.
    expect((await subject('relinked')).ssoSubject).toBe('idp|relinked');
    expect(await subject('underRule')).toMatchObject({ ssoSubject: 'idp|underRule', ssoLinkCheckedAt: expect.any(Date) });
    // A deactivated account's link from before the rule goes too.
    expect((await subject('away')).ssoSubject).toBeNull();
  });

  it('ends the sessions the cleared link may have opened (review of #169)', async () => {
    expect(await withTenant(t.tenant.id, (tx) => rotateRefreshToken(tx, hrSession), { prisma: appDb })).toBeNull();
    expect((await owner.user.findUniqueOrThrow({ where: { id: id.hr! }, select: { sessionsVersion: true } })).sessionsVersion).toBeGreaterThan(0);
    const codes = await owner.authToken.findMany({ where: { userId: id.hr!, purpose: 'SSO' }, select: { usedAt: true } });
    expect(codes).toHaveLength(1);
    expect(codes[0]!.usedAt).not.toBeNull();
  });

  it('audits each removal and tells the person and the HR administrators', async () => {
    const rows = await owner.auditLog.findMany({ where: { tenantId: t.tenant.id, action: 'auth.sso.link_cleared' }, select: { entityId: true, after: true } });
    expect(rows.map((r) => [r.entityId, (r.after as { reason: string }).reason]).sort()).toEqual([[id.admin, 'custom_admin'], [id.away, 'keeps_password'], [id.hr, 'keeps_password']].sort());
    const notes = await owner.notification.findMany({ where: { tenantId: t.tenant.id, type: { in: ['sso_link_cleared', 'sso_link_cleared_relink', 'staff_sso_link_cleared'] } }, select: { userId: true, type: true } });
    expect(notes.filter((n) => n.type === 'sso_link_cleared').map((n) => n.userId).sort()).toEqual([id.away, id.hr].sort());
    // A custom-role administrator links again at their next single sign-on: told so.
    expect(notes.filter((n) => n.type === 'sso_link_cleared_relink').map((n) => n.userId)).toEqual([id.admin]);
    // HR administrators: the others, for each removal (never told about themselves).
    const told = notes.filter((n) => n.type === 'staff_sso_link_cleared').map((n) => n.userId);
    expect(told.filter((u) => u === id.hr2)).toHaveLength(3);
    expect(told.includes(id.hr!)).toBe(true);
  });

  it('runs once: a second run removes nothing, and a link made again is kept', async () => {
    await owner.user.update({ where: { id: id.hr! }, data: { ssoSubject: 'idp|hr', ssoLinkCheckedAt: new Date() } });
    expect(await clearPreRuleSsoLinks(t.tenant.id)).toBe(0);
    expect((await subject('hr')).ssoSubject).toBe('idp|hr');
    expect(await owner.auditLog.count({ where: { tenantId: t.tenant.id, action: 'auth.sso.link_cleared' } })).toBe(3);
  });
});

it('an organization with more linked staff than one query takes parameters is gone through (review of #193)', async () => {
  // One query takes about 32,700 parameters.
  const LINKED = 33_000;
  const { tenant } = await seedTenant('ssolinksbig', 0);
  await owner.$executeRaw`
    INSERT INTO "User" (id, "tenantId", roles, "employmentStatus", "firstName", "lastName", email, "ssoSubject", "updatedAt")
    SELECT gen_random_uuid(), ${tenant.id}::uuid, ARRAY['STAFF']::"AccessRole"[], 'FULL_TIME', 'Staff', 'Link', 'staff' || i || '@ssolinksbig.test', 'idp|' || i, now() FROM generate_series(1, ${LINKED}) AS i`;
  const admin = await owner.user.create({ data: { tenantId: tenant.id, roles: ['HR_ADMIN'], employmentStatus: 'FULL_TIME', firstName: 'hr', lastName: 'Link', email: 'hr@ssolinksbig.test', ssoSubject: 'idp|hr' } });
  expect(await clearPreRuleSsoLinks(tenant.id)).toBe(1);
  expect((await owner.user.findUniqueOrThrow({ where: { id: admin.id } })).ssoSubject).toBeNull();
  expect(await owner.user.count({ where: { tenantId: tenant.id, ssoSubject: { not: null }, ssoLinkCheckedAt: { not: null } } })).toBe(LINKED);
  expect(await owner.auditLog.count({ where: { tenantId: tenant.id, entity: 'Tenant', action: 'auth.sso.passkeys_reset' } })).toBe(1);
  await owner.user.deleteMany({ where: { tenantId: tenant.id, roles: { equals: ['STAFF'] } } }); // not left for the files after this one
}, 60_000);
