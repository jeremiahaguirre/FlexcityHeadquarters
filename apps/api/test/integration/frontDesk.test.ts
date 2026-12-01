/**
 * Front-desk money (SEC-28): the person who took a payment doesn't also give it back, every refund
 * has a reason and shows on the cash-out, and a complimentary or on-account sale needs someone who
 * manages the price list.
 */
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { signAccessToken } from '../../src/auth/tokens.js';
import { app as appDb, owner, seedTenant } from './fixtures.js';

const server = createApp();
const SUB = 'frontdesk';
let t: Awaited<ReturnType<typeof seedTenant>>;
const tok = { desk1: '', desk2: '', sup: '' };
const ids = { desk1: '', desk2: '', sup: '' };
let dropIn = '';
const call = (token: string) => ({
  get: (p: string) => request(server).get(p).set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }),
  post: (p: string, b: object = {}) => request(server).post(p).set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }).send(b),
});

beforeAll(async () => {
  t = await seedTenant(SUB, 0);
  const mk = async (roles: Array<'FRONT_DESK' | 'AQUATIC_SUPERVISOR'>, name: 'desk1' | 'desk2' | 'sup') => {
    const u = await owner.user.create({ data: { tenantId: t.tenant.id, roles, employmentStatus: 'FULL_TIME', firstName: name, lastName: 'Desk', email: `${name}@${SUB}.test` } });
    ids[name] = u.id;
    tok[name] = await signAccessToken({ sub: u.id, tid: t.tenant.id, roles, aat: Math.floor(Date.now() / 1000) });
  };
  await mk(['FRONT_DESK'], 'desk1');
  await mk(['FRONT_DESK'], 'desk2');
  await mk(['AQUATIC_SUPERVISOR'], 'sup');
  const fee = await call(tok.sup).post('/api/fees', { kind: 'DROP_IN', period: 'VISIT', ageGroup: 'ADULT', name: 'Adult swim', priceCents: 650 });
  expect(fee.status).toBe(201);
  dropIn = fee.body.id;
});
afterAll(async () => {
  await appDb.$disconnect();
  await owner.$disconnect();
});

describe('refunds (SEC-28)', () => {
  it('the clerk who rang a sale up can’t refund it; someone else can, with a reason', async () => {
    const sale = await call(tok.desk1).post('/api/sales', { feeId: dropIn, paymentMethod: 'CASH' });
    expect(sale.status).toBe(201);
    const own = await call(tok.desk1).post(`/api/sales/${sale.body.id}/refund`, { reason: 'Customer changed their mind' });
    expect([own.status, own.body.code]).toEqual([403, 'SELF_REFUND']);
    expect((await call(tok.desk2).post(`/api/sales/${sale.body.id}/refund`)).status).toBe(400);
    expect((await owner.sale.findUniqueOrThrow({ where: { id: sale.body.id } })).refundedAt).toBeNull();
    expect((await call(tok.desk2).post(`/api/sales/${sale.body.id}/refund`, { reason: 'Pool closed early' })).status).toBe(200);
    const row = await owner.auditLog.findFirstOrThrow({ where: { tenantId: t.tenant.id, action: 'sale.refund', entityId: sale.body.id } });
    expect(row.after).toMatchObject({ reason: 'Pool closed early', soldById: ids.desk1, priceCents: 650 });
  });

  it('a program’s sale is refunded only by cancelling the registration, so the spot goes back too', async () => {
    const lesson = await owner.sale.create({ data: { tenantId: t.tenant.id, enrollmentId: randomUUID(), description: 'L: Lessons', priceCents: 9000, paymentMethod: 'CASH', soldById: ids.desk1 } });
    const r = await call(tok.desk2).post(`/api/sales/${lesson.id}/refund`, { reason: 'Moving away' });
    expect([r.status, r.body.code]).toEqual([409, 'USE_CANCEL']);
  });

  it('the cash-out shows the day’s refunds and what each clerk rang up', async () => {
    const day = (await call(tok.desk2).get('/api/sales/summary')).body;
    expect(day.refunds).toMatchObject({ count: 1, totalCents: 650, byMethod: { CASH: 650 } });
    const desk1 = day.byCashier.find((c: { userId: string }) => c.userId === ids.desk1);
    expect(desk1).toMatchObject({ count: 2, totalCents: 650 + 9000, refundedCents: 650 });
    expect(day.byCashier.find((c: { userId: string }) => c.userId === ids.desk2)).toMatchObject({ refundsGiven: 650 });
  });
});

describe('complimentary and on-account sales need a supervisor (SEC-28)', () => {
  it('front desk alone is refused; someone who manages the price list may', async () => {
    for (const paymentMethod of ['COMPLIMENTARY', 'ON_ACCOUNT']) {
      const r = await call(tok.desk1).post('/api/sales', { feeId: dropIn, paymentMethod });
      expect([r.status, r.body.code], paymentMethod).toEqual([403, 'COMP_NEEDS_SUPERVISOR']);
    }
    const before = await owner.sale.count({ where: { tenantId: t.tenant.id } });
    expect((await call(tok.sup).post('/api/sales', { feeId: dropIn, paymentMethod: 'COMPLIMENTARY' })).status).toBe(201);
    expect(await owner.sale.count({ where: { tenantId: t.tenant.id } })).toBe(before + 1);
  });
});

