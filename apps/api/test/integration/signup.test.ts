import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { signAccessToken } from '../../src/auth/tokens.js';
import { withTenant } from '../../src/lib/db.js';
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
    expect((await pub2.post('/api/public/registrations', form({ setId: set2 }))).status).toBe(201);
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
    // The link works once; the spot stays held for its 14 days, as a registration's would.
    expect((await pub2.get(`/api/public/guardian-requests/${token}`)).status).toBe(404);
    expect(await spots()).toBe(before);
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
