/**
 * Member services: families on file, registering children (or adults) into
 * published lessons and swim club sets, memberships, drop-ins and passes.
 * Children's records hold only what's needed: name, birth date, a short safety
 * note for the instructor, and the guardians' contacts.
 */
import { createHash } from 'node:crypto';
import type { GuardianRequest, LessonClass, LessonEnrollment, Prisma } from '../generated/prisma/client.js';
import { Router } from 'express';
import { z } from 'zod';
import { authOf, holdsForWholeOrganization, requireFeature, requirePermission } from '../auth/middleware.js';
import { type Tx, audit, withTenant } from '../lib/db.js';
import { HttpError, conflict, notFound } from '../lib/errors.js';
import { assertMayTake, assertNotOwnSale } from '../services/programs/sales.js';
import { ageInMonths, fitsAge } from '../services/programs/levels.js';
import { LINE_ORDER, NOBODY, heldSpots, isFull, lineOf, lockSpots, nameKey, promoteNext, registrationsOf, spotsTaken } from '../services/programs/waitlist.js';
import { setView } from './programs.js';
import { subjectOf } from './signup.js';
import { h } from './context.js';
import { shiftInScope } from '../services/people/scope.js';

export const membersRouter = Router();
membersRouter.use(['/households', '/registrations', '/offerings', '/fees', '/sales'], requireFeature('registration'));
const uuid = z.string().uuid();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const iso = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
const today = () => new Date().toISOString().slice(0, 10);
const PAYMENT = z.enum(['CASH', 'DEBIT', 'CREDIT', 'ON_ACCOUNT', 'COMPLIMENTARY']);

const memberBody = z.object({
  role: z.enum(['GUARDIAN', 'CHILD', 'ADULT']),
  firstName: z.string().trim().min(1).max(60),
  lastName: z.string().trim().min(1).max(60),
  dateOfBirth: isoDate.nullable().optional(),
  email: z.string().email().max(160).nullable().optional(),
  phone: z.string().trim().max(30).nullable().optional(),
  safetyNote: z.string().trim().max(200).nullable().optional(),
  photoConsent: z.boolean().optional(),
});
const memberData = (b: Partial<z.infer<typeof memberBody>>) => ({ ...b, ...(b.dateOfBirth !== undefined ? { dateOfBirth: b.dateOfBirth ? new Date(b.dateOfBirth) : null } : {}), ...(b.email ? { email: b.email.toLowerCase() } : {}) });

// ----------------------------------------------------------------- Families
membersRouter.get(
  '/households',
  requirePermission('members.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const { q } = z.object({ q: z.string().trim().max(80).default('') }).parse(req.query);
    const out = await withTenant(a.tenantId, async (tx) => {
      const where: Prisma.HouseholdWhereInput = q
        ? { OR: [{ name: { contains: q, mode: 'insensitive' } }, { members: { some: { OR: [{ firstName: { contains: q, mode: 'insensitive' } }, { lastName: { contains: q, mode: 'insensitive' } }, { email: { contains: q, mode: 'insensitive' } }, { phone: { contains: q } }] } } }] }
        : {};
      const list = await tx.household.findMany({ where, include: { members: { orderBy: [{ role: 'asc' }, { firstName: 'asc' }] } }, orderBy: { name: 'asc' }, take: 50 });
      return list.map((h) => ({ id: h.id, name: h.name, members: h.members.map((m) => ({ id: m.id, role: m.role, name: `${m.firstName} ${m.lastName}`, ageMonths: m.dateOfBirth ? ageInMonths(iso(m.dateOfBirth)!, today()) : null, phone: m.phone })) }));
    });
    res.json(out);
  }),
);

membersRouter.post(
  '/households',
  requirePermission('members.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const b = z
      .object({
        name: z.string().trim().min(2).max(80),
        address: z.string().trim().max(200).nullable().optional(),
        emergencyName: z.string().trim().max(80).nullable().optional(),
        emergencyPhone: z.string().trim().max(30).nullable().optional(),
        members: z.array(memberBody).min(1).max(12),
      })
      .parse(req.body);
    if (!b.members.some((m) => m.role !== 'CHILD')) throw new HttpError(400, 'NEEDS_GUARDIAN', 'Add at least one parent, guardian or adult.');
    const hh = await withTenant(a.tenantId, async (tx) => {
      const created = await tx.household.create({ data: { tenantId: a.tenantId, name: b.name, address: b.address ?? null, emergencyName: b.emergencyName ?? null, emergencyPhone: b.emergencyPhone ?? null } });
      for (const m of b.members) await tx.member.create({ data: { ...memberData(m), role: m.role, firstName: m.firstName, lastName: m.lastName, tenantId: a.tenantId, householdId: created.id } });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'household.create', entity: 'Household', entityId: created.id });
      return created;
    });
    res.status(201).json({ id: hh.id });
  }),
);

