import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { signAccessToken } from '../../src/auth/tokens.js';
import { withTenant } from '../../src/lib/db.js';
import { asStored, birthDate, formText } from '../../src/lib/formText.js';
import { renderEmail } from '../../src/services/notifications/mailer.js';
import { applyRetention } from '../../src/services/privacy/retention.js';
import { app as appDb, owner, seedTenant } from './fixtures.js';

const server = createApp();
const SUB = 'signup';
let t: Awaited<ReturnType<typeof seedTenant>>;
let setId: string;
let serviceId: string;
let desk: string;
const pub = {
  get: (p: string) => request(server).get(p).set('x-tenant-subdomain', SUB),
  post: (p: string, b: object) => request(server).post(p).set('x-tenant-subdomain', SUB).send(b),
};
const staff = (token: string) => ({
  get: (p: string) => request(server).get(p).set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }),
  post: (p: string, b: object = {}) => request(server).post(p).set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }).send(b),
  put: (p: string, b: object = {}) => request(server).put(p).set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }).send(b),
  patch: (p: string, b: object = {}) => request(server).patch(p).set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }).send(b),
});
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const yearsAgo = (y: number) => new Date(Date.now() - y * 365.25 * 86_400_000).toISOString().slice(0, 10);
const form = (over: object = {}) => ({
  setId,
  startedAt: Date.now() - 60_000,
  guardian: { firstName: 'Marie', lastName: 'Tremblay', email: 'Marie@Example.ca', phone: '250-555-0199' },
  emergency: { name: 'Luc Tremblay', phone: '250-555-0123' },
  participant: { firstName: 'Léa', lastName: 'Tremblay', dateOfBirth: yearsAgo(4.5), safetyNote: 'Asthma: inhaler in bag' },
  consents: { terms: true, privacy: true, photo: false, adult: true, guardian: true },
  ...over,
});

beforeAll(async () => {
  t = await seedTenant(SUB, 1);
  const u = await owner.user.create({ data: { tenantId: t.tenant.id, roles: ['FRONT_DESK'], employmentStatus: 'PART_TIME', firstName: 'D', lastName: 'K', email: 'desk@signup.test' } });
  desk = await signAccessToken({ sub: u.id, tid: t.tenant.id, roles: ['FRONT_DESK'], aat: Math.floor(Date.now() / 1000) });
  const c = await owner.lessonCampaign.create({ data: { tenantId: t.tenant.id, name: 'Spring lessons', startsOn: new Date(inDays(20)), endsOn: new Date(inDays(80)), status: 'PUBLISHED', createdById: u.id } });
  setId = (await owner.lessonClass.create({ data: { tenantId: t.tenant.id, campaignId: c.id, facilityId: t.facility.id, positionId: t.position.id, name: 'Preschool 2', dayOfWeek: 6, daysOfWeek: [6], startMinute: 600, endMinute: 630, startsOn: new Date(inDays(20)), endsOn: new Date(inDays(62)), maxSwimmers: 1, minAgeMonths: 36, maxAgeMonths: 72, priceCents: 9500, published: true } })).id;
});
afterAll(async () => {
  await appDb.$disconnect();
  await owner.$disconnect();
});

describe('public sign-up portal', () => {
  it('is closed until staff open it with their terms', async () => {
    expect((await pub.get('/api/public/signup')).body).toEqual({ enabled: false });
    expect((await staff(desk).put('/api/signup/settings', { enabled: true, terms: '', payment: '' })).body.code).toBe('NEEDS_TERMS');
    expect((await staff(desk).put('/api/signup/settings', { enabled: true, terms: 'Participants follow staff instructions. Refunds before the second lesson.', payment: 'Pay at the front desk within 3 days.' })).status).toBe(200);
    const s = (await pub.get('/api/public/signup')).body;
    expect(s.programs[0].sets[0]).toMatchObject({ name: 'Preschool 2', spotsLeft: 1, priceCents: 9500, sessions: expect.any(Number) });
    expect(JSON.stringify(s)).not.toContain('Tremblay');
  });

  it('turns away bots, missing consents and the wrong age', async () => {
    expect((await pub.post('/api/public/registrations', form({ website: 'spam.example' }))).body.code).toBe('REJECTED');
    expect((await pub.post('/api/public/registrations', form({ startedAt: Date.now() }))).body.code).toBe('TOO_FAST');
    expect((await pub.post('/api/public/registrations', form({ consents: { terms: false, privacy: true } }))).status).toBe(400);
    const baby = await pub.post('/api/public/registrations', form({ participant: { firstName: 'Noé', lastName: 'Tremblay', dateOfBirth: yearsAgo(1) } }));
    expect(baby.body.code).toBe('AGE_OUTSIDE_LEVEL');
  });

  it('age gate: the person filling the form is an adult, and a parent or guardian for a child', async () => {
    // No adult confirmation: refused, nothing stored.
    const before = await owner.household.count({ where: { tenantId: t.tenant.id } });
    expect((await pub.post('/api/public/registrations', form({ consents: { terms: true, privacy: true } }))).status).toBe(400);
    expect((await pub.post('/api/public/registrations', form({ consents: { terms: true, privacy: true, adult: false, guardian: true } }))).status).toBe(400);
    // A child without the parent-or-guardian consent.
    expect((await pub.post('/api/public/registrations', form({ consents: { terms: true, privacy: true, adult: true } }))).body.code).toBe('GUARDIAN_CONSENT');
    // A 17-year-old can't register themself (BC: majority is 19).
    const teen = await pub.post('/api/public/registrations', form({ participant: { firstName: 'Max', lastName: 'Tremblay', dateOfBirth: yearsAgo(17.5), self: true } }));
    expect(teen.body.code).toBe('MINOR_SELF');
    expect(await owner.household.count({ where: { tenantId: t.tenant.id } })).toBe(before);
    // The portal tells the form the age of majority where each program runs.
    const s = (await pub.get('/api/public/signup')).body;
    expect(s.programs[0].sets[0].majorityAge).toBe(19);
  });

  it('a family signs up with no account; a second child joins the waitlist', async () => {
    const r = await pub.post('/api/public/registrations', form());
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: 'ENROLLED', reference: expect.stringMatching(/^R-[A-Z2-9]{6}$/) });
    // Signing the same person up again answers like a new registration (it never says who is
    // enrolled); the address typed in is told they're already registered, and nothing is added.
    const enrolments = await owner.lessonEnrollment.count({ where: { tenantId: t.tenant.id } });
    const again = await pub.post('/api/public/registrations', form());
    expect(again.status).toBe(201);
    expect(Object.keys(again.body).sort()).toEqual(Object.keys(r.body).sort());
    // The program is now full, so a new sign-up would be waitlisted: the answer says the same.
    expect(again.body).toMatchObject({ status: 'WAITLISTED', reference: expect.stringMatching(/^R-[A-Z2-9]{6}$/) });
    expect(again.body.reference).not.toBe(r.body.reference);
    expect(await owner.lessonEnrollment.count({ where: { tenantId: t.tenant.id } })).toBe(enrolments);
    expect(await owner.emailOutbox.findFirst({ where: { tenantId: t.tenant.id, template: 'signup_already_registered' } })).toMatchObject({ toEmail: 'marie@example.ca' });
    const w = await pub.post('/api/public/registrations', form({ participant: { firstName: 'Zoé', lastName: 'Tremblay', dateOfBirth: yearsAgo(5) } }));
    expect(w.body.status).toBe('WAITLISTED');
    const mail = await owner.emailOutbox.findFirst({ where: { tenantId: t.tenant.id, template: 'signup_confirmation' }, orderBy: { createdAt: 'asc' } });
    expect(mail).toMatchObject({ toEmail: 'marie@example.ca' });
    expect(mail!.params).toMatchObject({ reference: r.body.reference, payment: 'Pay at the front desk within 3 days.' });
    // Member services see it, with the family on file, and take payment.
    const list = (await staff(desk).get('/api/online-registrations')).body;
    const mine = list.find((x: { reference: string }) => x.reference === r.body.reference);
    expect(mine).toMatchObject({ swimmerName: 'Léa Tremblay', paid: false });
    expect((await staff(desk).post(`/api/online-registrations/${mine.id}/pay`, { paymentMethod: 'DEBIT' })).status).toBe(200);
    expect((await staff(desk).get('/api/online-registrations')).body.find((x: { id: string }) => x.id === mine.id).paid).toBe(true);
    const hh = (await staff(desk).get(`/api/households/${mine.householdId}`)).body;
    expect(hh.members.map((m: { role: string; firstName: string }) => `${m.role}:${m.firstName}`)).toEqual(['GUARDIAN:Marie', 'CHILD:Léa']);
    expect(hh.emergencyName).toBe('Luc Tremblay');
    // The consent is on record: the household note and the audit log.
    expect(hh.notes).toMatch(/or older; parent or guardian consent given/);
    const log = await owner.auditLog.findFirst({ where: { tenantId: t.tenant.id, action: 'registration.online' }, orderBy: { at: 'asc' } });
    expect(log?.after).toMatchObject({ consents: { adult: true, guardian: true }, termsSha256: expect.stringMatching(/^[0-9a-f]{64}$/), consentAt: expect.any(String) });
  });

  it('facility bookings: free times, a request, then staff confirm', async () => {
    const day = inDays(10);
    const dow = new Date(`${day}T12:00:00Z`).getUTCDay();
    const v = await staff(desk).post('/api/bookable-services', { facilityId: t.facility.id, name: 'Party room', durationMinutes: 120, priceCents: 15000, capacity: 1, maxPartySize: 20, daysOfWeek: [dow], openMinute: 600, closeMinute: 1080, leadDays: 3 });
    expect(v.status).toBe(201);
    serviceId = v.body.id;
    const slots = (await pub.get(`/api/public/services/${serviceId}/slots?date=${day}`)).body;
    expect(slots.map((s: { startMinute: number }) => s.startMinute)).toEqual([600, 720, 840, 960]);
    expect((await pub.get(`/api/public/services/${serviceId}/slots?date=${inDays(1)}`)).body).toEqual([]); // too soon
    const book = (start: number, size = 12) => pub.post('/api/public/bookings', { serviceId, date: day, startMinute: start, partySize: size, startedAt: Date.now() - 30_000, contact: { name: 'Sam Lee', email: 'sam@example.ca', phone: '250-555-0177' }, notes: 'Birthday, 7 years old', consents: { terms: true, privacy: true, adult: true } });
    expect((await pub.post('/api/public/bookings', { serviceId, date: day, startMinute: 720, startedAt: Date.now() - 30_000, contact: { name: 'Sam Lee', email: 'sam@example.ca', phone: '250-555-0177' }, consents: { terms: true, privacy: true } })).status).toBe(400);
    expect((await book(720, 40)).body.code).toBe('PARTY_TOO_BIG');
    const r = await book(720);
    expect(r.body.reference).toMatch(/^B-/);
    expect((await book(720)).body.code).toBe('SLOT_TAKEN');
    expect((await pub.get(`/api/public/services/${serviceId}/slots?date=${day}`)).body.map((s: { startMinute: number }) => s.startMinute)).toEqual([600, 840, 960]);
    const pending = (await staff(desk).get('/api/bookings')).body;
    expect(pending[0]).toMatchObject({ status: 'REQUESTED', service: 'Party room', name: 'Sam Lee' });
    expect((await staff(desk).post(`/api/bookings/${pending[0].id}/decide`, { decision: 'CONFIRMED', note: 'Please arrive 10 minutes early.' })).status).toBe(200);
    expect(await owner.emailOutbox.count({ where: { tenantId: t.tenant.id, template: 'booking_decided' } })).toBe(1);
  });

  it('the answer to a booking made in French is in French', async () => {
    await owner.bookableService.update({ where: { id: serviceId }, data: { nameFr: 'Salle de fête' } });
    const day = inDays(10);
    const r = await pub.post('/api/public/bookings', { serviceId, date: day, startMinute: 840, partySize: 8, locale: 'fr-CA', startedAt: Date.now() - 30_000, contact: { name: 'Léa Roy', email: 'lea@example.ca', phone: '250-555-0188' }, consents: { terms: true, privacy: true, adult: true } });
    expect(r.status).toBe(201);
    const id = (await owner.bookingRequest.findFirstOrThrow({ where: { reference: r.body.reference } })).id;
    expect((await staff(desk).post(`/api/bookings/${id}/decide`, { decision: 'DECLINED', note: 'Salle réservée pour un tournoi.' })).status).toBe(200);
    const mail = await owner.emailOutbox.findFirstOrThrow({ where: { tenantId: t.tenant.id, template: 'booking_decided', toEmail: 'lea@example.ca' } });
    expect(mail.locale).toBe('fr-CA');
    expect(mail.params).toMatchObject({ service: 'Salle de fête', reference: r.body.reference });
    expect(String((mail.params as { when: string }).when)).not.toMatch(/AM|PM/);
  });
});

