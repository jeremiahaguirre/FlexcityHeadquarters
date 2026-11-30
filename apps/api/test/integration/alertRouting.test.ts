/**
 * Alerts go by permission and department scope (notifications/notifier.ts usersWithPermission),
 * not by built-in role name: a library lead with a custom role hears about the library's staff and
 * not the pool's, a pool lead in a city with no "aquatic supervisor" hears about the pool, and a
 * switched-off feature takes its alerts with it.
 */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { signAccessToken } from '../../src/auth/tokens.js';
import { withTenant } from '../../src/lib/db.js';
import { certificationReminders, rotationAlerts } from '../../src/services/jobs/daily.js';
import { draftsFor, organizationAdmins, usersWithPermission } from '../../src/services/notifications/notifier.js';
import { recordHeadcount } from '../../src/services/ops/pools.js';
import { forgetCustomPermissions } from '../../src/services/people/customRoles.js';
import { forgetFeatures } from '../../src/services/platform/features.js';
import { app as appDb, owner, seedTenant } from './fixtures.js';

const SUB = 'alertroute';
let t: Awaited<ReturnType<typeof seedTenant>>;
const ids = { hr: '', sup: '', head: '', libLead: '', poolLead: '', assistant: '', scopedAdmin: '', libCare: '', libDeck: '', deskCare: '' };
let library = { facility: '', position: '' };

const in30 = () => {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 30));
};
const staffAlerts = async (userId: string, type: string) => (await owner.notification.findMany({ where: { userId, type } })).map((n) => (n.params as { name?: string }).name ?? '').sort();

beforeAll(async () => {
  t = await seedTenant(SUB, 1);
  const tid = t.tenant.id;
  library = {
    facility: (await owner.facility.create({ data: { tenantId: tid, name: 'Central Library', province: 'BC', timezone: 'America/Vancouver', latitude: 49.88, longitude: -119.49 } })).id,
    position: (await owner.position.create({ data: { tenantId: tid, name: 'Library Assistant' } })).id,
  };
  const mk = async (roles: ('HR_ADMIN' | 'AQUATIC_SUPERVISOR' | 'HEAD_LIFEGUARD' | 'EMPLOYEE')[], name: string, position?: string) => {
    const u = await owner.user.create({ data: { tenantId: tid, roles, employmentStatus: 'FULL_TIME', firstName: name, lastName: 'X', email: `${name}@${SUB}.test` } });
    if (position) await owner.userPosition.create({ data: { tenantId: tid, userId: u.id, positionId: position } });
    return u.id;
  };
  const role = async (userId: string, name: string, permissions: string[], scope: { scopePositionIds?: string[]; scopeFacilityIds?: string[] }) => {
    const r = await owner.customRole.create({ data: { tenantId: tid, name, permissions, ...scope } });
    await owner.userCustomRole.create({ data: { tenantId: tid, userId, customRoleId: r.id } });
  };
  ids.hr = await mk(['HR_ADMIN'], 'hr');
  ids.sup = await mk(['AQUATIC_SUPERVISOR'], 'sup');
  ids.head = await mk(['HEAD_LIFEGUARD'], 'head', t.position.id);
  ids.libLead = await mk(['EMPLOYEE'], 'liblead', library.position);
  ids.poolLead = await mk(['EMPLOYEE'], 'poollead', t.position.id);
  ids.assistant = await mk(['EMPLOYEE'], 'assistant', library.position);
  ids.scopedAdmin = await mk(['EMPLOYEE'], 'scopedadmin', library.position);
  // The library's lead: certificates and pools only at the library (position and facility).
  await role(ids.libLead, 'Library lead', ['users.read', 'certs.verify', 'ops.pool.close', 'deck.rotate'], { scopePositionIds: [library.position], scopeFacilityIds: [library.facility] });
  // The pool's lead: certificates of lifeguards, and the pool.
  await role(ids.poolLead, 'Pool lead', ['users.read', 'certs.verify', 'ops.pool.close'], { scopePositionIds: [t.position.id] });
  // Settings for the library only.
  await role(ids.scopedAdmin, 'Library admin', ['tenant.configure'], { scopePositionIds: [library.position] });
  // The library's care lead and deck runner, limited by position only (no facility list): the usual shape.
  ids.libCare = await mk(['EMPLOYEE'], 'libcare', library.position);
  ids.libDeck = await mk(['EMPLOYEE'], 'libdeck', library.position);
  await role(ids.libCare, 'Library care', ['users.read', 'care.manage'], { scopePositionIds: [library.position] });
  await role(ids.libDeck, 'Library deck', ['users.read', 'deck.rotate', 'ops.pool.close'], { scopePositionIds: [library.position] });
  // A care lead for the front desk, which also works at the Rec Centre: the facility is theirs, the lifeguards aren't.
  const frontDesk = (await owner.position.create({ data: { tenantId: tid, name: 'Front desk' } })).id;
  ids.deskCare = await mk(['EMPLOYEE'], 'deskcare', frontDesk);
  await role(ids.deskCare, 'Front desk care', ['users.read', 'care.manage'], { scopePositionIds: [frontDesk] });
  const later = new Date(Date.now() + 8 * 86_400_000);
  await owner.shift.create({ data: { tenantId: tid, facilityId: t.facility.id, positionId: frontDesk, startsAt: later, endsAt: new Date(later.getTime() + 4 * 3_600_000), status: 'PUBLISHED' } });
  // Where each position works: lifeguards at the pool (Rec Centre), library assistants at the library.
  const soon = new Date(Date.now() + 7 * 86_400_000);
  await owner.shift.create({ data: { tenantId: tid, facilityId: t.facility.id, positionId: t.position.id, startsAt: soon, endsAt: new Date(soon.getTime() + 4 * 3_600_000), status: 'PUBLISHED' } });
  await owner.shift.create({ data: { tenantId: tid, facilityId: library.facility, positionId: library.position, startsAt: soon, endsAt: new Date(soon.getTime() + 4 * 3_600_000), status: 'PUBLISHED' } });
  forgetCustomPermissions(tid);
  // A lifeguard's and the library assistant's certificates both expire in 30 days.
  const cpr = await owner.certification.create({ data: { tenantId: tid, name: 'First aid', issuingBody: 'Red Cross', validityMonths: 36 } });
  await owner.userCertification.updateMany({ where: { userId: t.users[0]!.id, certificationId: t.nls.id }, data: { expiryDate: in30() } });
  await owner.userCertification.create({ data: { tenantId: tid, userId: ids.assistant, certificationId: cpr.id, issueDate: new Date('2024-01-01'), expiryDate: in30(), verifiedAt: new Date() } });
});
afterAll(async () => {
  await appDb.$disconnect();
  await owner.$disconnect();
});