const householdBody = z.object({
  name: z.string().trim().min(2).max(80),
  address: z.string().trim().max(200).nullable().optional(),
  emergencyName: z.string().trim().max(80).nullable().optional(),
  emergencyPhone: z.string().trim().max(30).nullable().optional(),
});

/** A family's own details: a new address or emergency contact, a corrected name. */
membersRouter.patch(
  '/households/:id',
  requirePermission('members.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const id = uuid.parse(req.params.id);
    const b = householdBody.partial().parse(req.body);
    await withTenant(a.tenantId, async (tx) => {
      const before = await tx.household.findUnique({ where: { id } });
      if (!before) throw notFound('Family');
      await tx.household.update({ where: { id }, data: b });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'household.update', entity: 'Household', entityId: id, before: { name: before.name, address: before.address, emergencyName: before.emergencyName, emergencyPhone: before.emergencyPhone }, after: b });
    });
    res.json({ ok: true });
  }),
);

membersRouter.get(
  '/households/:id',
  requirePermission('members.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const id = uuid.parse(req.params.id);
    const out = await withTenant(a.tenantId, async (tx) => {
      const hh = await tx.household.findUnique({ where: { id }, include: { members: { orderBy: [{ role: 'asc' }, { firstName: 'asc' }] } } });
      if (!hh) throw notFound('Family');
      // Children's details and health notes: every opening of a family's file is on record.
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'household.view', entity: 'Household', entityId: id });
      const [enrollments, sales, paid] = await Promise.all([
        tx.lessonEnrollment.findMany({ where: { householdId: id }, include: { lessonClass: true }, orderBy: { createdAt: 'desc' } }),
        tx.sale.findMany({ where: { householdId: id }, orderBy: { createdAt: 'desc' }, take: 100 }),
        tx.sale.findMany({ where: { householdId: id, enrollmentId: { not: null }, refundedAt: null }, select: { enrollmentId: true } }),
      ]);
      const paidFor = new Set(paid.map((s) => s.enrollmentId));
      // Attendance the instructors marked, per registration: a parent asking how many classes were missed.
      const marks = await tx.lessonAttendance.findMany({ where: { enrollmentId: { in: enrollments.map((e) => e.id) } }, select: { enrollmentId: true, sessionDate: true, status: true }, orderBy: { sessionDate: 'asc' } });
      const attendanceOf = (id: string) => {
        const mine = marks.filter((m) => m.enrollmentId === id);
        return { present: mine.filter((m) => m.status === 'PRESENT').length, absent: mine.filter((m) => m.status === 'ABSENT').length, excused: mine.filter((m) => m.status === 'EXCUSED').length, missed: mine.filter((m) => m.status === 'ABSENT').map((m) => iso(m.sessionDate)!) };
      };
      const t = today();
      return {
        ...hh,
        members: hh.members.map((m) => ({ ...m, dateOfBirth: iso(m.dateOfBirth), ageMonths: m.dateOfBirth ? ageInMonths(iso(m.dateOfBirth)!, t) : null })),
        enrollments: enrollments.map((e) => ({
          id: e.id,
          memberId: e.memberId,
          swimmerName: e.swimmerName,
          status: e.status,
          priceCents: e.priceCents,
          // A confirmed spot with no payment on file (moved off the waitlist, or signed up online): front desk takes it.
          paid: paidFor.has(e.id),
          attendance: attendanceOf(e.id),
          set: { id: e.lessonClass.id, name: e.lessonClass.name, startsOn: iso(e.lessonClass.startsOn), endsOn: iso(e.lessonClass.endsOn), daysOfWeek: e.lessonClass.daysOfWeek.length ? e.lessonClass.daysOfWeek : [e.lessonClass.dayOfWeek], startMinute: e.lessonClass.startMinute },
        })),
        sales: sales.map((s) => ({ ...s, validFrom: iso(s.validFrom), validTo: iso(s.validTo) })),
        // A household is a member while any membership sale covers today.
        memberUntil: sales.filter((s) => !s.refundedAt && s.feeId && s.validTo && iso(s.validTo)! >= t && s.description.startsWith('M:')).map((s) => iso(s.validTo)).sort().pop() ?? null,
      };
    });
    res.json(out);
  }),
);

membersRouter.post(
  '/households/:id/members',
  requirePermission('members.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const householdId = uuid.parse(req.params.id);
    const b = memberBody.parse(req.body);
    const m = await withTenant(a.tenantId, async (tx) => {
      if (!(await tx.household.findUnique({ where: { id: householdId } }))) throw notFound('Family');
      const created = await tx.member.create({ data: { ...memberData(b), role: b.role, firstName: b.firstName, lastName: b.lastName, tenantId: a.tenantId, householdId } });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'member.create', entity: 'Member', entityId: created.id, after: { householdId, role: b.role } });
      return created;
    });
    res.status(201).json({ id: m.id });
  }),
);