describe('a child already registered: a request to add a guardian, never a second registration (SEC-27)', () => {
  const SUB2 = 'guardianreq';
  let t2: Awaited<ReturnType<typeof seedTenant>>;
  let desk2 = '';
  let set2 = '';
  const pub2 = { get: (p: string) => request(server).get(p).set('x-tenant-subdomain', SUB2), post: (p: string, b: object) => request(server).post(p).set('x-tenant-subdomain', SUB2).send(b) };
  const staff2 = { get: (p: string) => request(server).get(p).set('x-tenant-subdomain', SUB2).auth(desk2, { type: 'bearer' }), post: (p: string, b: object = {}) => request(server).post(p).set('x-tenant-subdomain', SUB2).auth(desk2, { type: 'bearer' }).send(b) };
  const spots = async () => (await pub2.get('/api/public/signup')).body.programs[0].sets[0].spotsLeft as number;
  const lea = () => owner.lessonEnrollment.count({ where: { tenantId: t2.tenant.id, swimmerName: 'Léa Tremblay' } });
  const mail = async (email: string) => (await owner.emailOutbox.findMany({ where: { tenantId: t2.tenant.id, toEmail: email }, orderBy: { createdAt: 'asc' } })).map((m) => m.template);
  const asStranger = (email: string, firstName: string) =>
    form({ setId: set2, guardian: { firstName: 'Sam', lastName: 'Stranger', email, phone: '250-555-0100' }, participant: { firstName, lastName: 'Tremblay', dateOfBirth: yearsAgo(4.5) } });
  // What someone signing up can see: the answer, the emails to their address, and the spots left.
  const seen = async (email: string, firstName: string) => {
    const before = await spots();
    const r = await pub2.post('/api/public/registrations', asStranger(email, firstName));
    return { code: r.status, status: r.body.status, keys: Object.keys(r.body).sort(), mail: await mail(email), spotsTaken: before - (await spots()) };
  };

  beforeAll(async () => {
    t2 = await seedTenant(SUB2, 0);
    const u = await owner.user.create({ data: { tenantId: t2.tenant.id, roles: ['FRONT_DESK'], employmentStatus: 'PART_TIME', firstName: 'D', lastName: 'Two', email: 'desk@guardianreq.test' } });
    desk2 = await signAccessToken({ sub: u.id, tid: t2.tenant.id, roles: ['FRONT_DESK'], aat: Math.floor(Date.now() / 1000) });
    const c = await owner.lessonCampaign.create({ data: { tenantId: t2.tenant.id, name: 'Summer lessons', startsOn: new Date(inDays(20)), endsOn: new Date(inDays(80)), status: 'PUBLISHED', createdById: u.id } });
    set2 = (await owner.lessonClass.create({ data: { tenantId: t2.tenant.id, campaignId: c.id, facilityId: t2.facility.id, positionId: t2.position.id, name: 'Preschool 3', dayOfWeek: 6, daysOfWeek: [6], startMinute: 600, endMinute: 630, startsOn: new Date(inDays(20)), endsOn: new Date(inDays(62)), maxSwimmers: 6, minAgeMonths: 36, maxAgeMonths: 72, priceCents: 9500, published: true } })).id;
    await request(server).put('/api/signup/settings').set('x-tenant-subdomain', SUB2).auth(desk2, { type: 'bearer' }).send({ enabled: true, terms: 'Follow staff instructions.', payment: 'Pay at the front desk.' });
    // The family is registered at the desk: only a family member services put on file is asked by email.
    const h = await staff2.post('/api/households', { name: 'Tremblay', members: [{ role: 'GUARDIAN', firstName: 'Marie', lastName: 'Tremblay', email: 'Marie@Example.ca', phone: '250-555-0199' }, { role: 'CHILD', firstName: 'Léa', lastName: 'Tremblay', dateOfBirth: yearsAgo(4.5) }] });
    const child = await owner.member.findFirstOrThrow({ where: { householdId: h.body.id as string, role: 'CHILD' } });
    expect((await staff2.post('/api/registrations', { setId: set2, memberId: child.id, paymentMethod: 'DEBIT' })).body.status).toBe('ENROLLED');
  });

  it('a stranger sees the same answer, emails and spots for an enrolled child as for anyone; no second registration', async () => {
    const hit = await seen('stranger@example.net', 'Léa');
    const miss = await seen('stranger2@example.net', 'Nobody');
    expect(hit).toEqual(miss);
    expect(hit).toMatchObject({ code: 201, status: 'ENROLLED', mail: ['signup_confirmation'], spotsTaken: 1 });
    expect(await lea()).toBe(1);
    // A second try from the same addresses reads the same too.
    const hit2 = await seen('stranger@example.net', 'Léa');
    const miss2 = await seen('stranger2@example.net', 'Nobody');
    expect(hit2).toEqual(miss2);
    expect(hit2).toMatchObject({ mail: ['signup_confirmation', 'signup_already_registered'], spotsTaken: 0 });
    expect(await lea()).toBe(1);
  });

  it('the family on file is told, and can add them by the emailed link, once', async () => {
    const notice = await owner.emailOutbox.findFirstOrThrow({ where: { tenantId: t2.tenant.id, toEmail: 'marie@example.ca', template: 'signup_guardian_request' } });
    const token = new URL(String((notice.params as { link: string }).link)).searchParams.get('token')!;
    expect(notice.params).toMatchObject({ requesterEmail: 'stranger@example.net', requesterPhone: '250-555-0100' });
    expect((await pub2.get(`/api/public/guardian-requests/${token}`)).body).toMatchObject({ requester: 'Sam Stranger', email: 'stranger@example.net', phone: '250-555-0100', participant: 'Léa Tremblay', set: 'Preschool 3' });
    const before = await spots();
    expect((await pub2.post(`/api/public/guardian-requests/${token}`, { approve: true })).status).toBe(200);
    const family = await owner.member.findMany({ where: { tenantId: t2.tenant.id, email: { in: ['marie@example.ca', 'stranger@example.net'] } }, select: { householdId: true, role: true, email: true } });
    expect(new Set(family.map((m) => m.householdId)).size).toBe(1);
    expect(family.find((m) => m.email === 'stranger@example.net')?.role).toBe('GUARDIAN');
    expect(await mail('stranger@example.net')).toContain('signup_guardian_approved');
    // The link works once; the child has their own spot, so the one the request held is free again.
    expect((await pub2.get(`/api/public/guardian-requests/${token}`)).status).toBe(404);
    expect(await spots()).toBe(before + 1);
    expect(await lea()).toBe(1);
  });

  it('member services see a request and can reject it; the requester isn’t told', async () => {
    await pub2.post('/api/public/registrations', asStranger('stranger3@example.net', 'Léa'));
    const list = (await staff2.get('/api/guardian-requests')).body as Array<{ id: string; requester: string; participant: string }>;
    expect(list).toEqual([expect.objectContaining({ requester: 'Sam Stranger', participant: 'Léa Tremblay' })]);
    const held = await spots();
    expect((await staff2.post(`/api/guardian-requests/${list[0]!.id}/reject`)).status).toBe(200);
    expect(await spots()).toBe(held + 1);
    expect((await staff2.post(`/api/guardian-requests/${list[0]!.id}/approve`)).body.code).toBe('ALREADY_DECIDED');
    expect((await staff2.get('/api/guardian-requests')).body).toEqual([]);
    expect(await mail('stranger3@example.net')).toEqual(['signup_confirmation']);
    expect(await owner.member.count({ where: { tenantId: t2.tenant.id, email: 'stranger3@example.net' } })).toBe(0);
    expect(await owner.auditLog.count({ where: { tenantId: t2.tenant.id, action: { in: ['registration.guardian_request', 'registration.guardian_approved', 'registration.guardian_rejected'] } } })).toBe(4);
  });

  it('another child who shares the name (another birth date) is registered as usual (review of #171)', async () => {
    const before = await owner.guardianRequest.count({ where: { tenantId: t2.tenant.id } });
    const r = await pub2.post('/api/public/registrations', form({ setId: set2, guardian: { firstName: 'Kim', lastName: 'Other', email: 'kim@example.org', phone: '250-555-0177' }, participant: { firstName: 'Léa', lastName: 'Tremblay', dateOfBirth: yearsAgo(5.5) } }));
    expect(r.status).toBe(201);
    expect(await lea()).toBe(2);
    expect(await owner.guardianRequest.count({ where: { tenantId: t2.tenant.id } })).toBe(before);
    expect(await mail('kim@example.org')).toEqual(['signup_confirmation']);
  });

  it('the spot stays held after the link’s 14 days, as a registration’s would, until the program ends; then the request is purged', async () => {
    const before = await spots();
    await pub2.post('/api/public/registrations', asStranger('stranger4@example.net', 'Léa'));
    expect(await spots()).toBe(before - 1);
    // The family's link has expired: the spot is still held.
    await owner.guardianRequest.updateMany({ where: { tenantId: t2.tenant.id, email: 'stranger4@example.net' }, data: { expiresAt: new Date(Date.now() - 86_400_000) } });
    expect(await spots()).toBe(before - 1);
    // The program ended more than 30 days ago: the hold is over, and the retention run deletes it.
    await owner.guardianRequest.updateMany({ where: { tenantId: t2.tenant.id, email: 'stranger4@example.net' }, data: { holdUntil: new Date(Date.now() - 40 * 86_400_000) } });
    expect(await spots()).toBe(before);
    await withTenant(t2.tenant.id, (tx) => applyRetention(tx), { prisma: appDb });
    expect(await owner.guardianRequest.count({ where: { tenantId: t2.tenant.id, email: 'stranger4@example.net' } })).toBe(0);
  });
});

/** A city of its own (sign-ups are limited per city), with a campaign to put sets in. */
const city = async (sub: string) => {
  const c = await seedTenant(sub, 0);
  const tenantId = c.tenant.id;
  const u = await owner.user.create({ data: { tenantId, roles: ['FRONT_DESK'], employmentStatus: 'PART_TIME', firstName: 'D', lastName: 'Three', email: `desk@${sub}.test` } });
  const token = await signAccessToken({ sub: u.id, tid: tenantId, roles: ['FRONT_DESK'], aat: Math.floor(Date.now() / 1000) });
  const call = (r: request.Test) => r.set('x-tenant-subdomain', sub);
  const staffPost = (p: string, b: object = {}) => call(request(server).post(p)).auth(token, { type: 'bearer' }).send(b);
  expect((await call(request(server).put('/api/signup/settings')).auth(token, { type: 'bearer' }).send({ enabled: true, terms: 'Follow staff instructions.', payment: 'Pay at the front desk.' })).status).toBe(200);
  const campaign = await owner.lessonCampaign.create({ data: { tenantId, name: 'Summer lessons', startsOn: new Date(inDays(-40)), endsOn: new Date(inDays(80)), status: 'PUBLISHED', createdById: u.id } });
  const listed = async () => ((await call(request(server).get('/api/public/signup'))).body.programs as Array<{ sets: Array<{ id: string; spotsLeft: number }> }>).flatMap((p) => p.sets);
  return {
    tenantId,
    deskId: u.id,
    campaignId: campaign.id,
    staffPost,
    listed,
    staffGet: (p: string) => call(request(server).get(p)).auth(token, { type: 'bearer' }),
    /** Someone who plans programs and keeps class lists. */
    planner: async () => {
      const s = await owner.user.create({ data: { tenantId, roles: ['AQUATIC_SUPERVISOR'], employmentStatus: 'FULL_TIME', firstName: 'P', lastName: 'Lan', email: `planner@${sub}.test` } });
      const plan = await signAccessToken({ sub: s.id, tid: tenantId, roles: ['AQUATIC_SUPERVISOR'], aat: Math.floor(Date.now() / 1000) });
      return {
        patch: (p: string, b: object) => call(request(server).patch(p)).auth(plan, { type: 'bearer' }).send(b),
        post: (p: string, b: object) => call(request(server).post(p)).auth(plan, { type: 'bearer' }).send(b),
      };
    },
    /** A family put on file at the desk; returns its child. */
    onFile: async (child: string, email = 'walkin@example.ca', dateOfBirth: string | null = yearsAgo(4.5)) => {
      const h = await staffPost('/api/households', { name: 'Tremblay', members: [{ role: 'GUARDIAN', firstName: 'Ada', lastName: 'Tremblay', phone: '250-555-0101', email }, { role: 'CHILD', firstName: child, lastName: 'Tremblay', dateOfBirth }] });
      return (await owner.member.findFirstOrThrow({ where: { householdId: h.body.id as string, role: 'CHILD' } })).id;
    },
    atDesk: (id: string, memberId: string) => staffPost('/api/registrations', { setId: id, memberId, paymentMethod: 'DEBIT' }),
    statuses: async (id: string) => Object.fromEntries((await owner.lessonEnrollment.findMany({ where: { classId: id }, orderBy: { createdAt: 'asc' } })).map((e) => [e.swimmerName.replace(' Tremblay', ''), e.status])),
    mail: async (email: string) => (await owner.emailOutbox.findMany({ where: { tenantId, toEmail: email }, orderBy: { createdAt: 'asc' } })).map((m) => m.template),
    set: async (name: string, maxSwimmers: number) =>
      (await owner.lessonClass.create({ data: { tenantId, campaignId: campaign.id, facilityId: c.facility.id, positionId: c.position.id, name, dayOfWeek: 6, daysOfWeek: [6], startMinute: 600, endMinute: 630, startsOn: new Date(inDays(-10)), endsOn: new Date(inDays(62)), maxSwimmers, minAgeMonths: 36, maxAgeMonths: 72, priceCents: 9500, published: true } })).id,
    spots: async (id: string) => (await listed()).find((s) => s.id === id)?.spotsLeft,
    asked: (b: object) => call(request(server).post('/api/public/registrations')).send(b),
    signUp: (id: string, child: string, email: string) =>
      call(request(server).post('/api/public/registrations')).send(form({ setId: id, guardian: { firstName: 'Sam', lastName: 'Roy', email, phone: '250-555-0100' }, participant: { firstName: child, lastName: 'Tremblay', dateOfBirth: yearsAgo(4.5) } })),
    /** `refund: false` when this desk took the payment itself: someone else gives it back (SEC-28). */
    cancel: async (id: string, child: string, refund = true) => {
      const e = await owner.lessonEnrollment.findFirstOrThrow({ where: { classId: id, swimmerName: `${child} Tremblay`, status: { not: 'CANCELLED' } } });
      return staffPost(`/api/registrations/${e.id}/cancel`, { refund, reason: 'Family moved away' });
    },
    requests: async () => (await call(request(server).get('/api/guardian-requests')).auth(token, { type: 'bearer' })).body as Array<{ id: string; email: string; familyRefused: boolean; familyChecked: boolean; familyAsked: boolean; registrationCancelled: boolean; differentChild: boolean; birthDate: string; typedName: string; onFile: { name: string; birthDate: string | null } | null; holdsSpot: boolean; spotTakenAt: string | null; childStatus: string | null; participant: string; nameDiffers: boolean; householdId: string }>,
    staffPatch: (p: string, b: object) => call(request(server).patch(p)).auth(token, { type: 'bearer' }).send(b),
    /** The family's link: what it shows, and what approving by it answers. */
    openLink: async (link: string) => [(await call(request(server).get(`/api/public/guardian-requests/${link}`))).status, (await call(request(server).post(`/api/public/guardian-requests/${link}`)).send({ approve: true })).status],
    linkSentTo: async (email: string) => {
      const notice = await owner.emailOutbox.findFirstOrThrow({ where: { tenantId, toEmail: email, template: 'signup_guardian_request' }, orderBy: { createdAt: 'desc' } });
      return new URL(String((notice.params as { link: string }).link)).searchParams.get('token')!;
    },
    familyAnswers: async (email: string, approve: boolean) => {
      const notice = await owner.emailOutbox.findFirstOrThrow({ where: { tenantId, toEmail: email, template: 'signup_guardian_request' }, orderBy: { createdAt: 'desc' } });
      const link = new URL(String((notice.params as { link: string }).link)).searchParams.get('token')!;
      return call(request(server).post(`/api/public/guardian-requests/${link}`)).send({ approve });
    },
  };
};

