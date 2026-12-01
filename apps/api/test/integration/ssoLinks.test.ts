/**
 * Single sign-on links made before the linking rule (PR #107, SEC-06) are removed once, for the
 * accounts that rule protects and for custom-role administrators; everyone else's are kept.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenant } from '../../src/lib/db.js';
import { applyRetention } from '../../src/services/privacy/retention.js';
import { clearPreRuleSsoLinks } from '../../src/services/auth/ssoLinks.js';
import { app as appDb, owner, seedTenant } from './fixtures.js';

let t: Awaited<ReturnType<typeof seedTenant>>;
const id: Record<string, string> = {};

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
  const role = await owner.customRole.create({ data: { tenantId: t.tenant.id, name: 'City admin', permissions: ['users.read', 'users.write'] } });
  await owner.userCustomRole.create({ data: { tenantId: t.tenant.id, userId: id.admin!, customRoleId: role.id } });
});
afterAll(async () => {
  await appDb.$disconnect();
  await owner.$disconnect();
});

describe('single sign-on links made before the linking rule (SEC-06 follow-up)', () => {
  const subject = async (name: string) => (await owner.user.findUniqueOrThrow({ where: { id: id[name]! }, select: { ssoSubject: true, ssoLinkCheckedAt: true } }));

  it('clears the links the rule would have refused, and custom-role administrators’, in the daily run', async () => {
    await withTenant(t.tenant.id, (tx) => applyRetention(tx), { prisma: appDb });
    expect((await subject('hr')).ssoSubject).toBeNull();
    expect((await subject('admin')).ssoSubject).toBeNull();
    // Everyone else keeps theirs, checked once.
    for (const name of ['sup', 'staff']) expect(await subject(name)).toMatchObject({ ssoSubject: `idp|${name}`, ssoLinkCheckedAt: expect.any(Date) });
    // A link made under the rule is left alone.
    expect((await subject('relinked')).ssoSubject).toBe('idp|relinked');
  });

  it('audits each removal and tells the person and the HR administrators', async () => {
    const rows = await owner.auditLog.findMany({ where: { tenantId: t.tenant.id, action: 'auth.sso.link_cleared' }, select: { entityId: true, after: true } });
    expect(rows.map((r) => [r.entityId, (r.after as { reason: string }).reason]).sort()).toEqual([[id.admin, 'custom_admin'], [id.hr, 'keeps_password']].sort());
    const notes = await owner.notification.findMany({ where: { tenantId: t.tenant.id, type: { in: ['sso_link_cleared', 'staff_sso_link_cleared'] } }, select: { userId: true, type: true } });
    expect(notes.filter((n) => n.type === 'sso_link_cleared').map((n) => n.userId).sort()).toEqual([id.admin, id.hr].sort());
    // HR administrators: the other two, for each removal (never told about themselves).
    const told = notes.filter((n) => n.type === 'staff_sso_link_cleared').map((n) => n.userId);
    expect(told.filter((u) => u === id.hr2)).toHaveLength(2);
    expect(told.includes(id.hr!)).toBe(true);
  });

  it('runs once: a second run removes nothing, and a link made again is kept', async () => {
    await owner.user.update({ where: { id: id.hr! }, data: { ssoSubject: 'idp|hr', ssoLinkCheckedAt: new Date() } });
    expect(await withTenant(t.tenant.id, (tx) => clearPreRuleSsoLinks(tx, t.tenant.id), { prisma: appDb })).toBe(0);
    expect((await subject('hr')).ssoSubject).toBe('idp|hr');
    expect(await owner.auditLog.count({ where: { tenantId: t.tenant.id, action: 'auth.sso.link_cleared' } })).toBe(2);
  });
});