membersRouter.patch(
  '/households/:id/members/:memberId',
  requirePermission('members.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const b = memberBody.partial().parse(req.body);
    await withTenant(a.tenantId, async (tx) => {
      const m = await tx.member.findFirst({ where: { id: uuid.parse(req.params.memberId), householdId: uuid.parse(req.params.id) } });
      if (!m) throw notFound('Member');
      // A family always keeps a parent, guardian or adult.
      if (b.role === 'CHILD' && m.role !== 'CHILD' && !(await tx.member.count({ where: { householdId: m.householdId, id: { not: m.id }, role: { not: 'CHILD' } } }))) {
        throw new HttpError(400, 'NEEDS_GUARDIAN', 'Add at least one parent, guardian or adult.');
      }
      await tx.member.update({ where: { id: m.id }, data: memberData(b) });
      // A link already emailed to an address no longer on the file stops working; member services
      // still have the request (SEC-27).
      if (m.email && b.email !== undefined && b.email?.toLowerCase() !== m.email.toLowerCase()) await tx.guardianRequest.updateMany({ where: { householdId: m.householdId, status: 'PENDING' }, data: { familyAsked: false } });
      // Children's details and health notes: which fields really changed is on record (not the values).
      const now = { ...m, ...memberData(b) } as Record<string, unknown>;
      const same = (k: string) => {
        const was = (m as Record<string, unknown>)[k];
        const is = now[k];
        return (was instanceof Date ? was.toISOString().slice(0, 10) : was ?? null) === (is instanceof Date ? is.toISOString().slice(0, 10) : is ?? null);
      };
      const fields = Object.keys(b).filter((k) => !same(k));
      if (fields.length) await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'member.update', entity: 'Member', entityId: m.id, after: { fields } });
      // The instructor's list shows the latest safety note.
      if (b.safetyNote !== undefined) await tx.lessonEnrollment.updateMany({ where: { memberId: m.id, active: true }, data: { safetyNote: b.safetyNote } });
    });
    res.json({ ok: true });
  }),
);

// ------------------------------------------------------------ Registration
/** Published sets a person can join, with whether their age fits and spots left. */
membersRouter.get(
  '/offerings',
  requirePermission('members.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const { memberId } = z.object({ memberId: uuid.optional() }).parse(req.query);
    const out = await withTenant(a.tenantId, async (tx) => {
      const member = memberId ? await tx.member.findUnique({ where: { id: memberId } }) : null;
      const campaigns = await tx.lessonCampaign.findMany({ where: { status: 'PUBLISHED', endsOn: { gte: new Date(today()) } }, orderBy: { startsOn: 'asc' } });
      const sets = await tx.lessonClass.findMany({ where: { campaignId: { in: campaigns.map((c) => c.id) } }, orderBy: [{ startsOn: 'asc' }, { startMinute: 'asc' }] });
      const counts = await tx.lessonEnrollment.groupBy({ by: ['classId', 'status'], where: { classId: { in: sets.map((s) => s.id) } }, _count: true });
      const n = (classId: string, status: string) => counts.find((x) => x.classId === classId && x.status === status)?._count ?? 0;
      const held = await heldSpots(tx, sets.map((s) => s.id));
      const facilities = await tx.facility.findMany({ select: { id: true, name: true } });
      const now = new Date();
      return campaigns.map((c) => ({
        id: c.id,
        name: c.name,
        nameFr: c.nameFr,
        kind: c.kind,
        registrationOpen: (!c.registrationOpensAt || c.registrationOpensAt <= now) && (!c.registrationClosesAt || c.registrationClosesAt > now),
        registrationOpensAt: c.registrationOpensAt,
        sets: sets
          .filter((s) => s.campaignId === c.id)
          .map((s) => {
            const v = setView(s, n(s.id, 'ENROLLED'), n(s.id, 'WAITLISTED'), held.get(s.id) ?? 0, c.skipDates.map((d) => iso(d)!));
            const age = member?.dateOfBirth ? ageInMonths(iso(member.dateOfBirth)!, iso(s.startsOn)!) : null;
            return { ...v, facility: facilities.find((f) => f.id === s.facilityId)?.name ?? '', ageFits: age === null ? null : fitsAge(age, s.minAgeMonths, s.maxAgeMonths), ageAtStartMonths: age };
          }),
      }));
    });
    res.json(out);
  }),
);

