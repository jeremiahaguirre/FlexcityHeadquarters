import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { signAccessToken } from '../../src/auth/tokens.js';
import { forgetCustomPermissions } from '../../src/services/people/customRoles.js';
import { app as appDb, owner, seedTenant } from './fixtures.js';

const server = createApp();
const SUB = 'takeback';
let t: Awaited<ReturnType<typeof seedTenant>>;
const tok = { guard: '', other: '', sup: '', lead: '' };
const call = (token: string) => ({
  get: (p: string) => request(server).get(p).set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }),
  post: (p: string, b: object = {}) => request(server).post(p).set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }).send(b),
  del: (p: string) => request(server).delete(p).set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }),
});
const shiftFor = (userId: string | null, days: number) =>
  owner.shift.create({ data: { tenantId: t.tenant.id, facilityId: t.facility.id, positionId: t.position.id, userId, status: 'PUBLISHED', startsAt: new Date(Date.now() + days * 86_400_000), endsAt: new Date(Date.now() + days * 86_400_000 + 4 * 3_600_000) } });

beforeAll(async () => {
  t = await seedTenant(SUB, 2);
  const now = Math.floor(Date.now() / 1000);
  tok.guard = await signAccessToken({ sub: t.users[0]!.id, tid: t.tenant.id, roles: ['STAFF'], aat: now });
  tok.other = await signAccessToken({ sub: t.users[1]!.id, tid: t.tenant.id, roles: ['STAFF'], aat: now });
  const sup = await owner.user.create({ data: { tenantId: t.tenant.id, roles: ['AQUATIC_SUPERVISOR'], employmentStatus: 'FULL_TIME', firstName: 'Sue', lastName: 'Pervisor', email: `sup@${SUB}.test` } });
  tok.sup = await signAccessToken({ sub: sup.id, tid: t.tenant.id, roles: ['AQUATIC_SUPERVISOR'], aat: now });
  // A lead who posts and removes open shifts, but only for another position.
  const water = await owner.position.create({ data: { tenantId: t.tenant.id, name: 'Water Works operator' } });
  const role = await owner.customRole.create({ data: { tenantId: t.tenant.id, name: 'Water Works lead', permissions: ['shiftboard.post', 'shiftboard.assign_emergency', 'shiftboard.claim'], scopePositionIds: [water.id] } });
  const lead = await owner.user.create({ data: { tenantId: t.tenant.id, roles: ['STAFF'], employmentStatus: 'FULL_TIME', firstName: 'Lee', lastName: 'Lead', email: `lead@${SUB}.test` } });
  await owner.userCustomRole.create({ data: { tenantId: t.tenant.id, userId: lead.id, customRoleId: role.id } });
  forgetCustomPermissions(t.tenant.id);
  tok.lead = await signAccessToken({ sub: lead.id, tid: t.tenant.id, roles: ['STAFF'], aat: now });
});
afterAll(async () => {
  await appDb.$disconnect();
  await owner.$disconnect();
});

describe('taking a shift back off the board', () => {
  it('a lifeguard takes back a shift they gave away: it stays theirs and leaves the board', async () => {
    const s = await shiftFor(t.users[0]!.id, 5);
    const posted = await call(tok.guard).post(`/api/shifts/${s.id}/offer`);
    expect(posted.status).toBe(201);
    expect((await call(tok.other).get('/api/shiftboard/offers')).body.map((o: { id: string }) => o.id)).toContain(posted.body.offerId);
    // A coworker can't take someone else's give-away off the board.
    expect((await call(tok.other).del(`/api/offers/${posted.body.offerId}`)).status).toBe(403);
    expect((await call(tok.guard).del(`/api/offers/${posted.body.offerId}`)).status).toBe(204);
    expect((await owner.shiftOffer.findUniqueOrThrow({ where: { id: posted.body.offerId } })).status).toBe('CANCELLED');
    expect((await owner.shift.findUniqueOrThrow({ where: { id: s.id } })).userId).toBe(t.users[0]!.id);
    expect((await call(tok.other).get('/api/shiftboard/offers')).body.map((o: { id: string }) => o.id)).not.toContain(posted.body.offerId);
    expect(await owner.auditLog.count({ where: { action: 'offer.cancel', entityId: posted.body.offerId } })).toBe(1);
  });

  it('a supervisor removes an open shift from the board; a lead limited to another position can’t', async () => {
    const s = await shiftFor(null, 6);
    const posted = await call(tok.sup).post(`/api/shifts/${s.id}/offer`);
    expect(posted.status).toBe(201);
    const outside = await call(tok.lead).del(`/api/offers/${posted.body.offerId}`);
    expect([403, 404]).toContain(outside.status);
    expect((await owner.shiftOffer.findUniqueOrThrow({ where: { id: posted.body.offerId } })).status).toBe('OPEN');
    expect((await call(tok.sup).del(`/api/offers/${posted.body.offerId}`)).status).toBe(204);
    expect((await owner.shiftOffer.findUniqueOrThrow({ where: { id: posted.body.offerId } })).status).toBe('CANCELLED');
  });
});