describe('requests to add a guardian and the waitlist (second review of #171)', () => {
  it('a freed spot goes to the first in line, a request as a registration would, so the spots left tell nothing', async () => {
    const c = await city('waitline');
    const [hit, miss] = [await c.set('Hit', 1), await c.set('Miss', 1)];
    for (const [id, name] of [[hit, 'Léa'], [miss, 'Nobody']] as const) {
      expect((await c.signUp(id, 'Léa', 'family@example.ca')).body.status).toBe('ENROLLED');
      expect((await c.signUp(id, name, 'stranger@example.net')).body.status).toBe('WAITLISTED');
      expect((await c.signUp(id, 'Later', 'later@example.org')).body.status).toBe('WAITLISTED');
    }
    const a = await c.cancel(hit, 'Léa');
    const b = await c.cancel(miss, 'Léa');
    expect([await c.spots(hit), await c.spots(miss)]).toEqual([0, 0]);
    // Staff are told to call a family for payment only for a registration, never for a request.
    expect(a.body).toMatchObject({ promoted: null, heldByRequest: { requester: 'Sam Roy', participant: 'Léa Tremblay' } });
    expect(b.body).toMatchObject({ promoted: { swimmerName: 'Nobody Tremblay' }, heldByRequest: null });
    // Deciding the request frees that spot for the next in line, still without showing one free.
    const [r] = await c.requests();
    expect((await c.staffPost(`/api/guardian-requests/${r!.id}/reject`)).body).toMatchObject({ promoted: { swimmerName: 'Later Tremblay' }, heldByRequest: null });
    expect(await c.spots(hit)).toBe(0);
  });

  it('whoever signed up first goes first; two spots freed at once go to two in line', async () => {
    const c = await city('waitorder');
    const one = await c.set('One', 1);
    await c.signUp(one, 'Léa', 'family@example.ca');
    await c.signUp(one, 'Early', 'early@example.org');
    await c.signUp(one, 'Léa', 'stranger@example.net');
    expect((await c.cancel(one, 'Léa')).body).toMatchObject({ promoted: { swimmerName: 'Early Tremblay' }, heldByRequest: null });
    const two = await c.set('Two', 2);
    await c.signUp(two, 'Léa', 'family@example.ca');
    await c.signUp(two, 'Noé', 'family@example.ca');
    await c.signUp(two, 'Léa', 'stranger@example.net');
    await c.signUp(two, 'Later', 'later@example.org');
    const both = await Promise.all([c.cancel(two, 'Léa'), c.cancel(two, 'Noé')]);
    expect(both.map((x) => x.status)).toEqual([200, 200]);
    expect(both.filter((x) => x.body.promoted)).toHaveLength(1);
    expect(both.filter((x) => x.body.heldByRequest)).toHaveLength(1);
    expect(await c.spots(two)).toBe(0);
  });

  it('a spot being given away elsewhere is waited for, so nobody is moved in twice', async () => {
    const c = await city('waitlock');
    const id = await c.set('Two', 2);
    for (const child of ['Léa', 'Noé', 'First', 'Second']) await c.signUp(id, child, 'family@example.ca');
    // Another desk has cancelled Noé and moved the first in line in, and hasn't finished yet.
    let cancelled!: ReturnType<typeof c.cancel>;
    await owner.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "LessonClass" WHERE "id" = ${id}::uuid FOR NO KEY UPDATE`;
      await tx.lessonEnrollment.updateMany({ where: { classId: id, swimmerName: 'Noé Tremblay' }, data: { status: 'CANCELLED', active: false } });
      await tx.lessonEnrollment.updateMany({ where: { classId: id, swimmerName: 'First Tremblay' }, data: { status: 'ENROLLED', active: true } });
      cancelled = c.cancel(id, 'Léa');
      void cancelled.catch(() => undefined);
      await new Promise((done) => setTimeout(done, 600));
    });
    expect((await cancelled).body).toMatchObject({ promoted: { swimmerName: 'Second Tremblay' } });
  });

  it('a request the family refused keeps its place in line until member services free it', async () => {
    const c = await city('waitrefused');
    const id = await c.set('One', 1);
    await c.atDesk(id, await c.onFile('Léa', 'family@example.ca'));
    await c.signUp(id, 'Léa', 'stranger@example.net');
    expect((await c.familyAnswers('family@example.ca', false)).body).toEqual({ ok: true });
    expect((await c.cancel(id, 'Léa', false)).body).toMatchObject({ promoted: null, heldByRequest: { requester: 'Sam Roy' } });
    expect(await c.spots(id)).toBe(0);
    const [r] = await c.requests();
    expect(r).toMatchObject({ email: 'stranger@example.net', familyRefused: true });
    expect((await c.staffPost(`/api/guardian-requests/${r!.id}/approve`)).body.code).toBe('ALREADY_DECIDED');
    expect((await c.staffPost(`/api/guardian-requests/${r!.id}/reject`)).status).toBe(200);
    expect(await c.spots(id)).toBe(1);
    expect(await c.requests()).toEqual([]);
    expect((await c.staffPost(`/api/guardian-requests/${r!.id}/reject`)).body.code).toBe('ALREADY_DECIDED');
  });

  it('a set past its last day isn’t listed and takes no sign-ups, though its campaign goes on', async () => {
    const c = await city('endedset');
    const [id, other] = [await c.set('Ending', 5), await c.set('Going on', 5)];
    await c.signUp(id, 'Léa', 'family@example.ca');
    await c.signUp(id, 'Léa', 'stranger@example.net');
    const endsOn = async (day: string) => {
      await owner.lessonClass.update({ where: { id }, data: { endsOn: new Date(day) } });
      await owner.guardianRequest.updateMany({ where: { classId: id }, data: { holdUntil: new Date(new Date(day).getTime() + 86_400_000) } });
    };
    // Its last day: still listed, and the request still holds its spot.
    await endsOn(inDays(0));
    expect(await c.spots(id)).toBe(3);
    // The day after, the hold is over: nothing shows the spot coming back.
    await endsOn(inDays(-1));
    expect((await c.listed()).map((s) => s.id)).toEqual([other]);
    const late = await c.signUp(id, 'Nobody', 'stranger2@example.net');
    expect(late.status).toBe(409);
    expect(late.body.code).toBe('REGISTRATION_CLOSED');
  });

  it('an approved request frees the spot it held: the child has one, not two', async () => {
    const c = await city('approvedreq');
    const id = await c.set('Five', 5);
    await c.signUp(id, 'Léa', 'family@example.ca');
    await c.signUp(id, 'Léa', 'parent2@example.net');
    expect(await c.spots(id)).toBe(3);
    const [r] = await c.requests();
    expect((await c.staffPost(`/api/guardian-requests/${r!.id}/approve`)).body).toMatchObject({ promoted: null, heldByRequest: null });
    expect(await c.spots(id)).toBe(4);
  });

  it('the family approving moves the next in line in, and member services are told who to call', async () => {
    const c = await city('approvedline');
    const id = await c.set('Two', 2);
    await c.atDesk(id, await c.onFile('Léa', 'family@example.ca'));
    await c.signUp(id, 'Léa', 'parent2@example.net');
    expect((await c.signUp(id, 'Later', 'later@example.org')).body.status).toBe('WAITLISTED');
    // The family's answer never names another family.
    expect((await c.familyAnswers('family@example.ca', true)).body).toEqual({ ok: true });
    const later = await owner.lessonEnrollment.findFirstOrThrow({ where: { classId: id, swimmerName: 'Later Tremblay' } });
    expect(later).toMatchObject({ status: 'ENROLLED', active: true });
    expect(await c.spots(id)).toBe(0);
    expect(await owner.notification.findMany({ where: { tenantId: c.tenantId, type: 'waitlist_promoted' }, select: { userId: true, params: true, link: true } })).toEqual([{ userId: c.deskId, params: { name: 'Later Tremblay', set: 'Two' }, link: `/members?id=${later.householdId}` }]);
  });

  it('a spot staff gave away at the desk isn’t given again when the request holding it is decided', async () => {
    const c = await city('deskspot');
    const id = await c.set('Two', 2);
    await c.signUp(id, 'Léa', 'family@example.ca');
    await c.signUp(id, 'Léa', 'stranger@example.net');
    await c.signUp(id, 'Later', 'later@example.org');
    await owner.lessonEnrollment.create({ data: { tenantId: c.tenantId, classId: id, swimmerName: 'Desk Swimmer', status: 'ENROLLED', active: true } });
    const [r] = await c.requests();
    expect((await c.staffPost(`/api/guardian-requests/${r!.id}/reject`)).body).toMatchObject({ promoted: null, heldByRequest: null });
    expect(await owner.lessonEnrollment.count({ where: { classId: id, status: 'ENROLLED' } })).toBe(2);
  });

  // ------------------------------------------------------------ Third review of #171
  it('two parents signing up a child at the same moment: one registration and one request', async () => {
    const c = await city('racetwins');
    const id = await c.set('Ten', 10);
    for (const child of ['Léa', 'Noé', 'Zoé', 'Mia']) {
      const both = await Promise.all([c.signUp(id, child, 'parent1@example.ca'), c.signUp(id, child, 'parent2@example.net')]);
      expect(both.map((r) => [r.status, r.body.status])).toEqual([[201, 'ENROLLED'], [201, 'ENROLLED']]);
    }
    expect(await owner.lessonEnrollment.count({ where: { classId: id } })).toBe(4);
    expect(await owner.guardianRequest.count({ where: { classId: id } })).toBe(4);
  });

  it('the last spot goes to one child, however many sign up at once, online or at the desk', async () => {
    const c = await city('racelast');
    for (const n of [1, 2, 3]) {
      const id = await c.set(`One ${n}`, 1);
      const walkIn = await c.onFile(`Desk${n}`);
      const all = await Promise.all([c.signUp(id, 'Léa', 'a@example.ca'), c.signUp(id, 'Noé', 'b@example.ca'), c.atDesk(id, walkIn)]);
      expect(all.map((r) => r.status)).toEqual([201, 201, 201]);
      expect(all.map((r) => r.body.status as string).sort()).toEqual(['ENROLLED', 'WAITLISTED', 'WAITLISTED']);
    }
  });

  it('a sign-up waits for a cancellation in progress, so nobody is waitlisted beside a free spot', async () => {
    const c = await city('racecancel');
    const walkIn = await c.onFile('Desk');
    for (const join of [(id: string) => c.signUp(id, 'Later', 'later@example.org'), (id: string) => c.atDesk(id, walkIn)]) {
      const id = await c.set('One', 1);
      await c.signUp(id, 'Léa', 'family@example.ca');
      let joined!: Promise<request.Response>;
      await owner.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "LessonClass" WHERE "id" = ${id}::uuid FOR NO KEY UPDATE`;
        await tx.lessonEnrollment.updateMany({ where: { classId: id }, data: { status: 'CANCELLED', active: false } });
        joined = join(id).then((r) => r);
        void joined.catch(() => undefined);
        await new Promise((done) => setTimeout(done, 600));
      });
      expect((await joined).body.status).toBe('ENROLLED');
    }
  });

  it('once the family cancels, the spot the request holds is the child’s: member services give it by approving, the family can’t decide any more', async () => {
    const c = await city('approvecancelled');
    for (const [name, decision] of [['One', 'approve'], ['Other', 'reject']] as const) {
      const id = await c.set(name, 1);
      const parent = `parent-${decision}@example.net`;
      const child = await c.onFile('Léa', 'family@example.ca');
      await c.atDesk(id, child);
      await c.signUp(id, 'Léa', parent);
      await c.signUp(id, 'Later', 'later@example.org');
      expect((await c.cancel(id, 'Léa', false)).body).toMatchObject({ promoted: null, heldByRequest: { participant: 'Léa Tremblay' } });
      const [r] = await c.requests();
      expect(r).toMatchObject({ email: parent, registrationCancelled: true, familyChecked: true, familyAsked: false, holdsSpot: true });
      // The family's link neither shows who asked nor decides, yes or no.
      expect(await c.openLink(await c.linkSentTo('family@example.ca'))).toEqual([409, 409]);
      for (const yes of [true, false]) expect((await c.familyAnswers('family@example.ca', yes)).body.code).toBe('REGISTRATION_CANCELLED');
      expect(await c.statuses(id)).toEqual({ Léa: 'CANCELLED', Later: 'WAITLISTED' });
      expect(await c.mail(parent)).toEqual(['signup_confirmation']);
      const decided = await c.staffPost(`/api/guardian-requests/${r!.id}/${decision}`);
      expect(decided.status).toBe(200);
      expect(await c.spots(id)).toBe(0);
      const active = await owner.lessonEnrollment.findMany({ where: { classId: id, status: 'ENROLLED' } });
      expect(active).toHaveLength(1);
      if (decision === 'reject') {
        // Rejecting still gives the spot to the next in line.
        expect(decided.body).toMatchObject({ promoted: { swimmerName: 'Later Tremblay' }, registered: null });
        expect(await owner.member.count({ where: { tenantId: c.tenantId, email: parent } })).toBe(0);
        continue;
      }
      // Registered on the family's own file, which member services made, under the reference the parent was given.
      expect(decided.body).toMatchObject({ promoted: null, heldByRequest: null, registered: { swimmerName: 'Léa Tremblay', status: 'ENROLLED' } });
      const given = await owner.emailOutbox.findMany({ where: { tenantId: c.tenantId, toEmail: parent }, orderBy: { createdAt: 'asc' } });
      expect(given.map((m) => m.template)).toEqual(['signup_confirmation', 'signup_guardian_approved']);
      expect(active[0]).toMatchObject({ memberId: child, householdId: r!.householdId, reference: (given[0]!.params as { reference: string }).reference, priceCents: 9500 });
      expect(given[1]!.params).toMatchObject({ status: 'ENROLLED', already: false, owed: '$95.00', reference: active[0]!.reference });
      expect(await owner.lessonEnrollment.count({ where: { classId: id, swimmerName: 'Later Tremblay', status: 'WAITLISTED' } })).toBe(1);
      expect(await owner.member.count({ where: { householdId: r!.householdId, email: parent, role: 'GUARDIAN' } })).toBe(1);
      expect((await owner.guardianRequest.findUniqueOrThrow({ where: { id: r!.id } })).familyDetails).toBeNull();
    }
  });

  it('a child given the held spot never lands in a file nobody checked: the parent who asked gets their own', async () => {
    const c = await city('heldnewfile');
    const id = await c.set('One', 1);
    await c.signUp(id, 'Léa', 'stranger@example.net');
    await c.signUp(id, 'Léa', 'parent@example.ca');
    await c.signUp(id, 'Later', 'later@example.org');
    const theirs = await owner.lessonEnrollment.findFirstOrThrow({ where: { classId: id, swimmerName: 'Léa Tremblay' } });
    await c.cancel(id, 'Léa');
    const [r] = await c.requests();
    expect(r).toMatchObject({ registrationCancelled: true, familyChecked: false });
    expect((await c.staffPost(`/api/guardian-requests/${r!.id}/approve`)).body).toMatchObject({ registered: { swimmerName: 'Léa Tremblay', status: 'ENROLLED' } });
    const e = await owner.lessonEnrollment.findFirstOrThrow({ where: { classId: id, status: 'ENROLLED' } });
    expect(e.householdId).not.toBe(theirs.householdId);
    expect(await owner.household.findUniqueOrThrow({ where: { id: e.householdId! }, include: { members: { orderBy: { role: 'asc' } } } })).toMatchObject({ source: 'ONLINE', emergencyName: 'Luc Tremblay', emergencyPhone: '250-555-0123', members: [{ role: 'GUARDIAN', email: 'parent@example.ca' }, { role: 'CHILD', firstName: 'Léa', lastName: 'Tremblay' }] });
    expect(await owner.member.count({ where: { householdId: theirs.householdId! } })).toBe(2);
    expect(await c.mail('stranger@example.net')).toEqual(['signup_confirmation']);
    // Member services see the payment still to take.
    expect((await c.staffGet('/api/online-registrations')).body).toContainEqual(expect.objectContaining({ id: e.id, paid: false, reference: e.reference }));
    expect(await c.spots(id)).toBe(0);
  });

  it('a request still waiting in line gives the child its place in line, ahead of whoever came later', async () => {
    const c = await city('heldinline');
    const id = await c.set('One', 1);
    await c.signUp(id, 'First', 'first@example.org');
    const child = await c.onFile('Léa', 'family@example.ca');
    await c.atDesk(id, child);
    await c.signUp(id, 'Léa', 'parent2@example.net');
    await c.signUp(id, 'Later', 'later@example.org');
    await c.cancel(id, 'Léa', false);
    const [r] = await c.requests();
    expect((await c.staffPost(`/api/guardian-requests/${r!.id}/approve`)).body).toMatchObject({ promoted: null, registered: { status: 'WAITLISTED' } });
    expect((await c.cancel(id, 'First')).body).toMatchObject({ promoted: { swimmerName: 'Léa Tremblay' } });
    // The same when the family registers again itself, behind Later: approving gives the child the request's place.
    const two = await c.set('Two', 1);
    await c.signUp(two, 'First', 'first@example.org');
    await c.atDesk(two, child);
    await c.signUp(two, 'Léa', 'parent3@example.net');
    await c.signUp(two, 'Later', 'later@example.org');
    await c.cancel(two, 'Léa', false);
    expect((await c.atDesk(two, child)).body.status).toBe('WAITLISTED');
    const [again] = await c.requests();
    await c.staffPost(`/api/guardian-requests/${again!.id}/approve`);
    expect((await c.cancel(two, 'First')).body).toMatchObject({ promoted: { swimmerName: 'Léa Tremblay' } });
  });

  it('a family that registers again behind the request still gets the held spot, with one registration, even all at once', async () => {
    const c = await city('heldagain');
    const id = await c.set('One', 1);
    const child = await c.onFile('Léa', 'family@example.ca');
    await c.atDesk(id, child);
    await c.signUp(id, 'Léa', 'parent2@example.net');
    await c.signUp(id, 'Later', 'later@example.org');
    await c.cancel(id, 'Léa', false);
    expect((await c.atDesk(id, child)).body.status).toBe('WAITLISTED');
    const [r] = await c.requests();
    expect((await c.staffPost(`/api/guardian-requests/${r!.id}/approve`)).body).toMatchObject({ promoted: null, registered: { swimmerName: 'Léa Tremblay', status: 'ENROLLED' } });
    const active = () => owner.lessonEnrollment.findMany({ where: { classId: id, status: { not: 'CANCELLED' } }, select: { swimmerName: true, status: true }, orderBy: { createdAt: 'asc' } });
    expect(await active()).toEqual([{ swimmerName: 'Later Tremblay', status: 'WAITLISTED' }, { swimmerName: 'Léa Tremblay', status: 'ENROLLED' }]);
    // Two requests approved and the family registering again, at the same moment.
    const five = await c.set('Five', 5);
    await c.atDesk(five, child);
    await c.signUp(five, 'Léa', 'parent3@example.net');
    await c.signUp(five, 'Léa', 'parent4@example.net');
    await c.cancel(five, 'Léa', false);
    const [x, y] = await c.requests();
    const all = await Promise.all([c.staffPost(`/api/guardian-requests/${x!.id}/approve`), c.atDesk(five, child), c.staffPost(`/api/guardian-requests/${y!.id}/approve`)]);
    expect([all[0].status, all[2].status]).toEqual([200, 200]);
    expect(await owner.lessonEnrollment.count({ where: { classId: five, status: { not: 'CANCELLED' } } })).toBe(1);
    expect(await c.spots(five)).toBe(4);
  });

  it('a stranger’s second try reads the same after the family’s registration is cancelled', async () => {
    const c = await city('cancelledretry');
    const [hit, miss] = [await c.set('Hit', 5), await c.set('Miss', 5)];
    const seen = async (id: string, child: string, email: string) => {
      const before = (await c.spots(id))!;
      const r = await c.signUp(id, child, email);
      return { code: r.status, status: r.body.status, keys: Object.keys(r.body).sort(), mail: await c.mail(email), spotsTaken: before - (await c.spots(id))! };
    };
    await c.signUp(hit, 'Léa', 'family@example.ca');
    await c.signUp(miss, 'Léa', 'family@example.ca');
    expect(await seen(hit, 'Léa', 'stranger@example.net')).toEqual(await seen(miss, 'Nobody', 'stranger2@example.net'));
    await c.cancel(hit, 'Léa');
    await c.cancel(miss, 'Léa');
    const again = await seen(hit, 'Léa', 'stranger@example.net');
    expect(again).toEqual(await seen(miss, 'Nobody', 'stranger2@example.net'));
    expect(again).toMatchObject({ mail: ['signup_confirmation', 'signup_already_registered'], spotsTaken: 0 });
    // Once member services remove the request, its hold is over: a parent who asks again can sign the child up.
    const [r] = await c.requests();
    await c.staffPost(`/api/guardian-requests/${r!.id}/reject`);
    expect(await seen(hit, 'Léa', 'stranger@example.net')).toMatchObject({ mail: ['signup_confirmation', 'signup_already_registered', 'signup_confirmation'], spotsTaken: 1 });
  });

  it('a walk-in can’t take a spot a request holds, ahead of a family already waiting', async () => {
    const c = await city('deskline');
    const id = await c.set('One', 1);
    await c.signUp(id, 'Léa', 'family@example.ca');
    await c.signUp(id, 'Léa', 'stranger@example.net');
    await c.signUp(id, 'Later', 'later@example.org');
    await c.cancel(id, 'Léa');
    // Staff see why the set is full with nobody registered.
    const offer = ((await c.staffGet('/api/offerings')).body as Array<{ sets: Array<{ id: string }> }>).flatMap((x) => x.sets).find((s) => s.id === id);
    expect(offer).toMatchObject({ enrolled: 0, held: 1, waitlisted: 1, spotsLeft: 0 });
    expect((await c.atDesk(id, await c.onFile('Walkin'))).body.status).toBe('WAITLISTED');
    const [r] = await c.requests();
    expect((await c.staffPost(`/api/guardian-requests/${r!.id}/reject`)).body).toMatchObject({ promoted: { swimmerName: 'Later Tremblay' } });
    expect(await c.statuses(id)).toEqual({ Léa: 'CANCELLED', Later: 'ENROLLED', Walkin: 'WAITLISTED' });
  });

  it('an instructor’s class list can’t take a held spot either, nor the last spot twice', async () => {
    const c = await city('classlist');
    const plan = await c.planner();
    const id = await c.set('Two', 2);
    await c.signUp(id, 'Léa', 'family@example.ca');
    await c.signUp(id, 'Léa', 'stranger@example.net');
    const add = (to: string, swimmerName: string) => plan.post(`/api/lessons/classes/${to}/enrollments`, { swimmerName });
    expect((await add(id, 'Class Kid')).body.code).toBe('CLASS_FULL');
    const other = await c.set('One', 1);
    expect((await Promise.all(['Kid A', 'Kid B', 'Kid C'].map((n) => add(other, n)))).map((r) => r.status).sort()).toEqual([201, 409, 409]);
  });

  it('a child registered at the desk is never registered twice, online or from another family’s file', async () => {
    const c = await city('deskchild');
    const id = await c.set('Five', 5);
    expect((await c.atDesk(id, await c.onFile('Léa'))).body.status).toBe('ENROLLED');
    expect((await c.signUp(id, 'Léa', 'parent2@example.net')).body.status).toBe('ENROLLED');
    expect(await c.requests()).toEqual([expect.objectContaining({ email: 'parent2@example.net' })]);
    expect(await c.mail('walkin@example.ca')).toEqual(['signup_guardian_request']);
    const other = await c.atDesk(id, await c.onFile('Léa'));
    expect([other.status, other.body.code]).toEqual([409, 'ALREADY_REGISTERED']);
    expect(await owner.lessonEnrollment.count({ where: { classId: id } })).toBe(1);
  });

  it('changing a set’s size or dates counts held spots, moves the line in first and keeps the holds', async () => {
    const c = await city('resize');
    const plan = await c.planner();
    const id = await c.set('Two', 2);
    const change = (b: object) => plan.patch(`/api/campaigns/${c.campaignId}/sets/${id}`, b);
    await c.signUp(id, 'Léa', 'family@example.ca');
    await c.signUp(id, 'Léa', 'stranger@example.net');
    await c.signUp(id, 'Early', 'early@example.org');
    await c.signUp(id, 'Later', 'later@example.org');
    expect((await change({ capacity: 1 })).body.code).toBe('BELOW_ENROLLED');
    // One more spot goes to whoever waited first, not to the next to sign up; member services are told.
    expect((await change({ capacity: 3 })).status).toBe(200);
    expect(await c.statuses(id)).toEqual({ Léa: 'ENROLLED', Early: 'ENROLLED', Later: 'WAITLISTED' });
    expect(await c.spots(id)).toBe(0);
    expect(await owner.notification.findMany({ where: { tenantId: c.tenantId, userId: c.deskId, type: 'waitlist_promoted' }, select: { params: true } })).toEqual([{ params: { name: 'Early Tremblay', set: 'Two' } }]);
    // With nobody registered the dates can change: the request holds its spot to the new last day.
    for (const child of ['Léa', 'Early', 'Later']) await c.cancel(id, child);
    expect((await change({ endsOn: inDays(70) })).status).toBe(200);
    expect((await owner.guardianRequest.findFirstOrThrow({ where: { classId: id } })).holdUntil.toISOString().slice(0, 10)).toBe(inDays(71));
  });

  // ------------------------------------------------------------ Fourth review of #171
  it('a stranger who signed the child up first never learns who the parent is, whatever staff do with that file', async () => {
    const c = await city('strangerfirst');
    const [id, other] = [await c.set('Five', 5), await c.set('Other', 5)];
    await c.signUp(id, 'Léa', 'stranger@example.net');
    const theirs = await owner.lessonEnrollment.findFirstOrThrow({ where: { classId: id } });
    expect((await c.signUp(id, 'Léa', 'parent1@example.ca')).body.status).toBe('ENROLLED');
    // Staff see the first registration for what it is: made online, by someone nobody has checked.
    expect(await c.requests()).toEqual([expect.objectContaining({ email: 'parent1@example.ca', familyChecked: false, familyAsked: false, family: ['Sam Roy'], householdId: theirs.householdId })]);
    // Taking their payment, editing their file or registering them for more doesn't check who they are.
    expect((await c.staffPost(`/api/online-registrations/${theirs.id}/pay`, { paymentMethod: 'CASH' })).status).toBe(200);
    expect((await c.staffPatch(`/api/households/${theirs.householdId}`, { address: '1 Lake Rd' })).status).toBe(200);
    expect((await c.staffPatch(`/api/households/${theirs.householdId}/members/${theirs.memberId}`, { safetyNote: 'None' })).status).toBe(200);
    expect((await c.atDesk(other, theirs.memberId!)).status).toBe(201);
    await c.signUp(id, 'Léa', 'parent2@example.ca');
    await c.signUp(other, 'Léa', 'parent2@example.ca');
    expect(await c.mail('stranger@example.net')).toEqual(['signup_confirmation']);
    expect(await owner.emailOutbox.count({ where: { tenantId: c.tenantId, template: 'signup_guardian_request' } })).toBe(0);
    // Nor by a link sent before this rule.
    const token = 'sent-before-the-rule-0000000000';
    const r = await owner.guardianRequest.findFirstOrThrow({ where: { classId: id, email: 'parent1@example.ca' } });
    await owner.guardianRequest.update({ where: { id: r.id }, data: { tokenHash: createHash('sha256').update(token).digest('hex') } });
    expect(await c.openLink(token)).toEqual([404, 404]);
    await owner.guardianRequest.update({ where: { id: r.id }, data: { familyAsked: true } });
    expect(await c.openLink(token)).toEqual([404, 404]);
    // Staff adding the parent to that file tells the stranger nothing either, now or later.
    expect((await c.staffPost(`/api/guardian-requests/${r.id}/approve`)).status).toBe(200);
    await c.signUp(id, 'Léa', 'parent3@example.ca');
    expect(await c.mail('stranger@example.net')).toEqual(['signup_confirmation']);
    expect(await c.mail('parent1@example.ca')).toEqual(['signup_confirmation', 'signup_guardian_approved']);
  });

  it('a family’s link stops working when the family may no longer be asked: the file’s status or an address on it changed', async () => {
    const c = await city('linkstatus');
    const id = await c.set('Five', 5);
    await c.atDesk(id, await c.onFile('Léa', 'family@example.ca'));
    await c.signUp(id, 'Léa', 'parent2@example.net');
    const link = await c.linkSentTo('family@example.ca');
    const [r] = await c.requests();
    expect(r).toMatchObject({ familyChecked: true, familyAsked: true });
    await owner.household.update({ where: { id: r!.householdId }, data: { source: 'ONLINE' } });
    expect(await c.openLink(link)).toEqual([404, 404]);
    await owner.household.update({ where: { id: r!.householdId }, data: { source: 'STAFF' } });
    const ada = await owner.member.findFirstOrThrow({ where: { householdId: r!.householdId, role: 'GUARDIAN' } });
    // Another detail, or the same address, leaves the link alone.
    await c.staffPatch(`/api/households/${r!.householdId}/members/${ada.id}`, { phone: '250-555-0102', email: 'Family@example.ca' });
    expect((await c.requests())[0]).toMatchObject({ familyAsked: true });
    await c.staffPatch(`/api/households/${r!.householdId}/members/${ada.id}`, { email: 'new@example.ca' });
    expect(await c.openLink(link)).toEqual([404, 404]);
    expect((await c.requests())[0]).toMatchObject({ familyAsked: false, familyChecked: true });
    expect(await owner.member.count({ where: { householdId: r!.householdId } })).toBe(2);
  });

  it('once member services reject a request, the same address can ask again, as after a cancelled registration', async () => {
    const c = await city('rejectedretry');
    const [hit, miss] = [await c.set('Hit', 5), await c.set('Miss', 5)];
    await c.signUp(hit, 'Léa', 'family@example.ca');
    await c.signUp(miss, 'Léa', 'family@example.ca');
    await c.signUp(hit, 'Léa', 'stranger@example.net');
    await c.signUp(miss, 'Nobody', 'stranger2@example.net');
    await c.staffPost(`/api/guardian-requests/${(await c.requests())[0]!.id}/reject`);
    await c.cancel(miss, 'Nobody');
    expect([await c.spots(hit), await c.spots(miss)]).toEqual([4, 4]);
    await c.signUp(hit, 'Léa', 'stranger@example.net');
    await c.signUp(miss, 'Nobody', 'stranger2@example.net');
    expect([await c.spots(hit), await c.spots(miss)]).toEqual([3, 3]);
    expect(await c.mail('stranger@example.net')).toEqual(['signup_confirmation', 'signup_confirmation']);
    expect(await c.mail('stranger2@example.net')).toEqual(['signup_confirmation', 'signup_confirmation']);
    expect(await c.requests()).toHaveLength(1);
    expect(await owner.lessonEnrollment.count({ where: { classId: hit } })).toBe(1);
  });

  it('a corrected name, an accent or a missing birth date never makes a second registration', async () => {
    const c = await city('twofiles');
    const noAges = async (name: string) => {
      const id = await c.set(name, 5);
      await owner.lessonClass.update({ where: { id }, data: { minAgeMonths: null, maxAgeMonths: null } });
      return id;
    };
    // Registered under a misspelling, then corrected on the family's file.
    const id = await c.set('Corrected', 5);
    const child = await c.onFile('Lia', 'family@example.ca');
    await c.atDesk(id, child);
    const { householdId } = await owner.member.findUniqueOrThrow({ where: { id: child } });
    await c.staffPatch(`/api/households/${householdId}/members/${child}`, { firstName: 'Léa' });
    for (const [n, typed] of ['Léa', 'lea', 'Lia'].entries()) await c.signUp(id, typed, `parent${n}@example.net`);
    expect((await c.atDesk(id, await c.onFile('Léa'))).body.code).toBe('ALREADY_REGISTERED');
    expect(await owner.lessonEnrollment.count({ where: { classId: id } })).toBe(1);
    expect(await c.requests()).toHaveLength(3);
    // No birth date on the registered child's file, or on the second one: the desk asks for it.
    const none = await noAges('No birth date');
    const first = await c.onFile('Noé', 'noe-family@example.ca', null);
    await c.atDesk(none, first);
    const second = await c.onFile('Noé');
    expect([(await c.atDesk(none, second)).body.code, (await c.atDesk(none, await c.onFile('Noé', 'third@example.ca', null))).body.code]).toEqual(['SAME_NAME_NO_BIRTH_DATE', 'SAME_NAME_NO_BIRTH_DATE']);
    // Online it's a request; the family isn't told, as this may be another child's parent.
    await c.signUp(none, 'Noé', 'parent2@example.net');
    expect(await owner.lessonEnrollment.count({ where: { classId: none } })).toBe(1);
    expect(await c.mail('noe-family@example.ca')).toEqual([]);
    expect((await c.requests()).find((r) => r.email === 'parent2@example.net')).toMatchObject({ familyChecked: true, familyAsked: false, birthDateMissing: true, nameDiffers: false });
    // With a birth date that shows another child, both are registered.
    const noe = await owner.member.findUniqueOrThrow({ where: { id: first } });
    await c.staffPatch(`/api/households/${noe.householdId}/members/${first}`, { dateOfBirth: yearsAgo(7) });
    expect((await c.atDesk(none, second)).status).toBe(201);
  });

  it('a second parent can be approved after the family cancels and registers again, on the file the child is registered from', async () => {
    const c = await city('registeredagain');
    const id = await c.set('Five', 5);
    const child = await c.onFile('Léa', 'family@example.ca');
    await c.atDesk(id, child);
    await c.signUp(id, 'Léa', 'parent2@example.net');
    await c.cancel(id, 'Léa', false);
    expect((await c.requests())[0]).toMatchObject({ registrationCancelled: true });
    expect((await c.atDesk(id, child)).body.status).toBe('ENROLLED');
    expect(await c.spots(id)).toBe(3);
    const [r] = await c.requests();
    expect(r).toMatchObject({ registrationCancelled: false, familyChecked: true, familyAsked: true });
    expect((await c.staffPost(`/api/guardian-requests/${r!.id}/approve`)).status).toBe(200);
    expect(await c.spots(id)).toBe(4);
    expect(await owner.member.count({ where: { householdId: r!.householdId, email: 'parent2@example.net' } })).toBe(1);
    // Registered since from another file, by someone nobody checked: staff see that, and the first
    // family's link can't add anyone to it.
    await c.cancel(id, 'Léa', false);
    const two = await c.set('Two', 5);
    await c.atDesk(two, child);
    await c.signUp(two, 'Léa', 'parent3@example.net');
    await c.cancel(two, 'Léa', false);
    await c.signUp(two, 'Léa', 'stranger@example.org');
    const [moved] = await c.requests();
    expect(moved).toMatchObject({ email: 'parent3@example.net', registrationCancelled: false, familyChecked: false, familyAsked: false });
    expect(moved!.householdId).not.toBe(r!.householdId);
    expect((await c.familyAnswers('family@example.ca', true)).body.code).toBe('REGISTRATION_CANCELLED');
    expect(await c.mail('stranger@example.org')).toEqual(['signup_confirmation']);
  });

  it('a birth date added or corrected on file that shows another child: the request’s child gets the held place on a file of their own', async () => {
    const c = await city('otherbirthdate');
    for (const [i, before] of [null, yearsAgo(4.5)].entries()) {
      const id = await c.set(`Two ${i}`, 2);
      const [family, parent] = [`family${i}@example.ca`, `parent${i}@example.net`];
      const child = await c.onFile('Léa', family, before);
      expect((await c.staffPost('/api/registrations', { setId: id, memberId: child, paymentMethod: 'DEBIT', ageOverride: 'Checked by phone' })).status).toBe(201);
      expect((await c.signUp(id, 'Léa', parent)).body.status).toBe('ENROLLED');
      expect((await c.signUp(id, 'Later', 'later@example.org')).body.status).toBe('WAITLISTED');
      // Staff see the birth date that was typed, to compare; then find out the registered child has another one.
      expect((await c.requests())[0]).toMatchObject({ birthDate: yearsAgo(4.5), differentChild: false, registrationCancelled: false, birthDateMissing: !before });
      const { householdId } = await owner.member.findUniqueOrThrow({ where: { id: child } });
      await c.staffPatch(`/api/households/${householdId}/members/${child}`, { dateOfBirth: yearsAgo(5) });
      const [r] = await c.requests();
      expect(r).toMatchObject({ email: parent, birthDate: yearsAgo(4.5), differentChild: true, registrationCancelled: false, familyAsked: false, birthDateMissing: false });
      // A family asked before the correction no longer sees who this is, nor decides.
      if (before) expect(await c.openLink(await c.linkSentTo(family))).toEqual([409, 409]);
      expect((await c.staffPost(`/api/guardian-requests/${r!.id}/approve`)).body).toMatchObject({ promoted: null, heldByRequest: null, registered: { swimmerName: 'Léa Tremblay', status: 'ENROLLED' } });
      const both = await owner.lessonEnrollment.findMany({ where: { classId: id, status: 'ENROLLED' }, orderBy: { createdAt: 'asc' } });
      expect(both.map((e) => e.swimmerName)).toEqual(['Léa Tremblay', 'Léa Tremblay']);
      expect(both[1]!.householdId).not.toBe(householdId);
      // Nobody joined the first family, and the next in line still waits.
      expect(await owner.member.count({ where: { householdId } })).toBe(2);
      expect((await owner.member.findMany({ where: { householdId: both[1]!.householdId! }, orderBy: { role: 'asc' } })).map((m) => [m.role, m.email, m.dateOfBirth?.toISOString().slice(0, 10)])).toEqual([['GUARDIAN', parent, undefined], ['CHILD', null, yearsAgo(4.5)]]);
      expect((await c.statuses(id)).Later).toBe('WAITLISTED');
      expect((await owner.emailOutbox.findFirstOrThrow({ where: { tenantId: c.tenantId, toEmail: parent, template: 'signup_guardian_approved' } })).params).toMatchObject({ already: false, status: 'ENROLLED', owed: '$95.00', reference: both[1]!.reference });
      // The first child's second parent signs up next: the person approved above hears nothing of it.
      await owner.lessonClass.update({ where: { id }, data: { minAgeMonths: null, maxAgeMonths: null } });
      await call5(c, id, `real${i}@example.net`);
      expect(await c.mail(parent)).toEqual(['signup_confirmation', 'signup_guardian_approved']);
    }
  });
  /** A sign-up for the child born five years ago. */
  const call5 = async (c: { asked: (b: object) => request.Test }, id: string, email: string) => {
    const r = await c.asked(form({ setId: id, guardian: { firstName: 'Ann', lastName: 'Roy', email, phone: '250-555-0100' }, participant: { firstName: 'Léa', lastName: 'Tremblay', dateOfBirth: yearsAgo(5) } }));
    expect(r.status).toBe(201);
  };

  it('a request made under a name corrected since follows a registration made under the corrected one', async () => {
    const c = await city('correctedsince');
    const id = await c.set('Five', 5);
    const child = await c.onFile('Lia', 'family@example.ca');
    await c.atDesk(id, child);
    await c.signUp(id, 'Lia', 'parent2@example.net');
    const { householdId } = await owner.member.findUniqueOrThrow({ where: { id: child } });
    await c.staffPatch(`/api/households/${householdId}/members/${child}`, { firstName: 'Léa' });
    await c.cancel(id, 'Lia', false);
    await c.signUp(id, 'Léa', 'other@example.org');
    const now = await owner.lessonEnrollment.findFirstOrThrow({ where: { classId: id, status: 'ENROLLED' } });
    const [r] = await c.requests();
    expect(r).toMatchObject({ email: 'parent2@example.net', registrationCancelled: false, householdId: now.householdId });
    expect((await c.staffPost(`/api/guardian-requests/${r!.id}/approve`)).body).toMatchObject({ registered: null });
    expect((await owner.lessonEnrollment.findMany({ where: { classId: id, status: { not: 'CANCELLED' } } })).map((e) => e.id)).toEqual([now.id]);
  });

  it('the approval email and the notice to staff say what is true after the decision: in line, to pay, or paid', async () => {
    const c = await city('approvedtext');
    const child = await c.onFile('Léa', 'family@example.ca');
    const told = async (email: string) => renderEmail('signup_guardian_approved', 'en-CA', (await owner.emailOutbox.findFirstOrThrow({ where: { tenantId: c.tenantId, toEmail: email, template: 'signup_guardian_approved' } })).params as Record<string, unknown>).text;
    const notices = () => owner.notification.findMany({ where: { tenantId: c.tenantId, type: 'waitlist_promoted' }, select: { userId: true, params: true, link: true } });
    // Paid at the desk.
    const paid = await c.set('Paid', 5);
    await c.atDesk(paid, child);
    await c.signUp(paid, 'Léa', 'paid@example.net');
    await c.familyAnswers('family@example.ca', true);
    expect(await told('paid@example.net')).toContain('registered in Paid. Léa Tremblay was already registered, so there is no second registration. Nothing more is owed.');
    expect(await notices()).toEqual([]);
    // The family cancelled, registered again behind the request, and approves by the link: off the waitlist, to pay.
    const again = await c.set('Again', 1);
    await c.atDesk(again, child);
    await c.signUp(again, 'Léa', 'again@example.net');
    await c.cancel(again, 'Léa', false);
    expect((await c.atDesk(again, child)).body.status).toBe('WAITLISTED');
    expect((await c.familyAnswers('family@example.ca', true)).body).toEqual({ ok: true });
    expect((await c.statuses(again)).Léa).toBe('ENROLLED');
    expect(await told('again@example.net')).toMatch(/registered in Again\..* Still to pay: \$95\.00\./);
    const { householdId } = await owner.member.findUniqueOrThrow({ where: { id: child } });
    expect(await notices()).toEqual([{ userId: c.deskId, params: { name: 'Léa Tremblay', set: 'Again' }, link: `/members?id=${householdId}` }]);
    // Registered online and not paid yet.
    const online = await c.set('Online', 5);
    await c.signUp(online, 'Léa', 'first@example.net');
    await c.signUp(online, 'Léa', 'unpaid@example.net');
    await c.staffPost(`/api/guardian-requests/${(await c.requests())[0]!.id}/approve`);
    expect(await told('unpaid@example.net')).toContain('Still to pay: $95.00.');
    // Both in line for a full set.
    const full = await c.set('Full', 1);
    await c.signUp(full, 'First', 'first@example.org');
    await c.atDesk(full, child);
    await c.signUp(full, 'Léa', 'waiting@example.net');
    await c.staffPost(`/api/guardian-requests/${(await c.requests())[0]!.id}/approve`);
    expect((await c.statuses(full)).Léa).toBe('WAITLISTED');
    expect(await told('waiting@example.net')).toContain('on the waitlist for Full.');
    expect(await told('waiting@example.net')).not.toContain('registered in');
    expect(await notices()).toHaveLength(1);
  });

  it('staff see the child on file beside what was typed: the dates to compare when they differ', async () => {
    const c = await city('comparedates');
    const id = await c.set('Five', 5);
    const child = await c.onFile('Lia', 'family@example.ca');
    await c.atDesk(id, child);
    await c.signUp(id, 'Lia', 'parent2@example.net');
    const { householdId } = await owner.member.findUniqueOrThrow({ where: { id: child } });
    await c.staffPatch(`/api/households/${householdId}/members/${child}`, { firstName: 'Léa', dateOfBirth: yearsAgo(5) });
    expect((await c.requests())[0]).toMatchObject({ differentChild: true, typedName: 'Lia Tremblay', birthDate: yearsAgo(4.5), onFile: { name: 'Léa Tremblay', birthDate: yearsAgo(5) } });
    // The date on file was the wrong one: corrected, the request is for the child on file again.
    await c.staffPatch(`/api/households/${householdId}/members/${child}`, { dateOfBirth: yearsAgo(4.5) });
    const [r] = await c.requests();
    expect(r).toMatchObject({ differentChild: false, nameDiffers: true, onFile: { name: 'Léa Tremblay', birthDate: yearsAgo(4.5) } });
    expect((await c.staffPost(`/api/guardian-requests/${r!.id}/approve`)).body).toMatchObject({ registered: null });
    expect(await owner.lessonEnrollment.count({ where: { classId: id } })).toBe(1);
  });

  it('an approved parent sending the same form again never registers the child twice, whatever staff correct since, until the registration is gone', async () => {
    const c = await city('approvedagain');
    const id = await c.set('Five', 5);
    await owner.lessonClass.update({ where: { id }, data: { minAgeMonths: null, maxAgeMonths: null } });
    const child = await c.onFile('Léa', 'family@example.ca', null);
    await c.atDesk(id, child);
    await c.signUp(id, 'Léa', 'parent2@example.net');
    expect((await c.staffPost(`/api/guardian-requests/${(await c.requests())[0]!.id}/approve`)).status).toBe(200);
    const { householdId } = await owner.member.findUniqueOrThrow({ where: { id: child } });
    await c.staffPatch(`/api/households/${householdId}/members/${child}`, { dateOfBirth: yearsAgo(5) });
    const standing = () => owner.lessonEnrollment.count({ where: { classId: id, status: { not: 'CANCELLED' } } });
    await c.signUp(id, 'lea', 'parent2@example.net');
    expect(await standing()).toBe(1);
    expect(await c.mail('parent2@example.net')).toEqual(['signup_confirmation', 'signup_guardian_approved', 'signup_already_registered']);
    // Still so a month later, while the program runs: the approved request is kept until it is over.
    await owner.guardianRequest.updateMany({ where: { classId: id }, data: { holdUntil: new Date(Date.now() - 40 * 86_400_000) } });
    await withTenant(c.tenantId, (tx) => applyRetention(tx), { prisma: appDb });
    await c.signUp(id, 'Léa', 'parent2@example.net');
    expect(await standing()).toBe(1);
    // The family cancels and registers the child again: the same child still.
    await c.cancel(id, 'Léa', false);
    await c.atDesk(id, child);
    await c.signUp(id, 'Léa', 'parent2@example.net');
    expect(await standing()).toBe(1);
    // Another child of theirs, or this one once nothing is registered, is a sign-up like any other.
    await c.signUp(id, 'Mia', 'parent2@example.net');
    expect(await standing()).toBe(2);
    await c.cancel(id, 'Léa', false);
    await c.signUp(id, 'Léa', 'parent2@example.net');
    expect(await c.statuses(id)).toEqual({ Léa: 'ENROLLED', Mia: 'ENROLLED' });
    // Over for more than a month, the approved request is gone too.
    await owner.lessonClass.update({ where: { id }, data: { endsOn: new Date(inDays(-40)) } });
    await withTenant(c.tenantId, (tx) => applyRetention(tx), { prisma: appDb });
    expect(await owner.guardianRequest.count({ where: { classId: id } })).toBe(0);
  });

  it('a namesake approved by mistake and taken off the file asks again, and is registered as another child', async () => {
    const c = await city('namesake');
    const id = await c.set('Five', 5);
    await owner.lessonClass.update({ where: { id }, data: { minAgeMonths: null, maxAgeMonths: null } });
    const child = await c.onFile('Léa', 'family@example.ca', null);
    await c.atDesk(id, child);
    await c.signUp(id, 'Léa', 'namesake@example.net');
    await c.staffPost(`/api/guardian-requests/${(await c.requests())[0]!.id}/approve`);
    const { householdId } = await owner.member.findUniqueOrThrow({ where: { id: child } });
    await c.staffPatch(`/api/households/${householdId}/members/${child}`, { dateOfBirth: yearsAgo(5) });
    const joined = await owner.member.findFirstOrThrow({ where: { householdId, email: 'namesake@example.net' } });
    await c.staffPatch(`/api/households/${householdId}/members/${joined.id}`, { email: null });
    await c.signUp(id, 'Léa', 'namesake@example.net');
    expect(await c.mail('namesake@example.net')).toEqual(['signup_confirmation', 'signup_guardian_approved', 'signup_confirmation']);
    // The first family isn't asked: nothing shows it is their child.
    expect(await c.mail('family@example.ca')).toEqual([]);
    const [r] = await c.requests();
    expect(r).toMatchObject({ differentChild: true, familyAsked: false, registrationCancelled: false });
    expect((await c.staffPost(`/api/guardian-requests/${r!.id}/approve`)).body.registered).toMatchObject({ status: 'ENROLLED' });
    expect(await owner.lessonEnrollment.count({ where: { classId: id, status: 'ENROLLED' } })).toBe(2);
    await c.signUp(id, 'Léa', 'namesake@example.net');
    expect(await owner.lessonEnrollment.count({ where: { classId: id, status: 'ENROLLED' } })).toBe(2);
  });

  it('staff are told when the first registration is cancelled, though the birth dates differ: approving gives the child the held place', async () => {
    const c = await city('cancelleddates');
    const id = await c.set('Two', 2);
    const child = await c.onFile('Léa', 'family@example.ca');
    await c.atDesk(id, child);
    await c.signUp(id, 'Léa', 'parent2@example.net');
    await c.signUp(id, 'Later', 'later@example.org');
    const { householdId } = await owner.member.findUniqueOrThrow({ where: { id: child } });
    await c.staffPatch(`/api/households/${householdId}/members/${child}`, { dateOfBirth: yearsAgo(5) });
    expect((await c.requests())[0]).toMatchObject({ differentChild: true, registrationCancelled: false });
    await c.cancel(id, 'Léa', false);
    const [r] = await c.requests();
    expect(r).toMatchObject({ differentChild: true, registrationCancelled: true });
    expect((await c.staffPost(`/api/guardian-requests/${r!.id}/approve`)).body.registered).toMatchObject({ swimmerName: 'Léa Tremblay', status: 'ENROLLED' });
  });

  it('two parents’ requests for one child under two spellings, on a file that turns out to be another child’s, make one registration', async () => {
    const c = await city('twospellings');
    const id = await c.set('Six', 6);
    const child = await c.onFile('Lia', 'family@example.ca');
    await c.atDesk(id, child);
    await c.signUp(id, 'Lia', 'parent1@example.net');
    const { householdId } = await owner.member.findUniqueOrThrow({ where: { id: child } });
    await c.staffPatch(`/api/households/${householdId}/members/${child}`, { firstName: 'Léa' });
    await c.signUp(id, 'Léa', 'parent2@example.net');
    await c.staffPatch(`/api/households/${householdId}/members/${child}`, { dateOfBirth: yearsAgo(5) });
    // One with no birth date on file, under the first file's name, isn't taken for this child.
    const unknown = await c.onFile('Lia', 'third@example.ca', null);
    const other = await owner.lessonEnrollment.create({ data: { tenantId: c.tenantId, classId: id, memberId: unknown, householdId: (await owner.member.findUniqueOrThrow({ where: { id: unknown } })).householdId, swimmerName: 'Lia Tremblay' } });
    const second = async () => (await c.requests()).find((r) => r.email === 'parent2@example.net')!;
    expect(await second()).toMatchObject({ differentChild: true });
    await owner.lessonEnrollment.delete({ where: { id: other.id } });
    const approve = async (email: string) => (await c.staffPost(`/api/guardian-requests/${(await c.requests()).find((r) => r.email === email)!.id}/approve`)).body;
    expect(await approve('parent1@example.net')).toMatchObject({ registered: { swimmerName: 'Lia Tremblay' } });
    // Staff see it is the child just registered, under the other spelling, before adding the second parent.
    expect(await second()).toMatchObject({ differentChild: false, participant: 'Lia Tremblay', typedName: 'Léa Tremblay', nameDiffers: true });
    expect(await approve('parent2@example.net')).toMatchObject({ registered: null });
    const all = await owner.lessonEnrollment.findMany({ where: { classId: id, status: { not: 'CANCELLED' } }, orderBy: { createdAt: 'asc' } });
    expect(all).toHaveLength(2);
    expect(await owner.member.count({ where: { householdId: all[1]!.householdId!, role: 'GUARDIAN', email: { in: ['parent1@example.net', 'parent2@example.net'] } } })).toBe(2);
    expect(await owner.member.count({ where: { householdId } })).toBe(2);
  });

  it('the same sign-up sent again after staff correct its file is a repeat, not a second registration', async () => {
    const c = await city('correctedfile');
    const id = await c.set('Five', 5);
    await c.signUp(id, 'Léa', 'parent@example.ca');
    const { householdId, memberId } = await owner.lessonEnrollment.findFirstOrThrow({ where: { classId: id } });
    await c.staffPatch(`/api/households/${householdId}/members/${memberId}`, { firstName: 'Lia', dateOfBirth: yearsAgo(5) });
    await c.signUp(id, 'Léa', 'parent@example.ca');
    expect(await c.mail('parent@example.ca')).toEqual(['signup_confirmation', 'signup_already_registered']);
    expect(await owner.lessonEnrollment.count({ where: { classId: id } })).toBe(1);
    // Cancelled, it isn't a repeat any more.
    await c.cancel(id, 'Léa');
    await c.signUp(id, 'Léa', 'parent@example.ca');
    expect(await owner.lessonEnrollment.count({ where: { classId: id, status: 'ENROLLED' } })).toBe(1);
  });
});