membersRouter.post(
  '/registrations',
  requirePermission('members.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const b = z
      .object({
        setId: uuid,
        memberId: uuid,
        paymentMethod: PAYMENT,
        /** Register even though the age doesn't fit; the reason is kept. */
        ageOverride: z.string().trim().min(3).max(200).optional(),
        /** Staff can register before registration opens (e.g. returning swimmers). */
        early: z.boolean().optional(),
      })
      .parse(req.body);
    assertMayTake(a, b.paymentMethod);
    const out = await withTenant(a.tenantId, async (tx) => {
      await lockSpots(tx, b.setId);
      const [set, member] = await Promise.all([tx.lessonClass.findUnique({ where: { id: b.setId } }), tx.member.findUnique({ where: { id: b.memberId } })]);
      if (!set || !set.campaignId) throw notFound('Set');
      if (!member) throw notFound('Member');
      const c = await tx.lessonCampaign.findUniqueOrThrow({ where: { id: set.campaignId } });
      if (c.status !== 'PUBLISHED') throw conflict('NOT_OPEN', 'This program isn’t open for registration.');
      const now = new Date();
      if (c.registrationClosesAt && c.registrationClosesAt <= now) throw conflict('REGISTRATION_CLOSED', 'Registration for this program has closed.');
      if (c.registrationOpensAt && c.registrationOpensAt > now && !b.early) throw conflict('NOT_OPEN_YET', 'Registration hasn’t opened yet.');
      if (await tx.lessonEnrollment.findFirst({ where: { classId: set.id, memberId: member.id, status: { not: 'CANCELLED' } } })) throw conflict('ALREADY_REGISTERED', 'Already registered in this set.');
      // Nor from another family's file: a child is never registered twice, as for online sign-ups.
      const swimmerName = `${member.firstName} ${member.lastName}`;
      const others = (await registrationsOf(tx, set.id, [swimmerName], iso(member.dateOfBirth))).filter((d) => d.status !== 'CANCELLED');
      if (others.some((d) => d.sameBirthDate)) throw conflict('ALREADY_REGISTERED', 'Already registered in this set.');
      // The same name, and a birth date missing on one of the two files: it may be the same child.
      if (others.length) throw conflict('SAME_NAME_NO_BIRTH_DATE', 'Someone with this name is already registered in this set, and a birth date is missing. Add the birth date on both files to check it isn’t the same person.');
      // Age at the first lesson.
      if (set.minAgeMonths !== null || set.maxAgeMonths !== null) {
        if (!member.dateOfBirth && !b.ageOverride) throw new HttpError(400, 'NEEDS_BIRTH_DATE', 'Add a birth date to check the age for this level.');
        const age = member.dateOfBirth ? ageInMonths(iso(member.dateOfBirth)!, iso(set.startsOn)!) : null;
        if (age !== null && !fitsAge(age, set.minAgeMonths, set.maxAgeMonths) && !b.ageOverride) {
          throw new HttpError(409, 'AGE_OUTSIDE_LEVEL', 'This participant’s age is outside this level.', { ageMonths: age, minAgeMonths: set.minAgeMonths, maxAgeMonths: set.maxAgeMonths });
        }
      }
      // Counting spots held by requests to add a guardian: taking one would pass whoever waits in line.
      const full = await isFull(tx, set);
      const isMember = await tx.sale.count({ where: { householdId: member.householdId, refundedAt: null, validTo: { gte: new Date(today()) }, description: { startsWith: 'M:' } } });
      const price = isMember && set.memberPriceCents !== null ? set.memberPriceCents : set.priceCents ?? 0;
      const e = await tx.lessonEnrollment.create({
        data: {
          tenantId: a.tenantId,
          classId: set.id,
          memberId: member.id,
          householdId: member.householdId,
          swimmerName,
          safetyNote: member.safetyNote,
          status: full ? 'WAITLISTED' : 'ENROLLED',
          active: !full,
          priceCents: price,
          registeredById: a.userId,
          ageOverride: b.ageOverride ?? null,
        },
      });
      // Waitlisted families pay when a spot opens.
      if (!full) {
        await tx.sale.create({ data: { tenantId: a.tenantId, householdId: member.householdId, memberId: member.id, enrollmentId: e.id, facilityId: set.facilityId, description: `L: ${set.name} (${c.name})`, priceCents: price, paymentMethod: b.paymentMethod, soldById: a.userId } });
      }
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: full ? 'registration.waitlist' : 'registration.create', entity: 'LessonEnrollment', entityId: e.id, after: { setId: set.id, memberId: member.id, ageOverride: b.ageOverride ?? null } });
      return { id: e.id, status: e.status, priceCents: price };
    });
    res.status(201).json(out);
  }),
);