describe('programs: cancelling with a refund, and comps (SEC-28, review of #145)', () => {
  let setId = '';
  const kids: string[] = [];
  const register = async (token: string, memberId: string, paymentMethod: string) => call(token).post('/api/registrations', { setId, memberId, paymentMethod });

  beforeAll(async () => {
    const c = await owner.lessonCampaign.create({ data: { tenantId: t.tenant.id, name: 'Fall lessons', startsOn: new Date(Date.now() + 20 * 86_400_000), endsOn: new Date(Date.now() + 80 * 86_400_000), status: 'PUBLISHED', createdById: ids.sup } });
    setId = (await owner.lessonClass.create({ data: { tenantId: t.tenant.id, campaignId: c.id, facilityId: t.facility.id, positionId: t.position.id, name: 'Swimmer 3', dayOfWeek: 2, daysOfWeek: [2], startMinute: 1020, endMinute: 1065, startsOn: new Date(Date.now() + 20 * 86_400_000), endsOn: new Date(Date.now() + 62 * 86_400_000), maxSwimmers: 10, priceCents: 8000, published: true } })).id;
    const hh = await owner.household.create({ data: { tenantId: t.tenant.id, name: 'Okafor' } });
    for (const firstName of ['Ada', 'Bayo', 'Chi', 'Dayo']) kids.push((await owner.member.create({ data: { tenantId: t.tenant.id, householdId: hh.id, role: 'CHILD', firstName, lastName: 'Okafor' } })).id);
  });

  it('the clerk who took the payment can’t refund it by cancelling; cancel-with-refund needs a reason', async () => {
    const r = await register(tok.desk1, kids[0]!, 'CASH');
    expect(r.status).toBe(201);
    const own = await call(tok.desk1).post(`/api/registrations/${r.body.id}/cancel`, { refund: true, reason: 'Family moving away' });
    expect([own.status, own.body.code]).toEqual([403, 'SELF_REFUND']);
    expect((await call(tok.desk2).post(`/api/registrations/${r.body.id}/cancel`, { refund: true })).status).toBe(400);
    expect((await owner.lessonEnrollment.findUniqueOrThrow({ where: { id: r.body.id } })).status).toBe('ENROLLED');
    expect((await call(tok.desk2).post(`/api/registrations/${r.body.id}/cancel`, { refund: true, reason: 'Family moving away' })).status).toBe(200);
    expect((await owner.sale.findFirstOrThrow({ where: { enrollmentId: r.body.id } })).refundedById).toBe(ids.desk2);
  });

  it('a registration cancelled without a refund can still have its money given back, by someone else', async () => {
    const r = await register(tok.desk1, kids[1]!, 'DEBIT');
    const sale = await owner.sale.findFirstOrThrow({ where: { enrollmentId: r.body.id } });
    expect((await call(tok.desk2).post(`/api/sales/${sale.id}/refund`, { reason: 'Not yet' })).body.code).toBe('USE_CANCEL');
    expect((await call(tok.desk2).post(`/api/registrations/${r.body.id}/cancel`, { refund: false })).status).toBe(200);
    const own = await call(tok.desk1).post(`/api/sales/${sale.id}/refund`, { reason: 'Credit owed after all' });
    expect([own.status, own.body.code]).toEqual([403, 'SELF_REFUND']);
    expect((await call(tok.desk2).post(`/api/sales/${sale.id}/refund`, { reason: 'Credit owed after all' })).status).toBe(200);
  });

  it('two refunds of one sale at once give the money back once', async () => {
    const sale = await call(tok.desk1).post('/api/sales', { feeId: dropIn, paymentMethod: 'CASH' });
    const both = await Promise.all([1, 2].map(() => call(tok.desk2).post(`/api/sales/${sale.body.id}/refund`, { reason: 'Double charged' })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await owner.auditLog.count({ where: { tenantId: t.tenant.id, action: 'sale.refund', entityId: sale.body.id } })).toBe(1);
  });

  it('front desk can’t register or take an online sign-up’s payment as complimentary or on account', async () => {
    for (const paymentMethod of ['COMPLIMENTARY', 'ON_ACCOUNT']) {
      const r = await register(tok.desk1, kids[2]!, paymentMethod);
      expect([r.status, r.body.code], paymentMethod).toEqual([403, 'COMP_NEEDS_SUPERVISOR']);
    }
    const hh = (await owner.member.findUniqueOrThrow({ where: { id: kids[3]! } })).householdId;
    const online = await owner.lessonEnrollment.create({ data: { tenantId: t.tenant.id, classId: setId, memberId: kids[3]!, householdId: hh, swimmerName: 'Dayo Okafor', status: 'ENROLLED', active: true, priceCents: 8000, source: 'ONLINE', reference: 'R-COMPTS' } });
    for (const paymentMethod of ['COMPLIMENTARY', 'ON_ACCOUNT']) {
      const r = await call(tok.desk1).post(`/api/online-registrations/${online.id}/pay`, { paymentMethod });
      expect([r.status, r.body.code], paymentMethod).toEqual([403, 'COMP_NEEDS_SUPERVISOR']);
    }
    expect(await owner.sale.count({ where: { enrollmentId: online.id } })).toBe(0);
    expect((await call(tok.sup).post(`/api/online-registrations/${online.id}/pay`, { paymentMethod: 'COMPLIMENTARY' })).status).toBe(200);
  });
});