describe('alerts follow permission and department scope', () => {
  it('certificates expiring: each lead hears about their own department’s people; HR and an organization-wide supervisor about everyone', async () => {
    await withTenant(t.tenant.id, (tx) => certificationReminders(tx));
    const guard = `Guard0 ${SUB}`;
    const assistant = 'assistant X';
    expect(await staffAlerts(ids.libLead, 'staff_cert_expiring')).toEqual([assistant]);
    expect(await staffAlerts(ids.poolLead, 'staff_cert_expiring')).toEqual([guard]);
    expect(await staffAlerts(ids.sup, 'staff_cert_expiring')).toEqual([guard, assistant].sort());
    expect(await staffAlerts(ids.hr, 'staff_cert_expiring')).toEqual([guard, assistant].sort());
    expect(await staffAlerts(ids.head, 'staff_cert_expiring')).toEqual([]);
  });

  it('over capacity at the pool: the pool’s leads by permission, not the library’s', async () => {
    const pool = await owner.poolBody.create({ data: { tenantId: t.tenant.id, facilityId: t.facility.id, name: 'Main Tank', kind: 'POOL', bathersPerLifeguard: 25, maxCapacity: 10 } });
    await withTenant(t.tenant.id, (tx) => recordHeadcount(tx, t.tenant.id, ids.head, pool.id, 30));
    const told = (await owner.notification.findMany({ where: { tenantId: t.tenant.id, type: 'over_capacity' } })).map((n) => n.userId);
    expect(told).toContain(ids.poolLead);
    expect(told).toContain(ids.sup);
    expect(told).not.toContain(ids.libLead);
    expect(told).not.toContain(ids.head); // who counted
    // A lead limited by position only reaches the facilities their positions work at: not the library's.
    expect(told).not.toContain(ids.libDeck);
  });

  it('a care break request names the person: only leads whose departments include them hear', async () => {
    const tid = t.tenant.id;
    const guard = t.users[0]!.id;
    const incident = await owner.incidentReport.create({ data: { tenantId: tid, facilityId: t.facility.id, reportedById: guard, occurredAt: new Date(Date.now() - 3_600_000), category: 'RESCUE', ciphertext: Buffer.from('x'), iv: Buffer.from('x'), authTag: Buffer.from('x'), wrappedDataKey: Buffer.from('x'), kekId: 'test' } });
    const c = await owner.careCheckIn.create({ data: { tenantId: tid, userId: guard, incidentId: incident.id, dueAt: new Date(Date.now() + 86_400_000) } });
    const token = await signAccessToken({ sub: guard, tid, roles: ['STAFF'] });
    // Nobody who runs the deck is on shift: the fallback is care.manage, for this guard.
    expect((await request(createApp()).post(`/api/me/care/${c.id}/break`).set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' })).status).toBe(200);
    const told = (await owner.notification.findMany({ where: { tenantId: tid, type: 'care_break_requested' } })).map((n) => n.userId);
    expect(told).not.toContain(ids.libCare);
    // Works at the Rec Centre, but the lifeguard isn't in their department: not told either.
    expect(told).not.toContain(ids.deskCare);
    expect(told).toContain(ids.sup);
    expect(told).toContain(ids.hr);
  });

  it('a switched-off feature takes its alerts with it', async () => {
    const tid = t.tenant.id;
    expect((await withTenant(tid, (tx) => usersWithPermission(tx, tid, 'care.manage'))).sort()).toEqual([ids.hr, ids.sup, ids.libCare, ids.deskCare].sort());
    await owner.tenant.update({ where: { id: tid }, data: { features: { care: false } } });
    forgetFeatures(tid);
    expect(await withTenant(tid, (tx) => usersWithPermission(tx, tid, 'care.manage'))).toEqual([]);
    await owner.tenant.update({ where: { id: tid }, data: { features: {} } });
    forgetFeatures(tid);
  });

  it('notices about the organization go to its administrators for the whole organization, not a department’s', async () => {
    const tid = t.tenant.id;
    expect(await withTenant(tid, (tx) => usersWithPermission(tx, tid, 'tenant.configure'))).toContain(ids.scopedAdmin);
    expect(await withTenant(tid, (tx) => organizationAdmins(tx, tid))).toEqual([ids.hr]);
  });
});

describe('safety alerts always reach someone', () => {
  it('a pool with nothing scheduled, and a supervisor limited to the aquatics department: closure and over capacity reach them', async () => {
    const o = await seedTenant('alertroute2', 1);
    const tid = o.tenant.id;
    const aquatics = await owner.department.create({ data: { tenantId: tid, name: 'Aquatics', aquatic: true } });
    await owner.position.update({ where: { id: o.position.id }, data: { departmentId: aquatics.id } });
    const sup = await owner.user.create({ data: { tenantId: tid, roles: ['AQUATIC_SUPERVISOR'], employmentStatus: 'FULL_TIME', firstName: 'sup', lastName: 'O', email: `sup@alertroute2.test` } });
    await owner.departmentManager.create({ data: { tenantId: tid, departmentId: aquatics.id, userId: sup.id } });
    const pool = await owner.poolBody.create({ data: { tenantId: tid, facilityId: o.facility.id, name: 'Main Tank', kind: 'POOL', bathersPerLifeguard: 25, maxCapacity: 10 } });
    const closure = { type: 'pool.closure_recommended' as const, tenantId: tid, facilityId: o.facility.id, poolBodyId: pool.id, reasons: ['FREE_CHLORINE_LOW'] };
    // No shifts at all.
    expect((await withTenant(tid, (tx) => draftsFor(tx, closure))).map((d) => d.userId)).toEqual([sup.id]);
    // Shifts at the facility, but none for the supervisor's positions: still told (nobody else would be).
    const soon = new Date(Date.now() + 86_400_000);
    const desk = await owner.position.create({ data: { tenantId: tid, name: 'Front desk' } });
    await owner.shift.create({ data: { tenantId: tid, facilityId: o.facility.id, positionId: desk.id, startsAt: soon, endsAt: new Date(soon.getTime() + 4 * 3_600_000), status: 'PUBLISHED' } });
    expect((await withTenant(tid, (tx) => draftsFor(tx, closure))).map((d) => d.userId)).toEqual([sup.id]);
    await withTenant(tid, (tx) => recordHeadcount(tx, tid, o.users[0]!.id, pool.id, 30));
    expect((await owner.notification.findMany({ where: { tenantId: tid, type: 'over_capacity' } })).map((n) => n.userId)).toEqual([sup.id]);
  });
});

describe('safety alerts reach someone whatever is switched off or scheduled (review round 3)', () => {
  let o: Awaited<ReturnType<typeof seedTenant>>;
  let sup = '';
  let hr = '';
  let pool = '';
  beforeAll(async () => {
    o = await seedTenant('alertroute3', 1);
    const tid = o.tenant.id;
    const aquatics = await owner.department.create({ data: { tenantId: tid, name: 'Aquatics', aquatic: true } });
    await owner.position.update({ where: { id: o.position.id }, data: { departmentId: aquatics.id } });
    sup = (await owner.user.create({ data: { tenantId: tid, roles: ['AQUATIC_SUPERVISOR'], employmentStatus: 'FULL_TIME', firstName: 'sup', lastName: 'R', email: 'sup@alertroute3.test' } })).id;
    await owner.departmentManager.create({ data: { tenantId: tid, departmentId: aquatics.id, userId: sup } });
    hr = (await owner.user.create({ data: { tenantId: tid, roles: ['HR_ADMIN'], employmentStatus: 'FULL_TIME', firstName: 'hr', lastName: 'R', email: 'hr@alertroute3.test' } })).id;
    pool = (await owner.poolBody.create({ data: { tenantId: tid, facilityId: o.facility.id, name: 'Main Tank', kind: 'POOL', bathersPerLifeguard: 25, maxCapacity: 10 } })).id;
    // The facility has shifts, but none for the lifeguards: only the front desk is scheduled in FH.
    const desk = await owner.position.create({ data: { tenantId: tid, name: 'Front desk' } });
    const soon = new Date(Date.now() + 86_400_000);
    await owner.shift.create({ data: { tenantId: tid, facilityId: o.facility.id, positionId: desk.id, startsAt: soon, endsAt: new Date(soon.getTime() + 4 * 3_600_000), status: 'PUBLISHED' } });
  });
  const setFeatures = async (features: Record<string, boolean>) => {
    await owner.tenant.update({ where: { id: o.tenant.id }, data: { features } });
    forgetFeatures(o.tenant.id);
  };

  it('an overdue rotation reaches the supervisor when no lead’s positions are scheduled there', async () => {
    const tid = o.tenant.id;
    const station = await owner.deckStation.create({ data: { tenantId: tid, facilityId: o.facility.id, name: 'Chair 1' } });
    const guard = o.users[0]!.id;
    await owner.rotationLog.create({ data: { tenantId: tid, facilityId: o.facility.id, stationId: station.id, userId: guard, recordedById: guard, startedAt: new Date(Date.now() - 3 * 3_600_000) } });
    await withTenant(tid, (tx) => rotationAlerts(tx));
    const told = (await owner.notification.findMany({ where: { tenantId: tid, type: 'rotation_overdue' } })).map((n) => n.userId).sort();
    expect(told).toEqual([guard, sup].sort());
  });

  it('a front desk page with the rotation tool off still reaches someone who can act', async () => {
    await setFeatures({ rotations: false });
    const from = o.users[0]!.id;
    const page = { type: 'frontdesk.page' as const, tenantId: o.tenant.id, facilityId: o.facility.id, fromUserId: from, message: 'Lifeguard needed at the front' };
    expect((await withTenant(o.tenant.id, (tx) => draftsFor(tx, page))).map((d) => d.userId)).toEqual([sup]);
    await setFeatures({});
  });

  it('over capacity with the rotation tool and pool chemistry off still reaches the organization’s administrators', async () => {
    await setFeatures({ rotations: false, poolChemistry: false });
    await withTenant(o.tenant.id, (tx) => recordHeadcount(tx, o.tenant.id, o.users[0]!.id, pool, 30));
    expect((await owner.notification.findMany({ where: { tenantId: o.tenant.id, type: 'over_capacity' } })).map((n) => n.userId)).toEqual([hr]);
    await setFeatures({});
  });
});