/** Cancel a registration (refunding it if paid); the first in line gets the spot (services/programs/waitlist.ts). */
membersRouter.post(
  '/registrations/:id/cancel',
  requirePermission('members.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const { refund, reason } = z
      .object({ refund: z.boolean().default(true), reason: z.string().trim().min(5).max(300).optional() })
      .refine((x) => !x.refund || !!x.reason, { message: 'Say why the money is given back.', path: ['reason'] })
      .parse(req.body ?? {});
    const next = await withTenant(a.tenantId, async (tx) => {
      const id = uuid.parse(req.params.id);
      const set = await tx.lessonEnrollment.findUnique({ where: { id }, select: { classId: true } });
      if (!set) throw notFound('Registration');
      await lockSpots(tx, set.classId);
      // The same lock as taking payment (signup.ts): a payment can't land between the seller check
      // and the refund, and two cancels can't both promote someone from the waitlist.
      await tx.$queryRaw`SELECT "id" FROM "LessonEnrollment" WHERE "id" = ${id}::uuid FOR UPDATE`;
      const e = await tx.lessonEnrollment.findUnique({ where: { id } });
      if (!e) throw notFound('Registration');
      if (e.status === 'CANCELLED') throw conflict('ALREADY_CANCELLED', 'Already cancelled.');
      // Whoever took the payment doesn't also give it back (SEC-28).
      if (refund) for (const s of await tx.sale.findMany({ where: { enrollmentId: e.id, refundedAt: null }, select: { soldById: true } })) assertNotOwnSale(a, s.soldById);
      await tx.lessonEnrollment.update({ where: { id: e.id }, data: { status: 'CANCELLED', active: false } });
      if (refund) await tx.sale.updateMany({ where: { enrollmentId: e.id, refundedAt: null }, data: { refundedAt: new Date(), refundedById: a.userId } });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'registration.cancel', entity: 'LessonEnrollment', entityId: e.id, after: { refund, reason: reason ?? null } });
      return e.status === 'ENROLLED' ? promoteNext(tx, a.tenantId, e.classId, a.userId) : NOBODY;
    });
    // Member services call the family and take payment for a promoted registration; a request to
    // add a guardian that got the spot is only decided, so it's named apart.
    res.json({ ok: true, ...next });
  }),
);

/**
 * What putting a waiting child ahead of the line does (the owner's decision, 22 December 2026: the
 * desk may, with a reason). A free spot always goes to the first in line, so the only spot there can
 * be to give is one a request to add a guardian holds; if there is none, the child goes first in line
 * for the next. Which one: a request for this same child, then one whose child surely has a spot of
 * their own, then the newest. Nobody registered ever loses a spot. Call lockSpots first.
 */
async function passPlan(tx: Tx, set: LessonClass, e: LessonEnrollment) {
  const taken = (await spotsTaken(tx, [set.id])).get(set.id) ?? 0;
  const line = await lineOf(tx, set.id);
  const asks = await tx.guardianRequest.findMany({ where: { classId: set.id, holdUntil: { gt: new Date() } }, orderBy: { createdAt: 'desc' } });
  const first = await tx.lessonEnrollment.findMany({ where: { id: { in: asks.map((r) => r.enrollmentId) } } });
  const mine = e.memberId ? await tx.member.findUnique({ where: { id: e.memberId } }) : null;
  // The child as typed on the request, registered since: a sibling, or a child on a file of their own.
  const typed = (r: GuardianRequest) => !!mine?.dateOfBirth && mine.dateOfBirth.getTime() === r.participantBirthDate?.getTime() && [e.swimmerName, `${mine.firstName} ${mine.lastName}`].some((n) => nameKey(n) === nameKey(r.participantName ?? ''));
  const about: Array<{ r: GuardianRequest; own: boolean; hasSpot: boolean }> = [];
  for (const r of asks) {
    const { current } = await subjectOf(tx, r, first.find((x) => x.id === r.enrollmentId));
    const child = current?.memberId ? await tx.member.findUnique({ where: { id: current.memberId }, select: { dateOfBirth: true } }) : null;
    // Without the birth date on file it may be another child with the same name: treated as one.
    const sure = !!child?.dateOfBirth && child.dateOfBirth.getTime() === r.participantBirthDate?.getTime();
    about.push({ r, own: typed(r) || (sure && current!.id === e.id), hasSpot: sure && current!.status === 'ENROLLED' });
  }
  const held = about.filter((x) => x.r.holdsSpot);
  const takes = taken === set.maxSwimmers ? held.find((x) => x.own) ?? held.find((x) => x.hasSpot) ?? held[0] : undefined;
  // A request for this same child counts too: the next free spot would go to it, and nobody would call this family.
  const ahead = line.slice(0, line.findIndex((x) => x.reg?.id === e.id)).map((x) => ({ ...x, own: !!about.find((y) => y.r.id === x.ask?.id)?.own }));
  return { free: taken < set.maxSwimmers, takes, ahead };
}