describe('front-desk staff may pass the waitlist or use a held spot, on purpose and with a reason (the owner’s decision, 22 December 2026)', () => {
  const REASON = 'Moved here from a cancelled class';
  type Plan = { takes: { id: string; requester: string; phone: string; participant: string; own: boolean; childHasSpot: boolean } | null; ahead: Array<{ name: string; requester: string | null; own: boolean }>; seen: string };
  /** A city, with the ways to look before passing the line, to pass it, and to count the spots taken. */
  const deskCity = async (sub: string) => {
    const c = await city(sub);
    const idOf = async (set: string, child: string) => (await owner.lessonEnrollment.findFirstOrThrow({ where: { classId: set, swimmerName: `${child} Tremblay`, status: { not: 'CANCELLED' } }, orderBy: { createdAt: 'desc' } })).id;
    const look = async (set: string, child: string) => c.staffGet(`/api/registrations/${await idOf(set, child)}/pass-line`);
    const pass = async (set: string, child: string, body?: object) => c.staffPost(`/api/registrations/${await idOf(set, child)}/pass-line`, body ?? { reason: REASON, seen: ((await look(set, child)).body as Plan).seen });
    const taken = async (set: string) => (await owner.lessonEnrollment.count({ where: { classId: set, status: 'ENROLLED' } })) + (await owner.guardianRequest.count({ where: { classId: set, holdsSpot: true, holdUntil: { gt: new Date() } } }));
    return { ...c, idOf, look, pass, taken };
  };

  it('takes the spot a request holds, ahead of the line: never by default, never above the set’s size, on record; the request keeps its place and staff see who to call', async () => {
    const c = await deskCity('passheld');
    const id = await c.set('Two', 2);
    await c.atDesk(id, await c.onFile('Léa', 'family@example.ca'));
    await c.signUp(id, 'Léa', 'parent2@example.net');
    await c.signUp(id, 'Later', 'later@example.org');
    const walkIn = await c.onFile('Walkin');
    // Today's answer first, whatever is sent along.
    expect((await c.staffPost('/api/registrations', { setId: id, memberId: walkIn, paymentMethod: 'DEBIT', reason: REASON, passLine: true })).body.status).toBe('WAITLISTED');
    const r = await owner.guardianRequest.findFirstOrThrow({ where: { classId: id } });
    expect((await c.look(id, 'Walkin')).body).toEqual({ free: false, takes: { id: r.id, requester: 'Sam Roy', phone: '250-555-0100', participant: 'Léa Tremblay', own: false, childHasSpot: true }, ahead: [{ name: 'Later Tremblay', requester: null, own: false }], seen: expect.any(String) });
    const { seen } = (await c.look(id, 'Walkin')).body as Plan;
    // Without a reason, or without what staff were shown, nothing happens.
    for (const body of [{ seen }, { seen, reason: '  ' }, { reason: REASON }]) expect((await c.pass(id, 'Walkin', body)).status).toBe(400);
    for (const other of ['', seen.replace(/^./, (x) => (x === '0' ? '1' : '0'))]) expect((await c.pass(id, 'Walkin', { reason: REASON, seen: other })).body.code).toBe('LINE_CHANGED');
    expect(await c.statuses(id)).toEqual({ Léa: 'ENROLLED', Later: 'WAITLISTED', Walkin: 'WAITLISTED' });

    expect((await c.pass(id, 'Walkin')).body).toEqual({ status: 'ENROLLED' });
    expect(await c.statuses(id)).toEqual({ Léa: 'ENROLLED', Later: 'WAITLISTED', Walkin: 'ENROLLED' });
    expect([await c.taken(id), await c.spots(id)]).toEqual([2, 0]);
    const log = await owner.auditLog.findMany({ where: { tenantId: c.tenantId, action: 'registration.pass_line' } });
    expect(log.map((x) => [x.actorId, x.entityId, x.after])).toEqual([[c.deskId, await c.idOf(id, 'Walkin'), { setId: id, reason: REASON, status: 'ENROLLED', spotOfRequest: r.id, sameChild: false, passed: [{ registration: await c.idOf(id, 'Later') }] }]]);
    // Nobody is emailed: the person told they were registered comes first on member services' list, above newer requests.
    expect(await c.mail('parent2@example.net')).toEqual(['signup_confirmation']);
    await c.signUp(id, 'Léa', 'newer@example.net');
    expect((await c.requests()).map((x) => [x.email, x.holdsSpot, !!x.spotTakenAt, x.childStatus])).toEqual([['parent2@example.net', false, true, 'ENROLLED'], ['newer@example.net', false, false, 'ENROLLED']]);
    // Paid like anyone who gets a spot from the waitlist.
    expect((await c.staffPost(`/api/online-registrations/${await c.idOf(id, 'Walkin')}/pay`, { paymentMethod: 'DEBIT' })).status).toBe(200);
    // The request kept its place: it was made before the family still waiting, so it goes first, and nobody has to call any more.
    expect((await c.cancel(id, 'Walkin', false)).body).toMatchObject({ promoted: null, heldByRequest: { id: r.id } });
    expect((await c.requests()).find((x) => x.email === 'parent2@example.net')).toMatchObject({ holdsSpot: true, spotTakenAt: null });
  });

  it('with no held spot, nobody loses one: the child goes first in line and gets the next free spot', async () => {
    const c = await deskCity('passline');
    const id = await c.set('One', 1);
    await c.signUp(id, 'First', 'first@example.org');
    await c.signUp(id, 'Second', 'second@example.org');
    await c.signUp(id, 'First', 'parent2@example.net'); // a request, waiting
    await c.atDesk(id, await c.onFile('Third', 'third@example.ca'));
    await c.atDesk(id, await c.onFile('Fourth', 'fourth@example.ca'));
    expect((await c.look(id, 'Third')).body).toEqual({ free: false, takes: null, ahead: [{ name: 'Second Tremblay', requester: null, own: false }, { name: 'First Tremblay', requester: 'Sam Roy', own: false }], seen: expect.any(String) });
    expect((await c.pass(id, 'Third')).body).toEqual({ status: 'WAITLISTED' });
    expect((await c.statuses(id)).First).toBe('ENROLLED');
    // Again changes nothing; someone put ahead later goes before them.
    expect((await c.pass(id, 'Third')).body.code).toBe('ALREADY_FIRST');
    expect((await c.look(id, 'Fourth')).body.ahead[0]).toEqual({ name: 'Third Tremblay', requester: null, own: false });
    expect((await c.pass(id, 'Fourth')).body).toEqual({ status: 'WAITLISTED' });
    expect(((await c.staffGet(`/api/registrations?setId=${id}`)).body as Array<{ swimmerName: string }>).map((x) => x.swimmerName.split(' ')[0])).toEqual(['First', 'Fourth', 'Third', 'Second']);
    expect((await c.cancel(id, 'First')).body.promoted).toMatchObject({ swimmerName: 'Fourth Tremblay' });
    expect((await c.cancel(id, 'Fourth')).body.promoted).toMatchObject({ swimmerName: 'Third Tremblay' });
    expect((await c.cancel(id, 'Third')).body.promoted).toMatchObject({ swimmerName: 'Second Tremblay' });
  });

  it('of several held spots, one whose child has a spot of their own goes before one that is a child’s only place', async () => {
    const c = await deskCity('passwhich');
    const id = await c.set('Four', 4);
    await c.atDesk(id, await c.onFile('Léa', 'family@example.ca'));
    await c.signUp(id, 'Léa', 'spare@example.net');
    await c.atDesk(id, await c.onFile('Mia', 'other@example.ca'));
    await c.signUp(id, 'Mia', 'only@example.net');
    await c.cancel(id, 'Mia', false);
    await c.signUp(id, 'Fill', 'fill@example.org');
    await c.atDesk(id, await c.onFile('Walkin'));
    await c.atDesk(id, await c.onFile('Walkin2', 'walkin2@example.ca'));
    expect((await c.look(id, 'Walkin')).body.takes).toMatchObject({ participant: 'Léa Tremblay', childHasSpot: true });
    expect((await c.pass(id, 'Walkin')).body.status).toBe('ENROLLED');
    // Next, the only place of a child whose family cancelled: staff are told so before and after.
    expect((await c.look(id, 'Walkin2')).body.takes).toMatchObject({ participant: 'Mia Tremblay', childHasSpot: false, own: false });
    expect((await c.pass(id, 'Walkin2')).body.status).toBe('ENROLLED');
    expect((await c.requests()).filter((r) => r.spotTakenAt).map((r) => [r.email, r.childStatus])).toEqual([['only@example.net', null], ['spare@example.net', 'ENROLLED']]);
    expect(await c.taken(id)).toBe(4);
    // Approved, that child is on the waitlist in the place the request kept.
    const mia = (await c.requests()).find((r) => r.email === 'only@example.net')!;
    expect((await c.staffPost(`/api/guardian-requests/${mia.id}/approve`)).body.registered).toMatchObject({ status: 'WAITLISTED' });
  });

  it('a child whose birth date shows they aren’t the one the family refused for gets the spot that request held (review of #171)', async () => {
    const c = await deskCity('passrefused');
    const id = await c.set('Two', 2);
    const child = await c.onFile('Léa', 'family@example.ca');
    await c.atDesk(id, child);
    await c.signUp(id, 'Léa', 'parent2@example.net');
    await c.signUp(id, 'Later', 'later@example.org');
    expect((await c.familyAnswers('family@example.ca', false)).status).toBe(200);
    const { householdId } = await owner.member.findUniqueOrThrow({ where: { id: child } });
    await c.staffPatch(`/api/households/${householdId}/members/${child}`, { dateOfBirth: yearsAgo(5) });
    expect((await c.requests())[0]).toMatchObject({ familyRefused: true, differentChild: true, childStatus: null });
    // As the list says: registered at the desk, which joins the waitlist; then ahead of the line, into their own request's spot.
    expect((await c.atDesk(id, await c.onFile('Léa', 'parent2@example.net'))).body.status).toBe('WAITLISTED');
    const [r] = await c.requests();
    expect(r).toMatchObject({ familyRefused: true, differentChild: false, childStatus: 'WAITLISTED' });
    expect((await c.look(id, 'Léa')).body.takes).toMatchObject({ id: r!.id, own: true });
    expect((await c.pass(id, 'Léa')).body.status).toBe('ENROLLED');
    // What the parent was told is true again, so there is nobody to call; removing the request gives nothing away.
    expect((await c.requests())[0]).toMatchObject({ id: r!.id, spotTakenAt: null, childStatus: 'ENROLLED' });
    expect((await c.staffPost(`/api/guardian-requests/${r!.id}/reject`)).body).toMatchObject({ promoted: null, heldByRequest: null });
    expect(await owner.lessonEnrollment.count({ where: { classId: id, swimmerName: 'Léa Tremblay', status: 'ENROLLED' } })).toBe(2);
    expect((await c.statuses(id)).Later).toBe('WAITLISTED');
  });

  it.each(['a sibling', 'the same child, whose family cancelled'])('as the list says, a child registered at the desk first gets the spot their own request holds, before others waiting: %s', async (who) => {
    const c = await deskCity(who === 'a sibling' ? 'passsibling' : 'passcancelled');
    const id = await c.set('Three', 3);
    await c.atDesk(id, await c.onFile('Mia', 'mia@example.ca'));
    const child = await c.onFile('Lia', 'family@example.ca');
    await c.atDesk(id, child);
    if (who === 'a sibling') {
      // The first file's name is corrected after the request: is this request for them, or a sibling?
      await c.signUp(id, 'Lia', 'parent2@example.net');
      const { householdId } = await owner.member.findUniqueOrThrow({ where: { id: child } });
      await c.staffPatch(`/api/households/${householdId}/members/${child}`, { firstName: 'Léa' });
      await owner.lessonEnrollment.updateMany({ where: { classId: id, memberId: child }, data: { swimmerName: 'Léa Tremblay' } });
      expect((await c.requests())[0]).toMatchObject({ nameDiffers: true, holdsSpot: true });
      await owner.lessonClass.update({ where: { id }, data: { maxSwimmers: 4 } });
      await c.signUp(id, 'Mia', 'newer@example.net'); // a newer request, holding a spot too
    } else {
      await c.signUp(id, 'Lia', 'parent2@example.net');
      expect((await c.familyAnswers('family@example.ca', false)).status).toBe(200);
      await c.cancel(id, 'Lia', false);
      await c.signUp(id, 'Fill', 'fill@example.org');
      expect((await c.requests())[0]).toMatchObject({ familyRefused: true, registrationCancelled: true, holdsSpot: true });
    }
    for (const n of ['Later', 'Last']) await c.signUp(id, n, `${n.toLowerCase()}@example.org`);
    expect((await c.atDesk(id, who === 'a sibling' ? await c.onFile('Lia', 'parent2@example.net') : child)).body.status).toBe('WAITLISTED');
    const r = (await c.requests()).find((x) => x.email === 'parent2@example.net')!;
    expect((await c.look(id, 'Lia')).body.takes).toMatchObject({ id: r.id, own: true });
    expect((await c.pass(id, 'Lia')).body.status).toBe('ENROLLED');
    // Then the request is removed: nobody to call, and nothing goes to the line.
    expect((await c.requests()).filter((x) => x.spotTakenAt)).toEqual([]);
    expect((await c.staffPost(`/api/guardian-requests/${r.id}/reject`)).body).toMatchObject({ promoted: null, heldByRequest: null });
    expect(await c.statuses(id)).toMatchObject({ Lia: 'ENROLLED', Later: 'WAITLISTED', Last: 'WAITLISTED' });
  });

  it('with no birth date on file, a request isn’t taken for the same child’s: its person is called', async () => {
    const c = await deskCity('passunsure');
    const id = await c.set('One', 1);
    await owner.lessonClass.update({ where: { id }, data: { minAgeMonths: null, maxAgeMonths: null } });
    const child = await c.onFile('Léa', 'family@example.ca', null);
    await c.atDesk(id, child);
    expect((await c.signUp(id, 'Léa', 'parent2@example.net')).body.status).toBe('WAITLISTED');
    await c.cancel(id, 'Léa', false); // the request gets the spot
    expect((await c.atDesk(id, child)).body.status).toBe('WAITLISTED');
    expect((await c.look(id, 'Léa')).body.takes).toMatchObject({ own: false, childHasSpot: false });
    expect((await c.pass(id, 'Léa')).body.status).toBe('ENROLLED');
    expect((await c.requests())[0]).toMatchObject({ spotTakenAt: expect.any(String) });
  });

  it('only from the waitlist, of a set still running, for a child with no other registration in it, by staff who register at the desk', async () => {
    const c = await deskCity('passrefusals');
    const id = await c.set('One', 1);
    await c.signUp(id, 'First', 'first@example.org');
    const lia = await c.onFile('Lia', 'family@example.ca');
    await c.atDesk(id, lia);
    const body = { reason: REASON, seen: '' };
    expect([(await c.look(id, 'First')).body.code, (await c.pass(id, 'First', body)).body.code]).toEqual(['NOT_WAITING', 'NOT_WAITING']);
    expect((await c.staffPost(`/api/registrations/${crypto.randomUUID()}/pass-line`, body)).status).toBe(404);
    // Someone who plans programs, without member services: not theirs to do, as for registering.
    const planner = await c.planner();
    const [asPlanner, registering] = [await planner.post(`/api/registrations/${await c.idOf(id, 'Lia')}/pass-line`, body), await planner.post('/api/registrations', { setId: id, memberId: lia, paymentMethod: 'DEBIT' })];
    expect(asPlanner.status).toBe(registering.status);
    expect(asPlanner.status).toBeGreaterThanOrEqual(403);
    // Corrected since: the child is already registered under the right name.
    const { householdId } = await owner.member.findUniqueOrThrow({ where: { id: lia } });
    await c.staffPatch(`/api/households/${householdId}/members/${lia}`, { firstName: 'First' });
    expect((await c.pass(id, 'Lia', body)).body.code).toBe('ALREADY_REGISTERED');
    await c.staffPatch(`/api/households/${householdId}/members/${lia}`, { firstName: 'Lia' });
    await owner.lessonClass.update({ where: { id }, data: { endsOn: new Date(inDays(-1)) } });
    expect((await c.pass(id, 'Lia', body)).body.code).toBe('REGISTRATION_CLOSED');
  });

  it('two desks passing the line at once for one held spot: one gets it, the other is told the line changed', async () => {
    const c = await deskCity('passrace');
    const id = await c.set('Two', 2);
    await c.atDesk(id, await c.onFile('Léa', 'family@example.ca'));
    await c.signUp(id, 'Léa', 'parent2@example.net');
    for (const n of [1, 2]) await c.atDesk(id, await c.onFile(`W${n}`, `w${n}@example.ca`));
    const seen = await Promise.all([1, 2].map(async (n) => ((await c.look(id, `W${n}`)).body as Plan).seen));
    const done = await Promise.all([1, 2].map((n) => c.pass(id, `W${n}`, { reason: REASON, seen: seen[n - 1] })));
    expect(done.map((r) => r.body.status ?? r.body.code).sort()).toEqual(['ENROLLED', 'LINE_CHANGED']);
    expect(await c.taken(id)).toBe(2);
  });

  it('a request for the same child that waits before them counts as ahead: passed, the child gets the next spot, not the request', async () => {
    const c = await deskCity('passownahead');
    const id = await c.set('One', 1);
    await c.signUp(id, 'First', 'first@example.org');
    const child = await c.onFile('Léa', 'family@example.ca');
    await c.atDesk(id, child);
    await c.signUp(id, 'Léa', 'parent2@example.net');
    await c.cancel(id, 'Léa', false);
    await c.atDesk(id, child); // registered again, now after the request
    expect((await c.look(id, 'Léa')).body).toMatchObject({ free: false, takes: null, ahead: [{ name: 'Léa Tremblay', requester: 'Sam Roy', own: true }] });
    expect((await c.pass(id, 'Léa')).body.status).toBe('WAITLISTED');
    expect((await c.pass(id, 'Léa')).body.code).toBe('ALREADY_FIRST');
    expect((await c.cancel(id, 'First', false)).body).toMatchObject({ promoted: { swimmerName: 'Léa Tremblay' }, heldByRequest: null });
  });

  it('what staff confirm is what they were shown: once someone else is passed, or the spot is the child’s only one, they look again', async () => {
    const c = await deskCity('passseen');
    const seen = async (set: string, child: string) => ((await c.look(set, child)).body as Plan).seen;
    // No held spot: another desk puts someone first between the look and the confirmation.
    const one = await c.set('One', 1);
    await c.signUp(one, 'First', 'first@example.org');
    for (const n of ['A', 'B', 'C']) await c.atDesk(one, await c.onFile(n, `${n.toLowerCase()}@example.ca`));
    const before = await seen(one, 'B');
    await c.pass(one, 'C');
    expect((await c.pass(one, 'B', { reason: REASON, seen: before })).body.code).toBe('LINE_CHANGED');
    expect(((await c.look(one, 'B')).body as Plan).ahead.map((x) => x.name)).toEqual(['C Tremblay', 'A Tremblay']);
    // The same request holds the spot, but its child's own registration was cancelled, and the spot went to someone else.
    const two = await c.set('Two', 2);
    await c.atDesk(two, await c.onFile('Léa', 'family@example.ca'));
    await c.signUp(two, 'Léa', 'parent2@example.net');
    for (const n of ['D', 'E', 'F']) await c.atDesk(two, await c.onFile(n, `${n.toLowerCase()}@example.ca`));
    const spare = (await c.look(two, 'E')).body as Plan;
    await c.cancel(two, 'Léa', false);
    const only = (await c.look(two, 'E')).body as Plan;
    expect([spare.takes!.childHasSpot, only.takes!.childHasSpot, only.takes!.id]).toEqual([true, false, spare.takes!.id]);
    expect((await c.pass(two, 'E', { reason: REASON, seen: spare.seen })).body.code).toBe('LINE_CHANGED');
    expect((await c.statuses(two)).E).toBe('WAITLISTED');
    expect((await c.pass(two, 'E', { reason: REASON, seen: only.seen })).body.status).toBe('ENROLLED');
  });
});

