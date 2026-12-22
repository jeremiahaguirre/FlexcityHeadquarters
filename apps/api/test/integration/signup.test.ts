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

describe('requests to add a guardian and the waitlist (second review of #171)', () => {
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
      onFile: async (child: string) => {
        const h = await staffPost('/api/households', { name: 'Tremblay', members: [{ role: 'GUARDIAN', firstName: 'Ada', lastName: 'Tremblay', phone: '250-555-0101', email: 'walkin@example.ca' }, { role: 'CHILD', firstName: child, lastName: 'Tremblay', dateOfBirth: yearsAgo(4.5) }] });
        return (await owner.member.findFirstOrThrow({ where: { householdId: h.body.id as string, role: 'CHILD' } })).id;
      },
      atDesk: (id: string, memberId: string) => staffPost('/api/registrations', { setId: id, memberId, paymentMethod: 'DEBIT' }),
      statuses: async (id: string) => Object.fromEntries((await owner.lessonEnrollment.findMany({ where: { classId: id }, orderBy: { createdAt: 'asc' } })).map((e) => [e.swimmerName.replace(' Tremblay', ''), e.status])),
      mail: async (email: string) => (await owner.emailOutbox.findMany({ where: { tenantId, toEmail: email }, orderBy: { createdAt: 'asc' } })).map((m) => m.template),
      set: async (name: string, maxSwimmers: number) =>
        (await owner.lessonClass.create({ data: { tenantId, campaignId: campaign.id, facilityId: c.facility.id, positionId: c.position.id, name, dayOfWeek: 6, daysOfWeek: [6], startMinute: 600, endMinute: 630, startsOn: new Date(inDays(-10)), endsOn: new Date(inDays(62)), maxSwimmers, minAgeMonths: 36, maxAgeMonths: 72, priceCents: 9500, published: true } })).id,
      spots: async (id: string) => (await listed()).find((s) => s.id === id)?.spotsLeft,
      signUp: (id: string, child: string, email: string) =>
        call(request(server).post('/api/public/registrations')).send(form({ setId: id, guardian: { firstName: 'Sam', lastName: 'Roy', email, phone: '250-555-0100' }, participant: { firstName: child, lastName: 'Tremblay', dateOfBirth: yearsAgo(4.5) } })),
      cancel: async (id: string, child: string) => {
        const e = await owner.lessonEnrollment.findFirstOrThrow({ where: { classId: id, swimmerName: `${child} Tremblay`, status: { not: 'CANCELLED' } } });
        return staffPost(`/api/registrations/${e.id}/cancel`, { refund: true, reason: 'Family moved away' });
      },
      requests: async () => (await call(request(server).get('/api/guardian-requests')).auth(token, { type: 'bearer' })).body as Array<{ id: string; email: string; familyRefused: boolean }>,
      familyAnswers: async (email: string, approve: boolean) => {
        const notice = await owner.emailOutbox.findFirstOrThrow({ where: { tenantId, toEmail: email, template: 'signup_guardian_request' }, orderBy: { createdAt: 'desc' } });
        const link = new URL(String((notice.params as { link: string }).link)).searchParams.get('token')!;
        return call(request(server).post(`/api/public/guardian-requests/${link}`)).send({ approve });
      },
    };
  };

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
    await c.signUp(id, 'Léa', 'family@example.ca');
    await c.signUp(id, 'Léa', 'stranger@example.net');
    expect((await c.familyAnswers('family@example.ca', false)).body).toEqual({ ok: true });
    expect((await c.cancel(id, 'Léa')).body).toMatchObject({ promoted: null, heldByRequest: { requester: 'Sam Roy' } });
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
    await c.signUp(id, 'Léa', 'family@example.ca');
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

  it('a request can’t be approved once the registration is cancelled: nobody is told the child is registered, and the spot stays', async () => {
    const c = await city('approvecancelled');
    const id = await c.set('One', 1);
    await c.signUp(id, 'Léa', 'family@example.ca');
    await c.signUp(id, 'Léa', 'parent2@example.net');
    await c.signUp(id, 'Later', 'later@example.org');
    expect((await c.cancel(id, 'Léa')).body).toMatchObject({ promoted: null, heldByRequest: { participant: 'Léa Tremblay' } });
    const [r] = (await c.requests()) as Array<{ id: string; registrationCancelled?: boolean }>;
    expect(r!.registrationCancelled).toBe(true);
    // Neither member services nor the family's link.
    for (const no of [await c.staffPost(`/api/guardian-requests/${r!.id}/approve`), await c.familyAnswers('family@example.ca', true)]) {
      expect([no.status, no.body.code]).toEqual([409, 'REGISTRATION_CANCELLED']);
    }
    expect(await c.statuses(id)).toEqual({ Léa: 'CANCELLED', Later: 'WAITLISTED' });
    expect(await c.spots(id)).toBe(0);
    expect(await c.mail('parent2@example.net')).toEqual(['signup_confirmation']);
    expect(await owner.member.count({ where: { tenantId: c.tenantId, email: 'parent2@example.net' } })).toBe(0);
    // Rejecting it still works, and the next in line gets the spot.
    expect((await c.staffPost(`/api/guardian-requests/${r!.id}/reject`)).body).toMatchObject({ promoted: { swimmerName: 'Later Tremblay' } });
    expect(await c.statuses(id)).toEqual({ Léa: 'CANCELLED', Later: 'ENROLLED' });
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