/** The waiting registration, its set, and what passing the line would do: nothing for a set that is over or a child registered twice. */
async function passable(tx: Tx, id: string) {
  const at = await tx.lessonEnrollment.findUnique({ where: { id }, select: { classId: true } });
  if (!at) throw notFound('Registration');
  await lockSpots(tx, at.classId);
  const e = await tx.lessonEnrollment.findUniqueOrThrow({ where: { id }, include: { lessonClass: true } });
  if (e.status !== 'WAITLISTED') throw conflict('NOT_WAITING', 'This registration isn’t on the waitlist any more.');
  if (iso(e.lessonClass.endsOn)! < today()) throw conflict('REGISTRATION_CLOSED', 'Registration for this program has closed.');
  // A correction on file can show since that this child already has a registration here.
  const m = e.memberId ? await tx.member.findUnique({ where: { id: e.memberId } }) : null;
  const same = await registrationsOf(tx, e.classId, [e.swimmerName, ...(m ? [`${m.firstName} ${m.lastName}`] : [])], iso(m?.dateOfBirth ?? null));
  if (same.some((d) => d.id !== e.id && d.status !== 'CANCELLED' && d.sameBirthDate)) throw conflict('ALREADY_REGISTERED', 'Already registered in this set.');
  return { e, plan: await passPlan(tx, e.lessonClass, e) };
}

/**
 * What staff are shown before they confirm: whose held spot the child gets, if any, and who they pass.
 * `seen` stands for all of it: sent back with the confirmation, it no longer matches once anything
 * shown has changed (someone else is passed, or a request's child lost the spot of their own).
 */
function passView({ free, takes, ahead }: Awaited<ReturnType<typeof passPlan>>) {
  const r = takes?.r;
  const shown = {
    free,
    takes: r ? { id: r.id, requester: `${r.firstName} ${r.lastName}`, phone: r.phone, participant: r.participantName ?? '', own: takes.own, childHasSpot: takes.hasSpot } : null,
    ahead: ahead.map((x) => (x.reg ? { name: x.reg.swimmerName, requester: null, own: false } : { name: x.ask.participantName ?? '', requester: `${x.ask.firstName} ${x.ask.lastName}`, own: x.own })),
  };
  // The ids too: two children waiting may have the same name.
  return { ...shown, seen: createHash('sha256').update(JSON.stringify([shown, ahead.map((x) => (x.reg ?? x.ask).id)])).digest('hex') };
}

membersRouter.get(
  '/registrations/:id/pass-line',
  requirePermission('members.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    res.json(await withTenant(a.tenantId, async (tx) => passView((await passable(tx, uuid.parse(req.params.id))).plan)));
  }),
);

/**
 * Puts a waiting child ahead of the line, on purpose: never by default, only from the waitlist, with a
 * reason kept in the audit log. `seen` is what staff were shown: if anything in it has changed by now,
 * nothing happens and they look again. The request whose spot is used goes back to its own place in line. The spots taken stay
 * the same, so the sign-up page shows nothing. Payment is taken as for anyone moved off the waitlist.
 */
membersRouter.post(
  '/registrations/:id/pass-line',
  requirePermission('members.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const b = z.object({ reason: z.string().trim().min(3).max(200), seen: z.string().max(100) }).parse(req.body);
    const out = await withTenant(a.tenantId, async (tx) => {
      const { e, plan } = await passable(tx, uuid.parse(req.params.id));
      const { free, takes, ahead } = plan;
      if (passView(plan).seen !== b.seen) throw conflict('LINE_CHANGED', 'The waitlist changed since you opened it. Check who is affected, then try again.');
      if (!takes && !free && !ahead.length) throw conflict('ALREADY_FIRST', 'Already first in line: the next free spot is theirs.');
      const now = new Date();
      // For the same child, what the person who asked was told is still true.
      if (takes) await tx.guardianRequest.update({ where: { id: takes.r.id }, data: { holdsSpot: false, spotTakenAt: takes.own ? null : now } });
      const gets = !!takes || free;
      await tx.lessonEnrollment.update({ where: { id: e.id }, data: gets ? { status: 'ENROLLED', active: true, passedLineAt: null } : { passedLineAt: now } });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'registration.pass_line', entity: 'LessonEnrollment', entityId: e.id, after: { setId: e.classId, reason: b.reason, status: gets ? 'ENROLLED' : 'WAITLISTED', spotOfRequest: takes?.r.id ?? null, sameChild: !!takes?.own, passed: ahead.map((x) => (x.reg ? { registration: x.reg.id } : { request: x.ask.id })) } });
      return { status: gets ? 'ENROLLED' : 'WAITLISTED' };
    });
    res.json(out);
  }),
);