describe('what a form may hold is settled before the child is looked up (third review of #171)', () => {
  it('text is cleaned, dates must exist', () => {
    expect(formText(1, 5).parse(' L\ud800é\udc00a\u0000 ')).toBe('Léa');
    expect(formText(0, 9).parse('a\tb\r\nc 😀')).toBe('a b  c 😀');
    expect([formText(1, 5).safeParse('\ud800\u0000').success, formText(1, 5).safeParse('123456').success]).toEqual([false, false]);
    expect(['2020-02-29', '2020-02-31', '2021-02-29', '2020-13-01', '0000-01-01', '1899-12-31', '2020-1-1'].map((d) => birthDate.safeParse(d).success)).toEqual([true, false, false, false, false, false, false]);
  });

  it('should cleaning ever miss something, the database refuses it before the lookup, and what it accepts comes back whole', async () => {
    const tenantId = t.tenant.id;
    const stored = (x: object) => withTenant(tenantId, (tx) => asStored(tx, x));
    for (const bad of ['\u0000', '\ud800', 'a\udc00']) await expect(stored({ a: [{ b: bad }] })).rejects.toThrow();
    const fine = { a: 'Léa 😀 \u2028 "\\ \u0001', n: 1.5, t: true, l: [null, 'x'] };
    expect(await stored(fine)).toEqual(fine);
  });

  it('a registration and a request are stored in columns that take the same text', async () => {
    const tables = ['Household', 'Member', 'LessonEnrollment', 'GuardianRequest', 'EmailOutbox', 'AuditLog'];
    const names = tables.map((x) => `'${x}'`).join(',');
    // The only types there: text of any length, and types the form's own text never reaches unchecked.
    const cols = await owner.$queryRawUnsafe<Array<{ type: string; max: number | null }>>(`SELECT DISTINCT data_type AS type, character_maximum_length AS max FROM information_schema.columns WHERE table_schema = 'public' AND table_name IN (${names}) AND data_type NOT IN ('uuid', 'boolean', 'integer', 'date', 'timestamp with time zone', 'USER-DEFINED')`);
    expect(cols.map((x) => [x.type, x.max]).sort()).toEqual([['jsonb', null], ['text', null]]);
    // No rule or trigger refuses a value in one of them, and no unique index holds what was typed.
    expect(await owner.$queryRawUnsafe(`SELECT conname FROM pg_constraint WHERE contype = 'c' AND conrelid::regclass::text IN (${tables.map((x) => `'"${x}"'`).join(',')})`)).toEqual([]);
    expect(await owner.$queryRawUnsafe(`SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgrelid::regclass::text IN (${tables.slice(0, 5).map((x) => `'"${x}"'`).join(',')})`)).toEqual([]);
    const unique = await owner.$queryRawUnsafe<Array<{ indexname: string }>>(`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexdef LIKE 'CREATE UNIQUE%' AND indexname NOT LIKE '%_pkey' AND tablename IN (${names})`);
    expect(unique.map((x) => x.indexname).sort()).toEqual(['GuardianRequest_reference_key', 'GuardianRequest_tokenHash_key', 'LessonEnrollment_reference_key']);
  });
});