/** A set's class list for planners and member services. */
membersRouter.get(
  '/registrations',
  (req, res, next) => (req.auth?.permissions.has('members.manage') || req.auth?.permissions.has('lessons.plan') ? next() : next(notFound('Page'))),
  h(async (req, res) => {
    const a = authOf(req);
    const { setId } = z.object({ setId: uuid }).parse(req.query);
    const list = await withTenant(a.tenantId, async (tx) => {
      // A planner limited to some facilities, outside member services, reads only their own sets'
      // class lists: children's names and safety notes (SEC-29).
      if (!a.permissions.has('members.manage') && !holdsForWholeOrganization(a, 'lessons.plan')) {
        const set = await tx.lessonClass.findUnique({ where: { id: setId }, select: { facilityId: true, positionId: true } });
        if (!set || !shiftInScope(a.scope, set)) throw notFound('Set');
      }
      return tx.lessonEnrollment.findMany({ where: { classId: setId, status: { not: 'CANCELLED' } }, orderBy: [{ status: 'asc' }, ...LINE_ORDER] });
    });
    res.json(list.map((e) => ({ id: e.id, swimmerName: e.swimmerName, status: e.status, householdId: e.householdId, ageOverride: e.ageOverride, safetyNote: e.safetyNote })));
  }),
);

// ---------------------------------------------------------------- Price list
const feeBody = z.object({
  facilityId: uuid.nullable().optional(),
  kind: z.enum(['MEMBERSHIP', 'DROP_IN', 'PASS', 'PROGRAM']),
  period: z.enum(['YEAR', 'MONTH', 'VISIT', 'NONE']),
  ageGroup: z.enum(['ALL', 'ADULT', 'YOUTH', 'CHILD', 'SENIOR', 'FAMILY', 'STUDENT']),
  name: z.string().trim().min(2).max(80),
  nameFr: z.string().trim().max(80).nullable().optional(),
  priceCents: z.number().int().min(0).max(10_000_000),
  visits: z.number().int().min(1).max(200).nullable().optional(),
  active: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
});

membersRouter.get(
  '/fees',
  (req, res, next) => (req.auth?.permissions.has('fees.manage') || req.auth?.permissions.has('members.manage') ? next() : next(notFound('Page'))),
  h(async (req, res) => {
    const a = authOf(req);
    res.json(await withTenant(a.tenantId, (tx) => tx.feeItem.findMany({ orderBy: [{ kind: 'asc' }, { sortOrder: 'asc' }, { name: 'asc' }] })));
  }),
);

membersRouter.post(
  '/fees',
  requirePermission('fees.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const b = feeBody.parse(req.body);
    const f = await withTenant(a.tenantId, async (tx) => {
      const created = await tx.feeItem.create({ data: { ...b, tenantId: a.tenantId, facilityId: b.facilityId ?? null, nameFr: b.nameFr ?? null, visits: b.visits ?? null } });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'fee.create', entity: 'FeeItem', entityId: created.id, after: b });
      return created;
    });
    res.status(201).json(f);
  }),
);

membersRouter.patch(
  '/fees/:id',
  requirePermission('fees.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const id = uuid.parse(req.params.id);
    const b = feeBody.partial().parse(req.body);
    await withTenant(a.tenantId, async (tx) => {
      const before = await tx.feeItem.findUnique({ where: { id } });
      if (!before) throw notFound('Price');
      await tx.feeItem.update({ where: { id }, data: b });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'fee.update', entity: 'FeeItem', entityId: id, before: { priceCents: before.priceCents }, after: b });
    });
    res.json({ ok: true });
  }),
);

// -------------------------------------------------------------------- Sales
const addPeriod = (from: string, period: string) => {
  const d = new Date(`${from}T12:00:00Z`);
  if (period === 'YEAR') d.setUTCFullYear(d.getUTCFullYear() + 1);
  else if (period === 'MONTH') d.setUTCMonth(d.getUTCMonth() + 1);
  else return from;
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
};

/** Sell a membership, drop-in, pass or program fee from the price list. */
membersRouter.post(
  '/sales',
  requirePermission('members.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const b = z.object({ feeId: uuid, householdId: uuid.nullable().optional(), memberId: uuid.nullable().optional(), startsOn: isoDate.optional(), paymentMethod: PAYMENT, facilityId: uuid.nullable().optional() }).parse(req.body);
    assertMayTake(a, b.paymentMethod);
    const sale = await withTenant(a.tenantId, async (tx) => {
      const fee = await tx.feeItem.findUnique({ where: { id: b.feeId } });
      if (!fee || !fee.active) throw notFound('Price');
      if (fee.kind === 'MEMBERSHIP' && !b.householdId) throw new HttpError(400, 'NEEDS_FAMILY', 'Memberships are sold to a family or person on file.');
      if (b.memberId && !(await tx.member.findFirst({ where: { id: b.memberId, householdId: b.householdId ?? undefined } }))) throw notFound('Member');
      const from = b.startsOn ?? today();
      // Memberships start with "M:" so a family's current membership is easy to find.
      const prefix = fee.kind === 'MEMBERSHIP' ? 'M' : fee.kind === 'PASS' ? 'P' : fee.kind === 'DROP_IN' ? 'D' : 'G';
      const created = await tx.sale.create({
        data: {
          tenantId: a.tenantId,
          householdId: b.householdId ?? null,
          memberId: b.memberId ?? null,
          feeId: fee.id,
          facilityId: b.facilityId ?? fee.facilityId,
          description: `${prefix}: ${fee.name}`,
          priceCents: fee.priceCents,
          validFrom: new Date(from),
          validTo: new Date(fee.kind === 'MEMBERSHIP' ? addPeriod(from, fee.period) : from),
          paymentMethod: b.paymentMethod,
          soldById: a.userId,
        },
      });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'sale.create', entity: 'Sale', entityId: created.id, after: { feeId: fee.id, priceCents: fee.priceCents } });
      return created;
    });
    res.status(201).json({ ...sale, validFrom: iso(sale.validFrom), validTo: iso(sale.validTo) });
  }),
);