describe('bookings after they are made', () => {
  it('a service’s price, times and French text change, on record', async () => {
    expect((await staff(desk).patch(`/api/bookable-services/${serviceId}`, { closeMinute: 500 })).body.code).toBe('BAD_TIMES');
    expect((await staff(desk).patch(`/api/bookable-services/${serviceId}`, { priceCents: 17500, nameFr: 'Salle de fête', descriptionFr: 'Deux heures, jusqu’à 20 personnes.' })).status).toBe(200);
    expect((await staff(desk).get('/api/bookable-services')).body.find((v: { id: string }) => v.id === serviceId)).toMatchObject({ priceCents: 17500, nameFr: 'Salle de fête', descriptionFr: 'Deux heures, jusqu’à 20 personnes.' });
    const log = await owner.auditLog.findFirstOrThrow({ where: { tenantId: t.tenant.id, action: 'bookable_service.update', entityId: serviceId } });
    // The old value of each field sent, not only some (the French name was set by the booking test above).
    expect(log.before).toEqual({ priceCents: 15000, nameFr: 'Salle de fête', descriptionFr: null });
  });

  it('a French request gets its decision in French; a confirmed booking can be cancelled with a note, freeing the time', async () => {
    const day = inDays(12);
    const dow = new Date(`${day}T12:00:00Z`).getUTCDay();
    await staff(desk).patch(`/api/bookable-services/${serviceId}`, { daysOfWeek: [dow] });
    const r = await pub.post('/api/public/bookings', { serviceId, date: day, startMinute: 600, partySize: 8, locale: 'fr-CA', startedAt: Date.now() - 30_000, contact: { name: 'Zoé Roy', email: 'zoe@example.ca', phone: '250-555-0123' }, consents: { terms: true, privacy: true, adult: true } });
    expect(r.status).toBe(201);
    const booking = (await staff(desk).get('/api/bookings')).body.find((b: { reference: string }) => b.reference === r.body.reference);
    expect((await staff(desk).post(`/api/bookings/${booking.id}/decide`, { decision: 'CONFIRMED' })).status).toBe(200);
    const confirmed = await owner.emailOutbox.findFirstOrThrow({ where: { tenantId: t.tenant.id, template: 'booking_decided', toEmail: 'zoe@example.ca' } });
    expect(confirmed.locale).toBe('fr-CA');
    expect(confirmed.params).toMatchObject({ service: 'Salle de fête', decision: 'CONFIRMED' });
    expect((await pub.get(`/api/public/services/${serviceId}/slots?date=${day}`)).body.map((s: { startMinute: number }) => s.startMinute)).not.toContain(600);
    // A cancellation says why.
    expect((await staff(desk).post(`/api/bookings/${booking.id}/decide`, { decision: 'CANCELLED' })).body.code).toBe('NOTE_REQUIRED');
    expect((await staff(desk).post(`/api/bookings/${booking.id}/decide`, { decision: 'CANCELLED', note: 'Pool closed for repairs that day.' })).status).toBe(200);
    const cancelled = await owner.emailOutbox.findFirstOrThrow({ where: { tenantId: t.tenant.id, template: 'booking_decided', toEmail: 'zoe@example.ca' }, orderBy: { createdAt: 'desc' } });
    expect(cancelled.params).toMatchObject({ decision: 'CANCELLED', note: 'Pool closed for repairs that day.' });
    expect((await pub.get(`/api/public/services/${serviceId}/slots?date=${day}`)).body.map((s: { startMinute: number }) => s.startMinute)).toContain(600);
  });

  it('two staff deciding at once: one decision, one email; a booking that already happened can’t be cancelled', async () => {
    const day = inDays(14);
    const dow = new Date(`${day}T12:00:00Z`).getUTCDay();
    await staff(desk).patch(`/api/bookable-services/${serviceId}`, { daysOfWeek: [dow] });
    const r = await pub.post('/api/public/bookings', { serviceId, date: day, startMinute: 840, partySize: 5, startedAt: Date.now() - 30_000, contact: { name: 'Kim Park', email: 'kim@example.ca', phone: '250-555-0144' }, consents: { terms: true, privacy: true, adult: true } });
    const booking = (await staff(desk).get('/api/bookings')).body.find((b: { reference: string }) => b.reference === r.body.reference);
    const both = await Promise.all([
      staff(desk).post(`/api/bookings/${booking.id}/decide`, { decision: 'CONFIRMED' }),
      staff(desk).post(`/api/bookings/${booking.id}/decide`, { decision: 'DECLINED', note: 'Fully booked.' }),
    ]);
    expect(both.map((x) => x.status).sort()).toEqual([200, 409]);
    expect(await owner.emailOutbox.count({ where: { tenantId: t.tenant.id, template: 'booking_decided', toEmail: 'kim@example.ca' } })).toBe(1);
    // Over: no cancellation email for something that already happened.
    await owner.bookingRequest.update({ where: { id: booking.id }, data: { status: 'CONFIRMED', startsAt: new Date(Date.now() - 4 * 86_400_000), endsAt: new Date(Date.now() - 3 * 86_400_000) } });
    expect((await staff(desk).post(`/api/bookings/${booking.id}/decide`, { decision: 'CANCELLED', note: 'Too late' })).body.code).toBe('BOOKING_OVER');
  });

  it('a service taken offline leaves the public page', async () => {
    const offered = async () => ((await pub.get('/api/public/signup')).body.services as Array<{ id: string }>).map((v) => v.id);
    expect(await offered()).toContain(serviceId);
    expect((await staff(desk).patch(`/api/bookable-services/${serviceId}`, { active: false })).status).toBe(200);
    expect(await offered()).not.toContain(serviceId);
  });

  it('bookings made before the language was kept get the language of their request email', async () => {
    const day = inDays(20);
    const fr = await owner.bookingRequest.create({ data: { tenantId: t.tenant.id, serviceId, startsAt: new Date(`${day}T17:00:00Z`), endsAt: new Date(`${day}T19:00:00Z`), name: 'A', email: 'a@example.ca', phone: '250-555-0100', reference: 'B-OLDFR', locale: 'en-CA' } });
    const en = await owner.bookingRequest.create({ data: { tenantId: t.tenant.id, serviceId, startsAt: new Date(`${day}T17:00:00Z`), endsAt: new Date(`${day}T19:00:00Z`), name: 'B', email: 'b@example.ca', phone: '250-555-0101', reference: 'B-OLDEN', locale: 'en-CA' } });
    await owner.emailOutbox.create({ data: { tenantId: t.tenant.id, toEmail: 'a@example.ca', template: 'booking_received', locale: 'fr-CA', params: { reference: 'B-OLDFR' } } });
    await owner.emailOutbox.create({ data: { tenantId: t.tenant.id, toEmail: 'b@example.ca', template: 'booking_received', locale: 'en-CA', params: { reference: 'B-OLDEN' } } });
    const sql = readFileSync(join(__dirname, '../../prisma/migrations/20261124160000_booking_locale_backfill/migration.sql'), 'utf8');
    const backfill = sql.slice(sql.indexOf('UPDATE')).replace(/;\s*$/, '');
    await owner.$executeRawUnsafe(`${backfill} AND b."tenantId" = '${t.tenant.id}'::uuid`);
    expect((await owner.bookingRequest.findUniqueOrThrow({ where: { id: fr.id } })).locale).toBe('fr-CA');
    expect((await owner.bookingRequest.findUniqueOrThrow({ where: { id: en.id } })).locale).toBe('en-CA');
  });
});