membersRouter.post(
  '/sales/:id/refund',
  requirePermission('members.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const { reason } = z.object({ reason: z.string().trim().min(5).max(300) }).parse(req.body ?? {});
    await withTenant(a.tenantId, async (tx) => {
      const s = await tx.sale.findUnique({ where: { id: uuid.parse(req.params.id) } });
      if (!s) throw notFound('Sale');
      if (s.refundedAt) throw conflict('ALREADY_REFUNDED', 'Already refunded.');
      // A lesson's spot goes back with its money: cancel the registration, which refunds it. Once the
      // registration is cancelled (without a refund then), its money can still be given back here.
      if (s.enrollmentId && (await tx.lessonEnrollment.findUnique({ where: { id: s.enrollmentId }, select: { status: true } }))?.status !== 'CANCELLED') {
        throw conflict('USE_CANCEL', 'Cancel the registration to refund a program: the spot goes back with the money.');
      }
      assertNotOwnSale(a, s.soldById);
      // Conditional: two refunds of the same sale at once give the money back once.
      const done = await tx.sale.updateMany({ where: { id: s.id, refundedAt: null }, data: { refundedAt: new Date(), refundedById: a.userId } });
      if (!done.count) throw conflict('ALREADY_REFUNDED', 'Already refunded.');
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'sale.refund', entity: 'Sale', entityId: s.id, after: { reason, priceCents: s.priceCents, paymentMethod: s.paymentMethod, soldById: s.soldById } });
    });
    res.json({ ok: true });
  }),
);

/** Today's (or a day's) takings by payment method, for cashing out. */
membersRouter.get(
  '/sales/summary',
  requirePermission('members.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const { day } = z.object({ day: isoDate.default(today()) }).parse(req.query);
    const from = new Date(`${day}T00:00:00Z`);
    const to = new Date(from.getTime() + 86_400_000);
    const [sold, refunded] = await withTenant(a.tenantId, (tx) =>
      Promise.all([tx.sale.findMany({ where: { createdAt: { gte: from, lt: to } } }), tx.sale.findMany({ where: { refundedAt: { gte: from, lt: to } } })]),
    );
    const rows = sold.filter((r) => !r.refundedAt);
    const byMethod: Record<string, number> = {};
    for (const r of rows) byMethod[r.paymentMethod] = (byMethod[r.paymentMethod] ?? 0) + r.priceCents;
    // Refunds stay visible on the cash-out (SEC-28): what went back that day, by method, and who rang up what.
    const refundsByMethod: Record<string, number> = {};
    for (const r of refunded) refundsByMethod[r.paymentMethod] = (refundsByMethod[r.paymentMethod] ?? 0) + r.priceCents;
    const people = await withTenant(a.tenantId, (tx) => tx.user.findMany({ where: { id: { in: [...new Set([...sold.map((r) => r.soldById), ...refunded.map((r) => r.refundedById!)])] } }, select: { id: true, firstName: true, lastName: true } }));
    const name = (id: string) => { const p = people.find((x) => x.id === id); return p ? `${p.firstName} ${p.lastName}` : ''; };
    const cashiers = new Map<string, { userId: string; name: string; count: number; totalCents: number; refundedCents: number; refundsGiven: number }>();
    const row = (id: string) => cashiers.get(id) ?? cashiers.set(id, { userId: id, name: name(id), count: 0, totalCents: 0, refundedCents: 0, refundsGiven: 0 }).get(id)!;
    for (const r of sold) { const c = row(r.soldById); c.count += 1; c.totalCents += r.priceCents; if (r.refundedAt) c.refundedCents += r.priceCents; }
    for (const r of refunded) row(r.refundedById!).refundsGiven += r.priceCents;
    res.json({
      day,
      count: rows.length,
      totalCents: rows.reduce((s, r) => s + r.priceCents, 0),
      byMethod,
      refunds: { count: refunded.length, totalCents: refunded.reduce((s, r) => s + r.priceCents, 0), byMethod: refundsByMethod },
      byCashier: [...cashiers.values()].sort((x, y) => x.name.localeCompare(y.name)),
    });
  }),
);
