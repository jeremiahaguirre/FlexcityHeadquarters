/**
 * The public sign-up portal, on each organization's own address, with no
 * account: families register for published programs and request facility
 * bookings. Staff then take payment and confirm bookings.
 *
 * Protections: per-IP rate limits, a hidden field bots fill in, a minimum
 * time to fill the form, consent to the organization's terms and privacy
 * notice, and no information about other families is ever returned.
 */
import { addressKey } from '../lib/address.js';
import { createHash, randomBytes } from 'node:crypto';
import { type GuardianRequest, type LessonEnrollment, Prisma } from '../generated/prisma/client.js';
import { Router } from 'express';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { authOf, requireFeature, requirePermission, requireWholeOrganization } from '../auth/middleware.js';
import { allow } from '../auth/rateLimit.js';
import { type Tx, audit, withTenant } from '../lib/db.js';
import { asStored, birthDate, formText } from '../lib/formText.js';
import { HttpError, conflict, invalid, notFound } from '../lib/errors.js';
import { assertMayTake } from '../services/programs/sales.js';
import { notify, usersWithPermission } from '../services/notifications/notifier.js';
import { ageInMonths, fitsAge } from '../services/programs/levels.js';
import { type ChildRegistration, NOBODY, type NextInLine, holdEnd, isFull, lockSpots, nameKey, promoteNext, registrationsOf, spotsTaken, tellPromoted } from '../services/programs/waitlist.js';
import { sessionDates } from '../services/lessons/lessons.js';
import { ageOfMajority, yearsOld } from '../services/legal/ages.js';
import { appUrl } from '../auth/authTokens.js';
import { h } from './context.js';

const uuid = z.string().uuid();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const iso = (d: Date) => d.toISOString().slice(0, 10);
const today = () => new Date().toISOString().slice(0, 10);
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const reference = (prefix: string) => `${prefix}-${[...randomBytes(6)].map((b) => ALPHABET[b % ALPHABET.length]).join('')}`;

export interface SignupSettings { enabled: boolean; terms: string; termsFr: string; payment: string; paymentFr: string; privacyContact: string }
export function parseSignup(stored: unknown): SignupSettings {
  const s = stored && typeof stored === 'object' ? (stored as Record<string, unknown>) : {};
  const str = (k: string) => (typeof s[k] === 'string' ? (s[k] as string) : '');
  return { enabled: s.enabled === true, terms: str('terms'), termsFr: str('termsFr'), payment: str('payment'), paymentFr: str('paymentFr'), privacyContact: str('privacyContact') };
}

async function settingsOf(tx: Tx) {
  const t = await tx.tenant.findFirstOrThrow({ select: { name: true, signupSettings: true, defaultLocale: true, timeFormat: true } });
  return { name: t.name, locale: t.defaultLocale, timeFormat: t.timeFormat, ...parseSignup(t.signupSettings) };
}

/** Bots fill hidden fields and submit instantly; people don't. */
const humanCheck = z.object({ website: z.string().max(500).optional().default(''), startedAt: z.number().int() });
function assertHuman(b: { website?: string; startedAt: number }) {
  if (b.website) throw new HttpError(400, 'REJECTED', 'This form couldn’t be sent.');
  if (Date.now() - b.startedAt < 3000) throw new HttpError(400, 'TOO_FAST', 'Please take a moment to check the form, then send it again.');
}
async function rate(req: { ip?: string; tenantId?: string }, what: string, limit: number) {
  if (!(await allow(`public-${what}:${addressKey(req.ip)}:${req.tenantId}`, limit, 60 * 60_000))) throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'Too many sign-ups from here. Please call the facility.');
}

/** How long the family's link to answer a request to add a guardian works (SEC-27). */
const GUARDIAN_REQUEST_DAYS = 14;
/**
 * Families member services put on file themselves, at the desk: the only ones ever asked by email,
 * shown who asked, or able to answer by the link. `source` is written once, when the file is made:
 * ONLINE by the sign-up form, else by members.ts (test/unit/guardianRequests.test.ts keeps it so).
 * A payment, an edit or a registration added later doesn't count: a stranger who signed the child
 * up first gets those by calling or paying like anyone else, and nobody checks who they are.
 */
async function checkedFamilies(tx: Tx, ids: string[]): Promise<Set<string>> {
  return new Set((await tx.household.findMany({ where: { id: { in: ids }, source: { not: 'ONLINE' } }, select: { id: true } })).map((x) => x.id));
}
const tokenHash = (t: string) => createHash('sha256').update(t).digest('hex');
/** One address's sign-up of one child, as typed: kept with the registration to know the same one sent again. */
const signupKey = (email: string, child: string, born: string) => createHash('sha256').update(JSON.stringify([email, nameKey(child), born])).digest('hex');

/**
 * The registrations, now, of the children earlier ones were for: by the child on file, so a family
 * that cancelled and registered the same child again counts.
 */
async function stillRegistered(tx: Tx, classId: string, earlier: Prisma.LessonEnrollmentWhereInput): Promise<ChildRegistration[]> {
  const children = (await tx.lessonEnrollment.findMany({ where: { classId, ...earlier }, select: { memberId: true } })).flatMap((e) => e.memberId ?? []);
  const now = children.length ? await tx.lessonEnrollment.findMany({ where: { classId, memberId: { in: children }, householdId: { not: null }, status: { not: 'CANCELLED' } }, orderBy: { createdAt: 'asc' } }) : [];
  // Whatever birth date was typed, so not shown to be the same: the family isn't asked, member services decide.
  return now.map((e) => ({ id: e.id, status: e.status, memberId: e.memberId!, householdId: e.householdId!, sameBirthDate: false }));
}

/**
 * A program past its last day takes no sign-ups and isn't listed, even while its campaign goes on:
 * requests stop holding their spots that day, and registrations don't, so its spots left would tell.
 */
const ended = (set: { endsOn: Date }) => iso(set.endsOn) < today();

// ------------------------------------------------------------------- Public
export const publicSignupRouter = Router();
publicSignupRouter.use('/public/signup', requireFeature('registration'));

/** Everything a family can sign up for right now, and the organization's terms. */
publicSignupRouter.get(
  '/public/signup',
  h(async (req, res) => {
    const out = await withTenant(req.tenantId!, async (tx) => {
      const s = await settingsOf(tx);
      if (!s.enabled) return { enabled: false };
      const now = new Date();
      const campaigns = await tx.lessonCampaign.findMany({ where: { status: 'PUBLISHED', endsOn: { gte: new Date(today()) } }, orderBy: { startsOn: 'asc' } });
      const sets = (await tx.lessonClass.findMany({ where: { campaignId: { in: campaigns.map((c) => c.id) } }, orderBy: [{ startsOn: 'asc' }, { startMinute: 'asc' }, { name: 'asc' }, { id: 'asc' }] })).filter((x) => !ended(x));
      const taken = await spotsTaken(tx, sets.map((x) => x.id));
      const [facilities, services] = await Promise.all([
        tx.facility.findMany({ select: { id: true, name: true, province: true } }),
        tx.bookableService.findMany({ where: { active: true }, orderBy: { name: 'asc' } }),
      ]);
      const fac = (id: string) => facilities.find((f) => f.id === id)?.name ?? '';
      // The person filling the form must be an adult where the program runs (19 in BC, NB, NL, NS, NT, NU, YT).
      const majority = (id: string) => ageOfMajority(facilities.find((f) => f.id === id)?.province);
      return {
        enabled: true,
        organization: s.name,
        timeFormat: s.timeFormat,
        terms: s.terms,
        termsFr: s.termsFr,
        payment: s.payment,
        paymentFr: s.paymentFr,
        privacyContact: s.privacyContact,
        programs: campaigns.filter((c) => sets.some((x) => x.campaignId === c.id)).map((c) => ({
          id: c.id,
          name: c.name,
          nameFr: c.nameFr,
          kind: c.kind,
          open: (!c.registrationOpensAt || c.registrationOpensAt <= now) && (!c.registrationClosesAt || c.registrationClosesAt > now),
          opensAt: c.registrationOpensAt,
          closesAt: c.registrationClosesAt,
          sets: sets
            .filter((x) => x.campaignId === c.id)
            .map((x) => {
              const enrolled = taken.get(x.id) ?? 0;
              return {
                id: x.id,
                name: x.name,
                facility: fac(x.facilityId),
                majorityAge: majority(x.facilityId),
                daysOfWeek: x.daysOfWeek.length ? x.daysOfWeek : [x.dayOfWeek],
                startMinute: x.startMinute,
                endMinute: x.endMinute,
                startsOn: iso(x.startsOn),
                endsOn: iso(x.endsOn),
                sessions: sessionDates(x, iso(x.startsOn), iso(x.endsOn), c.skipDates.map(iso)).length,
                minAgeMonths: x.minAgeMonths,
                maxAgeMonths: x.maxAgeMonths,
                priceCents: x.priceCents,
                memberPriceCents: x.memberPriceCents,
                // Enough to decide; never who is registered.
                spotsLeft: Math.max(0, x.maxSwimmers - enrolled),
              };
            }),
        })),
        services: services.map((v) => ({ id: v.id, name: v.name, nameFr: v.nameFr, description: v.description, descriptionFr: v.descriptionFr, facility: fac(v.facilityId), majorityAge: majority(v.facilityId), durationMinutes: v.durationMinutes, priceCents: v.priceCents, maxPartySize: v.maxPartySize, daysOfWeek: v.daysOfWeek, leadDays: v.leadDays })),
      };
    });
    res.setHeader('Cache-Control', 'no-store');
    res.json(out);
  }),
);

/** The confirmation email's wording for a program, the same for every sign-up. */
function confirmationText(locale: 'en-CA' | 'fr-CA', set: { daysOfWeek: number[]; dayOfWeek: number; startMinute: number; endMinute: number; startsOn: Date; endsOn: Date; priceCents: number | null }, c: { name: string; nameFr: string | null }, s: { payment: string; paymentFr: string }) {
  const fr = locale === 'fr-CA';
  const dow = (d: number) => new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(2026, 10, 1 + d)));
  const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const days = set.daysOfWeek.length ? set.daysOfWeek : [set.dayOfWeek];
  return {
    campaign: fr && c.nameFr ? c.nameFr : c.name,
    when: `${days.map(dow).join(', ')} ${hhmm(set.startMinute)}–${hhmm(set.endMinute)}, ${iso(set.startsOn)} – ${iso(set.endsOn)}`,
    price: new Intl.NumberFormat(locale, { style: 'currency', currency: 'CAD' }).format((set.priceCents ?? 0) / 100),
    payment: fr ? s.paymentFr || s.payment : s.payment,
  };
}

const person = { firstName: formText(1, 60), lastName: formText(1, 60) };
/** Every text field is cleaned here, before the child is looked up (lib/formText.ts). */
const registrationBody = humanCheck.extend({
  setId: uuid,
  guardian: z.object({ ...person, email: z.string().email().max(160), phone: formText(7, 30) }),
  address: formText(0, 200).optional().default(''),
  emergency: z.object({ name: formText(2, 80), phone: formText(7, 30) }),
  /** The person taking part: a child, or the adult registering themself. */
  participant: z.object({ ...person, dateOfBirth: birthDate, safetyNote: formText(0, 200).optional().default(''), self: z.boolean().default(false) }),
  /**
   * adult: the person filling the form is of the age of majority; guardian: they are the parent or
   * legal guardian of the child they register, and consent to the child's information being
   * collected (required unless they register themself).
   */
  consents: z.object({ terms: z.literal(true), privacy: z.literal(true), photo: z.boolean().default(false), adult: z.literal(true, { message: 'Confirm you are an adult to sign up.' }), guardian: z.boolean().default(false) }),
  locale: z.enum(['en-CA', 'fr-CA']).default('en-CA'),
});

/** What the form says about the family, beyond who fills it in: kept with a request too, in case it becomes a registration. */
const familyDetails = z.object({
  participant: z.object({ firstName: z.string(), lastName: z.string(), self: z.boolean() }),
  safetyNote: z.string().nullable(),
  photoConsent: z.boolean(),
  address: z.string().nullable(),
  emergencyName: z.string(),
  emergencyPhone: z.string(),
  notes: z.string(),
});
type FamilyDetails = z.infer<typeof familyDetails>;

/** A new family's file from the sign-up form. Marked ONLINE: nobody from member services has checked it. */
async function createOnlineFamily(tx: Tx, tenantId: string, guardian: { firstName: string; lastName: string; email: string; phone: string }, dateOfBirth: Date, d: FamilyDetails) {
  const { self, firstName, lastName } = d.participant;
  const household = await tx.household.create({ data: { tenantId, name: guardian.lastName, address: d.address, emergencyName: d.emergencyName, emergencyPhone: d.emergencyPhone, source: 'ONLINE', notes: d.notes } });
  const about = { dateOfBirth, safetyNote: d.safetyNote, photoConsent: d.photoConsent };
  const adult = await tx.member.create({ data: { tenantId, householdId: household.id, role: self ? 'ADULT' : 'GUARDIAN', firstName: guardian.firstName, lastName: guardian.lastName, email: guardian.email, phone: guardian.phone, ...(self ? about : {}) } });
  return self ? adult : tx.member.create({ data: { tenantId, householdId: household.id, role: 'CHILD', firstName, lastName, ...about } });
}

publicSignupRouter.post(
  '/public/registrations',
  requireFeature('registration'),
  h(async (req, res) => {
    const form = registrationBody.parse(req.body);
    assertHuman(form);
    await rate(req, 'register', 10);
    const out = await withTenant(req.tenantId!, async (tx) => {
      const s = await settingsOf(tx);
      if (!s.enabled) throw notFound('Sign-up');
      // From here on only what the database gave back is used: whatever can't be stored fails now,
      // not later in one of the two cases below, which write different columns.
      const b = await asStored(tx, form);
      // Before anything is read: of two parents signing up a child at the same moment, the second
      // finds the first's registration, and the last spot goes to one of two children.
      await lockSpots(tx, b.setId);
      const set = await tx.lessonClass.findUnique({ where: { id: b.setId } });
      const c = set?.campaignId ? await tx.lessonCampaign.findUnique({ where: { id: set.campaignId } }) : null;
      if (!set || !c || c.status !== 'PUBLISHED') throw notFound('Program');
      const now = new Date();
      if ((c.registrationOpensAt && c.registrationOpensAt > now) || (c.registrationClosesAt && c.registrationClosesAt <= now) || ended(set)) throw conflict('REGISTRATION_CLOSED', 'Registration for this program isn’t open.');
      const age = ageInMonths(b.participant.dateOfBirth, iso(set.startsOn));
      if (age < 0) throw new HttpError(400, 'BAD_BIRTH_DATE', 'Check the birth date.');
      const fac = await tx.facility.findUnique({ where: { id: set.facilityId }, select: { province: true } });
      const majorityAge = ageOfMajority(fac?.province);
      // Someone under the age of majority is registered by a parent or guardian, never by themself.
      if (b.participant.self && yearsOld(b.participant.dateOfBirth, today()) < majorityAge) throw new HttpError(409, 'MINOR_SELF', `Participants under ${majorityAge} are registered by a parent or guardian.`);
      if (!b.participant.self && !b.consents.guardian) throw new HttpError(400, 'GUARDIAN_CONSENT', 'Confirm you are the participant’s parent or guardian and consent to their information being collected.');
      if (!fitsAge(age, set.minAgeMonths, set.maxAgeMonths)) throw new HttpError(409, 'AGE_OUTSIDE_LEVEL', 'The participant’s age doesn’t fit this program. Pick another, or call the facility.');
      // The same person in the same program twice (a double click, a second parent).
      const swimmerName = `${b.participant.firstName} ${b.participant.lastName}`;
      const email = b.guardian.email.toLowerCase();
      let dups = (await registrationsOf(tx, set.id, [swimmerName], b.participant.dateOfBirth)).filter((d) => d.status !== 'CANCELLED');
      // Only a family already on file is told the person is registered: the form must never confirm
      // to a stranger that a named child is in a given class (SEC-27). "On file" means a member of the
      // household of ANY enrolment with that name, so a stranger's own earlier try answers the same
      // way whether or not someone else registered the name too. Anyone else's becomes a request to
      // add a guardian, with the same answer, email and spots left as a registration.
      const emailsOf = (of: ChildRegistration[]) => tx.member.findMany({ where: { householdId: { in: of.map((d) => d.householdId) }, email: { not: null } }, select: { householdId: true, email: true } });
      const households = await emailsOf(dups);
      const hasOnFile = (d: ChildRegistration, on: typeof households) => on.some((m) => m.householdId === d.householdId && m.email!.toLowerCase() === email);
      const onFile = dups.find((d) => hasOnFile(d, households));
      // The same sign-up from this address, sent again: a repeat for as long as the child it
      // registered is registered, or its request keeps its place. Both are compared with what was
      // typed then, never with a file: files can be corrected in between, and the answer would show it.
      const key = signupKey(email, swimmerName, b.participant.dateOfBirth);
      const requests = onFile ? [] : (await tx.guardianRequest.findMany({ where: { classId: set.id, email, participantBirthDate: new Date(b.participant.dateOfBirth), OR: [{ holdUntil: { gt: now } }, { status: 'APPROVED' }] }, select: { enrollmentId: true, participantName: true, status: true } })).filter((r) => nameKey(r.participantName ?? '') === nameKey(swimmerName));
      // The form always makes a file of its own. A key on a family's own file is from before approvals
      // stopped keeping it there: only the approved request, below, recognizes that person.
      const signedUp = onFile ? [] : await stillRegistered(tx, set.id, { signupKey: key });
      const theirs = await checkedFamilies(tx, signedUp.map((d) => d.householdId));
      const own = signedUp.find((d) => !theirs.has(d.householdId));
      // Also once its request was approved, whatever birth date the file has now, so the child is never
      // registered twice. But only while the address is on that file: someone staff took off it is a
      // stranger again, and gets a new request, not an answer that shows the child is still registered.
      const approved = onFile || own ? [] : await stillRegistered(tx, set.id, { id: { in: requests.filter((r) => r.status === 'APPROVED').map((r) => r.enrollmentId) } });
      const files = await emailsOf(approved);
      const again = own ?? approved.find((d) => hasOnFile(d, files));
      if (!again && !dups.length) dups = approved;
      const asked = again ? undefined : requests.find((r) => r.status !== 'APPROVED');
      const repeatOf = onFile?.id ?? again?.id ?? asked?.enrollmentId;
      const details: FamilyDetails = {
        participant: { firstName: b.participant.firstName, lastName: b.participant.lastName, self: b.participant.self },
        safetyNote: b.participant.safetyNote || null,
        photoConsent: b.consents.photo,
        address: b.address || null,
        emergencyName: b.emergency.name,
        emergencyPhone: b.emergency.phone,
        notes: `Signed up online ${now.toISOString().slice(0, 10)}; terms and privacy accepted; confirmed ${majorityAge} or older${b.participant.self ? '' : '; parent or guardian consent given for the child'}${b.consents.photo ? '; photo consent given' : ''}.`,
      };
      const consent = { consents: b.consents, majorityAge, consentAt: now.toISOString(), termsSha256: createHash('sha256').update(b.locale === 'fr-CA' && s.termsFr ? s.termsFr : s.terms).digest('hex') };
      const { when, price, payment, campaign } = confirmationText(b.locale, set, c, s);
      if (repeatOf) {
        await tx.emailOutbox.create({ data: { tenantId: req.tenantId!, toEmail: email, template: 'signup_already_registered', locale: b.locale, params: { organization: s.name, participant: swimmerName, set: set.name, campaign } } });
        await audit(tx, { tenantId: req.tenantId!, actorId: null, action: 'registration.online_duplicate', entity: 'LessonEnrollment', entityId: repeatOf, after: { setId: set.id } });
        return { reference: reference('R'), status: (await isFull(tx, set)) ? 'WAITLISTED' : 'ENROLLED', priceCents: set.priceCents ?? 0 };
      }
      if (dups.length) {
        // A child already registered, by someone not in their family on file (a second parent, or a
        // stranger): never a second registration. A request to add them as a guardian, answered and
        // emailed exactly as a new registration would be (SEC-27). The family on file is asked only
        // if member services registered them and it is surely their child: whoever signed up online
        // first may be the stranger, and this person the parent. Otherwise nobody is emailed and
        // member services decide.
        const checked = await checkedFamilies(tx, dups.map((d) => d.householdId));
        const mayAsk = (d: ChildRegistration) => checked.has(d.householdId) && d.sameBirthDate;
        const dup = dups.find(mayAsk) ?? dups.find((d) => d.sameBirthDate) ?? dups[0]!;
        const family = mayAsk(dup) ? [...new Set(households.filter((m) => m.householdId === dup.householdId).map((m) => m.email!.toLowerCase()))] : [];
        const holdsSpot = !(await isFull(tx, set));
        const status = holdsSpot ? 'ENROLLED' : 'WAITLISTED';
        const token = randomBytes(32).toString('base64url');
        const ref = reference('R');
        const request = await tx.guardianRequest.create({
          data: { tenantId: req.tenantId!, enrollmentId: dup.id, householdId: dup.householdId, classId: set.id, reference: ref, firstName: b.guardian.firstName, lastName: b.guardian.lastName, email, phone: b.guardian.phone, locale: b.locale, participantName: swimmerName, participantBirthDate: new Date(b.participant.dateOfBirth), familyDetails: details, familyAsked: family.length > 0, holdsSpot, holdUntil: holdEnd(set.endsOn), tokenHash: tokenHash(token), expiresAt: new Date(now.getTime() + GUARDIAN_REQUEST_DAYS * 86_400_000) },
        });
        await tx.emailOutbox.create({ data: { tenantId: req.tenantId!, toEmail: email, template: 'signup_confirmation', locale: b.locale, params: { organization: s.name, reference: ref, participant: swimmerName, set: set.name, campaign, when, price, payment, status } } });
        const sub = (await tx.tenant.findFirstOrThrow({ select: { subdomain: true } })).subdomain;
        for (const f of family) {
          await tx.emailOutbox.create({ data: { tenantId: req.tenantId!, toEmail: f, template: 'signup_guardian_request', locale: s.locale, params: { organization: s.name, participant: swimmerName, set: set.name, requester: `${b.guardian.firstName} ${b.guardian.lastName}`, requesterEmail: email, requesterPhone: b.guardian.phone, link: appUrl(sub, `/signup/guardian?token=${token}`), days: String(GUARDIAN_REQUEST_DAYS) } } });
        }
        await audit(tx, { tenantId: req.tenantId!, actorId: null, action: 'registration.guardian_request', entity: 'GuardianRequest', entityId: request.id, after: { setId: set.id, enrollmentId: dup.id, holdsSpot, familyAsked: family.length > 0, ...consent } });
        return { reference: ref, status, priceCents: set.priceCents ?? 0 };
      }
      const participant = await createOnlineFamily(tx, req.tenantId!, { ...b.guardian, email }, new Date(b.participant.dateOfBirth), details);
      const full = await isFull(tx, set);
      const ref = reference('R');
      const e = await tx.lessonEnrollment.create({
        data: { tenantId: req.tenantId!, classId: set.id, memberId: participant.id, householdId: participant.householdId, swimmerName, safetyNote: b.participant.safetyNote || null, status: full ? 'WAITLISTED' : 'ENROLLED', active: !full, priceCents: set.priceCents ?? 0, source: 'ONLINE', reference: ref, signupKey: key },
      });
      await tx.emailOutbox.create({
        data: {
          tenantId: req.tenantId!,
          toEmail: b.guardian.email.toLowerCase(),
          template: 'signup_confirmation',
          locale: b.locale,
          params: {
            organization: s.name,
            reference: ref,
            participant: swimmerName,
            set: set.name,
            campaign,
            when,
            price,
            payment,
            status: e.status,
          },
        },
      });
      await audit(tx, { tenantId: req.tenantId!, actorId: null, action: 'registration.online', entity: 'LessonEnrollment', entityId: e.id, after: { setId: set.id, status: e.status, ...consent } });
      return { reference: ref, status: e.status, priceCents: set.priceCents ?? 0 };
    });
    res.status(201).json(out);
  }),
);

/** Start times still free on a day, in the facility's time zone. */
async function freeSlots(tx: Tx, serviceId: string, date: string) {
  const v = await tx.bookableService.findUnique({ where: { id: serviceId } });
  if (!v || !v.active) throw notFound('Service');
  const f = await tx.facility.findUniqueOrThrow({ where: { id: v.facilityId }, select: { timezone: true } });
  const day = DateTime.fromISO(date, { zone: f.timezone });
  const earliest = DateTime.now().setZone(f.timezone).startOf('day').plus({ days: v.leadDays });
  if (!day.isValid || day < earliest || !v.daysOfWeek.includes(day.weekday % 7)) return { service: v, timezone: f.timezone, slots: [] as Array<{ startMinute: number; startsAt: Date; endsAt: Date }> };
  const taken = await tx.bookingRequest.findMany({ where: { serviceId, status: { in: ['REQUESTED', 'CONFIRMED'] }, startsAt: { lt: day.endOf('day').toJSDate() }, endsAt: { gt: day.startOf('day').toJSDate() } } });
  const slots = [];
  for (let m = v.openMinute; m + v.durationMinutes <= v.closeMinute; m += v.durationMinutes) {
    const startsAt = day.startOf('day').plus({ minutes: m }).toJSDate();
    const endsAt = day.startOf('day').plus({ minutes: m + v.durationMinutes }).toJSDate();
    const overlapping = taken.filter((t) => t.startsAt < endsAt && t.endsAt > startsAt).length;
    if (overlapping < v.capacity) slots.push({ startMinute: m, startsAt, endsAt });
  }
  return { service: v, timezone: f.timezone, slots };
}

publicSignupRouter.get(
  '/public/services/:id/slots',
  requireFeature('registration'),
  h(async (req, res) => {
    const { date } = z.object({ date: isoDate }).parse(req.query);
    const out = await withTenant(req.tenantId!, async (tx) => {
      if (!(await settingsOf(tx)).enabled) throw notFound('Sign-up');
      return (await freeSlots(tx, uuid.parse(req.params.id), date)).slots.map((s) => ({ startMinute: s.startMinute }));
    });
    res.setHeader('Cache-Control', 'no-store');
    res.json(out);
  }),
);

publicSignupRouter.post(
  '/public/bookings',
  requireFeature('registration'),
  h(async (req, res) => {
    const b = humanCheck
      .extend({
        serviceId: uuid,
        date: isoDate,
        startMinute: z.number().int().min(0).max(1439),
        partySize: z.number().int().min(1).max(1000).optional(),
        contact: z.object({ name: z.string().trim().min(2).max(80), email: z.string().email().max(160), phone: z.string().trim().min(7).max(30) }),
        organization: z.string().trim().max(120).optional().default(''),
        notes: z.string().trim().max(1000).optional().default(''),
        consents: z.object({ terms: z.literal(true), privacy: z.literal(true), adult: z.literal(true, { message: 'Confirm you are an adult to book.' }) }),
        locale: z.enum(['en-CA', 'fr-CA']).default('en-CA'),
      })
      .parse(req.body);
    assertHuman(b);
    await rate(req, 'book', 10);
    const out = await withTenant(req.tenantId!, async (tx) => {
      if (!(await settingsOf(tx)).enabled) throw notFound('Sign-up');
      const { service, slots, timezone } = await freeSlots(tx, b.serviceId, b.date);
      const slot = slots.find((s) => s.startMinute === b.startMinute);
      if (!slot) throw conflict('SLOT_TAKEN', 'That time isn’t available any more. Pick another.');
      if (service.maxPartySize && b.partySize && b.partySize > service.maxPartySize) throw new HttpError(400, 'PARTY_TOO_BIG', `This booking is for up to ${service.maxPartySize} people.`);
      const ref = reference('B');
      const r = await tx.bookingRequest.create({
        data: { tenantId: req.tenantId!, serviceId: service.id, startsAt: slot.startsAt, endsAt: slot.endsAt, partySize: b.partySize ?? null, name: b.contact.name, email: b.contact.email.toLowerCase(), phone: b.contact.phone, organization: b.organization || null, notes: b.notes || null, reference: ref, locale: b.locale },
      });
      const when = DateTime.fromJSDate(slot.startsAt, { zone: timezone }).setLocale(b.locale).toLocaleString(DateTime.DATETIME_MED);
      const name = b.locale === 'fr-CA' && service.nameFr ? service.nameFr : service.name;
      await tx.emailOutbox.create({ data: { tenantId: req.tenantId!, toEmail: r.email, template: 'booking_received', locale: b.locale, params: { service: name, when, reference: ref } } });
      await audit(tx, { tenantId: req.tenantId!, actorId: null, action: 'booking.online', entity: 'BookingRequest', entityId: r.id, after: { serviceId: service.id, consents: b.consents, consentAt: new Date().toISOString() } });
      const staff = await usersWithPermission(tx, req.tenantId!, 'bookings.manage');
      await notify(tx, req.tenantId!, staff.map((userId) => ({ userId, type: 'booking_requested', params: { service: service.name, when, name: b.contact.name }, link: '/manage/bookings' })));
      return { reference: ref };
    });
    res.status(201).json(out);
  }),
);

// -------------------------------------------------------------------- Staff
export const signupRouter = Router();
signupRouter.use(['/signup', '/bookable-services', '/bookings', '/online-registrations'], requireFeature('registration'));

const settingsBody = z.object({
  enabled: z.boolean(),
  terms: z.string().trim().max(5000),
  termsFr: z.string().trim().max(5000).optional().default(''),
  payment: z.string().trim().max(1000),
  paymentFr: z.string().trim().max(1000).optional().default(''),
  privacyContact: z.string().trim().max(300).optional().default(''),
});

signupRouter.get(
  '/signup/settings',
  requirePermission('bookings.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    res.json(await withTenant(a.tenantId, async (tx) => parseSignup((await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { signupSettings: true } })).signupSettings)));
  }),
);

signupRouter.put(
  '/signup/settings',
  requirePermission('bookings.manage'),
  requireWholeOrganization('bookings.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const b = settingsBody.parse(req.body);
    if (b.enabled && !b.terms) throw new HttpError(400, 'NEEDS_TERMS', 'Add your registration terms before opening sign-up.');
    await withTenant(a.tenantId, async (tx) => {
      await tx.tenant.update({ where: { id: a.tenantId }, data: { signupSettings: b } });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'signup.settings', entity: 'Tenant', entityId: a.tenantId, after: { enabled: b.enabled } });
    });
    res.json({ ok: true });
  }),
);

const serviceBody = z.object({
  facilityId: uuid,
  name: z.string().trim().min(2).max(80),
  nameFr: z.string().trim().max(80).nullable().optional(),
  description: z.string().trim().max(1000).nullable().optional(),
  descriptionFr: z.string().trim().max(1000).nullable().optional(),
  durationMinutes: z.number().int().min(15).max(720),
  priceCents: z.number().int().min(0).max(10_000_000),
  capacity: z.number().int().min(1).max(50),
  maxPartySize: z.number().int().min(1).max(1000).nullable().optional(),
  daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  openMinute: z.number().int().min(0).max(1439),
  closeMinute: z.number().int().min(1).max(1440),
  leadDays: z.number().int().min(0).max(365),
  active: z.boolean().optional(),
});

signupRouter.get(
  '/bookable-services',
  requirePermission('bookings.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    res.json(await withTenant(a.tenantId, (tx) => tx.bookableService.findMany({ orderBy: { name: 'asc' } })));
  }),
);

signupRouter.post(
  '/bookable-services',
  requirePermission('bookings.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const b = serviceBody.parse(req.body);
    if (b.closeMinute <= b.openMinute) throw new HttpError(400, 'BAD_TIMES', 'Closing time must be after opening time.');
    const v = await withTenant(a.tenantId, (tx) => tx.bookableService.create({ data: { ...b, tenantId: a.tenantId } }));
    res.status(201).json(v);
  }),
);

signupRouter.patch(
  '/bookable-services/:id',
  requirePermission('bookings.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const id = uuid.parse(req.params.id);
    const b = serviceBody.partial().parse(req.body);
    await withTenant(a.tenantId, async (tx) => {
      const before = await tx.bookableService.findUnique({ where: { id } });
      if (!before) throw notFound('Service');
      if ((b.closeMinute ?? before.closeMinute) <= (b.openMinute ?? before.openMinute)) throw new HttpError(400, 'BAD_TIMES', 'Closing time must be after opening time.');
      await tx.bookableService.update({ where: { id }, data: b });
      // Before and after for every field sent.
      const was = before as unknown as Record<string, unknown>;
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'bookable_service.update', entity: 'BookableService', entityId: id, before: Object.fromEntries(Object.keys(b).map((k) => [k, was[k]])), after: b });
    });
    res.json({ ok: true });
  }),
);

signupRouter.get(
  '/bookings',
  requirePermission('bookings.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const out = await withTenant(a.tenantId, async (tx) => {
      const list = await tx.bookingRequest.findMany({ where: { OR: [{ status: 'REQUESTED' }, { startsAt: { gte: new Date(Date.now() - 86_400_000) } }] }, orderBy: [{ status: 'desc' }, { startsAt: 'asc' }], take: 200 });
      const services = await tx.bookableService.findMany({ select: { id: true, name: true, facilityId: true } });
      const facilities = await tx.facility.findMany({ select: { id: true, timezone: true } });
      return list.map((r) => {
        const v = services.find((s) => s.id === r.serviceId);
        // Times read in the facility's own time zone, wherever staff sit.
        return { ...r, service: v?.name ?? '', timezone: facilities.find((f) => f.id === v?.facilityId)?.timezone ?? 'America/Toronto' };
      });
    });
    res.json(out);
  }),
);

signupRouter.post(
  '/bookings/:id/decide',
  requirePermission('bookings.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const b = z.object({ decision: z.enum(['CONFIRMED', 'DECLINED', 'CANCELLED']), note: z.string().trim().max(500).optional().default('') }).parse(req.body);
    await withTenant(a.tenantId, async (tx) => {
      const r = await tx.bookingRequest.findUnique({ where: { id: uuid.parse(req.params.id) } });
      if (!r) throw notFound('Booking');
      if (r.status !== 'REQUESTED' && !(r.status === 'CONFIRMED' && b.decision === 'CANCELLED')) throw conflict('ALREADY_DECIDED', 'This booking was already handled.');
      if (b.decision === 'CANCELLED' && r.status === 'CONFIRMED') {
        // The person is told why, and only about something still to come.
        if (!b.note) throw invalid('NOTE_REQUIRED', 'Say why the booking is cancelled: the note goes in the email.');
        if (r.endsAt <= new Date()) throw conflict('BOOKING_OVER', 'This booking has already happened.');
      }
      // Only from the status just read: of two staff deciding at once, one wins and the other is told (one email).
      const { count } = await tx.bookingRequest.updateMany({ where: { id: r.id, status: r.status }, data: { status: b.decision, decidedById: a.userId, decidedAt: new Date(), decisionNote: b.note || null } });
      if (!count) throw conflict('ALREADY_DECIDED', 'This booking was already handled.');
      const v = await tx.bookableService.findUniqueOrThrow({ where: { id: r.serviceId } });
      const f = await tx.facility.findUniqueOrThrow({ where: { id: v.facilityId }, select: { timezone: true } });
      const locale = r.locale === 'fr-CA' ? 'fr-CA' : 'en-CA';
      const when = DateTime.fromJSDate(r.startsAt, { zone: f.timezone }).setLocale(locale).toLocaleString(DateTime.DATETIME_MED);
      const service = locale === 'fr-CA' && v.nameFr ? v.nameFr : v.name;
      await tx.emailOutbox.create({ data: { tenantId: a.tenantId, toEmail: r.email, template: 'booking_decided', locale, params: { service, when, reference: r.reference, confirmed: b.decision === 'CONFIRMED', decision: b.decision, note: b.note } } });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: `booking.${b.decision.toLowerCase()}`, entity: 'BookingRequest', entityId: r.id });
    });
    res.json({ ok: true });
  }),
);

/**
 * Registrations that still need payment taken: online sign-ups, and any confirmed spot with no payment on
 * file, such as a family registered at the desk and moved off the waitlist.
 */
signupRouter.get(
  '/online-registrations',
  requirePermission('members.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const out = await withTenant(a.tenantId, async (tx) => {
      const online = await tx.lessonEnrollment.findMany({ where: { source: 'ONLINE', status: { not: 'CANCELLED' } }, include: { lessonClass: true }, orderBy: { createdAt: 'desc' }, take: 200 });
      // Member services' own registrations (a family and a person on file) that are confirmed and have no payment, found in the
      // database so none drop out behind paid ones. Instructors' class-list entries (no family, no price) are never owed.
      const unpaid = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT e."id" FROM "LessonEnrollment" e
        WHERE e."source" <> 'ONLINE' AND e."status" = 'ENROLLED' AND e."householdId" IS NOT NULL AND e."memberId" IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM "Sale" s WHERE s."enrollmentId" = e."id" AND s."refundedAt" IS NULL)
        ORDER BY e."createdAt" DESC LIMIT 300`;
      const desk = await tx.lessonEnrollment.findMany({ where: { id: { in: unpaid.map((u) => u.id) } }, include: { lessonClass: true } });
      const paid = new Set((await tx.sale.findMany({ where: { enrollmentId: { in: online.map((e) => e.id) }, refundedAt: null }, select: { enrollmentId: true } })).map((p) => p.enrollmentId));
      const list = [...online, ...desk].sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime());
      return list.map((e) => ({ id: e.id, reference: e.reference, source: e.source, swimmerName: e.swimmerName, householdId: e.householdId, status: e.status, priceCents: e.priceCents, set: e.lessonClass.name, createdAt: e.createdAt, paid: paid.has(e.id) }));
    });
    res.json(out);
  }),
);

signupRouter.post(
  '/online-registrations/:id/pay',
  requirePermission('members.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const { paymentMethod } = z.object({ paymentMethod: z.enum(['CASH', 'DEBIT', 'CREDIT', 'ON_ACCOUNT', 'COMPLIMENTARY']) }).parse(req.body);
    assertMayTake(a, paymentMethod);
    await withTenant(a.tenantId, async (tx) => {
      const id = uuid.parse(req.params.id);
      // One payment per spot: two desks taking it at once wait here, and the second finds it paid.
      await tx.$queryRaw`SELECT "id" FROM "LessonEnrollment" WHERE "id" = ${id}::uuid FOR UPDATE`;
      const e = await tx.lessonEnrollment.findUnique({ where: { id }, include: { lessonClass: true } });
      if (!e || e.status !== 'ENROLLED' || !e.householdId) throw conflict('NOT_PAYABLE', 'Only confirmed spots of a family on file are paid for.');
      if (await tx.sale.count({ where: { enrollmentId: e.id, refundedAt: null } })) throw conflict('ALREADY_PAID', 'Already paid.');
      await tx.sale.create({ data: { tenantId: a.tenantId, householdId: e.householdId, memberId: e.memberId, enrollmentId: e.id, facilityId: e.lessonClass.facilityId, description: `L: ${e.lessonClass.name}${e.source === 'ONLINE' ? ` (online ${e.reference ?? ''})` : ''}`, priceCents: e.priceCents ?? 0, paymentMethod, soldById: a.userId } });
      await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'registration.paid', entity: 'LessonEnrollment', entityId: e.id });
    });
    res.json({ ok: true });
  }),
);

// ------------------------------------------------- Requests to add a guardian (SEC-27)

const CANCELLED = 'The child’s registration was cancelled or their birth date changed, so this request can’t be answered here.';

interface Subject {
  /** The child's registration now, if any: what approving adds the guardian to. */
  current: LessonEnrollment | null;
  /** The birth date now on the first registration's file isn't the one typed: another child with the same name, or a mistyped date, which only a call can tell. */
  otherChild: boolean;
}

/**
 * The child a request is about: registered by the registration it was made for or, once that is
 * cancelled, by one made since (a family that cancelled and registered again), preferably from the
 * same family's file. Found by the name typed on the request and the names now on the first file,
 * which staff may have corrected. A birth date added or corrected on a file since, that isn't the one
 * typed, counts as another child's: no guardian is added to that registration. The first file's names
 * are then followed only with the birth date typed: another request for this child, under the other
 * spelling, may have been approved already.
 */
export async function subjectOf(tx: Tx, r: GuardianRequest, first: LessonEnrollment | null | undefined): Promise<Subject> {
  if (!first) return { current: null, otherChild: false };
  const file = first.memberId ? await tx.member.findUnique({ where: { id: first.memberId } }) : null;
  const otherChild = !!file?.dateOfBirth && !!r.participantBirthDate && file.dateOfBirth.getTime() !== r.participantBirthDate.getTime();
  if (!otherChild && first.status !== 'CANCELLED') return { current: first, otherChild };
  const find = async (names: string[]) => (await registrationsOf(tx, r.classId, names, r.participantBirthDate ? iso(r.participantBirthDate) : null)).filter((d) => d.status !== 'CANCELLED');
  const typed = r.participantName ? [r.participantName] : [];
  const onFile = [first.swimmerName, ...(file ? [`${file.firstName} ${file.lastName}`] : [])];
  const since = otherChild ? [...(await find(typed)), ...(await find(onFile)).filter((d) => d.sameBirthDate)] : await find([...typed, ...onFile]);
  const id = (since.find((d) => d.memberId === first.memberId) ?? since.find((d) => d.householdId === r.householdId) ?? since.find((d) => d.sameBirthDate) ?? since[0])?.id;
  return { current: id ? await tx.lessonEnrollment.findUnique({ where: { id } }) : null, otherChild };
}

/**
 * Registers the child a request is about in the place the request holds, when the child has no
 * registration: the family cancelled theirs (the owner's decision), or the first one turned out to
 * be another child's. In the spot it kept, or its place in line. On the
 * family's file when member services made it and the birth date shows it is the same child; anything
 * else may be a stranger's file or another child's, so the person who asked gets a file of their own.
 */
async function registerInHeldPlace(tx: Tx, tenantId: string, r: GuardianRequest, first: LessonEnrollment | null, by: string): Promise<LessonEnrollment> {
  const set = await tx.lessonClass.findUniqueOrThrow({ where: { id: r.classId } });
  const onFile = first?.memberId && (await checkedFamilies(tx, [r.householdId])).has(r.householdId) ? await tx.member.findFirst({ where: { id: first.memberId, householdId: r.householdId } }) : null;
  const typed = familyDetails.safeParse(r.familyDetails).data;
  const child =
    onFile?.dateOfBirth && onFile.dateOfBirth.getTime() === r.participantBirthDate?.getTime()
      ? onFile
      : typed && r.participantBirthDate
        ? await createOnlineFamily(tx, tenantId, r, r.participantBirthDate, typed)
        : null;
  if (!child) throw conflict('REGISTRATION_CANCELLED', CANCELLED);
  // On a file of their own it is their sign-up, as if made now (signupKey). On the family's file, the
  // approved request is what recognizes them, for as long as staff leave them on it.
  const e = await tx.lessonEnrollment.create({
    data: { tenantId, classId: r.classId, memberId: child.id, householdId: child.householdId, swimmerName: `${child.firstName} ${child.lastName}`, safetyNote: child.safetyNote, status: r.holdsSpot ? 'ENROLLED' : 'WAITLISTED', active: r.holdsSpot, priceCents: set.priceCents ?? 0, source: 'ONLINE', reference: r.reference, ...(child !== onFile && r.participantName && r.participantBirthDate ? { signupKey: signupKey(r.email, r.participantName, iso(r.participantBirthDate)) } : {}), registeredById: by, createdAt: r.createdAt },
  });
  await audit(tx, { tenantId, actorId: by, action: 'registration.guardian_request_registered', entity: 'LessonEnrollment', entityId: e.id, after: { setId: r.classId, requestId: r.id, status: e.status, newFile: child !== onFile } });
  return e;
}

interface Decided extends NextInLine {
  /** The child, when approving gave them the place the request held. */
  registered: { id: string; swimmerName: string; householdId: string; status: LessonEnrollment['status'] } | null;
}

/**
 * Approves or rejects a request. Approving adds the person to the file the child is registered from
 * as a guardian and tells them; rejecting tells nobody (that would confirm to a stranger the child
 * is enrolled).
 *
 * Approving frees the spot it holds (the child has their own, and the requester is told), and so
 * does member services rejecting it, as cancelling a registration would. The family's "no" alone
 * doesn't: the requester could see a spot come back. Member services can still free that one.
 * A freed spot goes to the first in line, which is returned.
 *
 * When the family has cancelled, or a birth date on file shows the first registration is another
 * child's, the place the request holds is the child's: approving registers them in it, or moves them
 * into it if they were registered again and are waiting in line. Only member services can then: the
 * family has no say by its link any more.
 */
async function decideGuardianRequest(tx: Tx, tenantId: string, id: string, approve: boolean, by: string | null): Promise<Decided> {
  const asked = await tx.guardianRequest.findUnique({ where: { id }, select: { classId: true } });
  if (!asked) throw notFound('Request');
  await lockSpots(tx, asked.classId);
  const r = await tx.guardianRequest.findUniqueOrThrow({ where: { id } });
  const now = new Date();
  const frees = approve || by !== null;
  const done = await tx.guardianRequest.updateMany({
    where: { id, ...(by && !approve ? undecided(now) : { status: 'PENDING' }) },
    // What was typed about the family is only kept while the request can still be approved.
    data: { status: approve ? 'APPROVED' : 'REJECTED', decidedAt: now, decidedById: by, familyDetails: Prisma.DbNull, ...(frees ? { holdUntil: now } : {}) },
  });
  if (!done.count) throw conflict('ALREADY_DECIDED', 'This request was already decided.');
  const holds = r.holdUntil > now;
  const first = await tx.lessonEnrollment.findUnique({ where: { id: r.enrollmentId } });
  const { current } = await subjectOf(tx, r, first);
  // The link speaks only for the family it was sent to, while the child is registered from their file.
  if (by === null && current?.householdId !== r.householdId) throw conflict('REGISTRATION_CANCELLED', CANCELLED);
  let household = r.householdId;
  let registered: Decided['registered'] = null;
  if (approve) {
    if (!current && (!holds || !by)) throw conflict('REGISTRATION_CANCELLED', CANCELLED);
    let e = current ?? (await registerInHeldPlace(tx, tenantId, r, first, by!));
    let gaveSpot = !current;
    if (current?.status === 'WAITLISTED' && holds) {
      // Registered again since, behind the request: the child takes the request's place, not theirs.
      gaveSpot = r.holdsSpot;
      if (r.holdsSpot || r.createdAt < current.createdAt) e = await tx.lessonEnrollment.update({ where: { id: current.id }, data: r.holdsSpot ? { status: 'ENROLLED', active: true, passedLineAt: null } : { createdAt: r.createdAt } });
      if (r.holdsSpot) await audit(tx, { tenantId, actorId: by, action: 'registration.promote', entity: 'LessonEnrollment', entityId: e.id });
    }
    household = e.householdId!;
    if (gaveSpot) registered = { id: e.id, swimmerName: e.swimmerName, householdId: household, status: e.status };
    if (e.id !== r.enrollmentId) await tx.guardianRequest.update({ where: { id }, data: { enrollmentId: e.id, householdId: household } });
    const family = await tx.member.findMany({ where: { householdId: household, email: { not: null } }, select: { email: true } });
    if (!family.some((m) => m.email!.toLowerCase() === r.email)) {
      await tx.member.create({ data: { tenantId, householdId: household, role: 'GUARDIAN', firstName: r.firstName, lastName: r.lastName, email: r.email, phone: r.phone } });
    }
    const [s, set] = [await settingsOf(tx), await tx.lessonClass.findUniqueOrThrow({ where: { id: r.classId }, select: { name: true } })];
    // What is true now, after the decision: registered or in line, paid or still to pay, and the
    // registration's own reference (none when it was made at the desk).
    const owed = e.status === 'ENROLLED' && !!e.priceCents && !(await tx.sale.count({ where: { enrollmentId: e.id, refundedAt: null } }));
    const price = new Intl.NumberFormat(r.locale, { style: 'currency', currency: 'CAD' }).format((e.priceCents ?? 0) / 100);
    await tx.emailOutbox.create({ data: { tenantId, toEmail: r.email, template: 'signup_guardian_approved', locale: r.locale, params: { organization: s.name, participant: e.swimmerName, set: set.name, status: e.status, already: !!current, reference: e.reference ?? '', owed: owed ? price : '' } } });
  }
  await audit(tx, { tenantId, actorId: by, action: approve ? 'registration.guardian_approved' : 'registration.guardian_rejected', entity: 'GuardianRequest', entityId: id, after: { by: by ? 'staff' : 'family', ...(approve ? { householdId: household, familyChecked: (await checkedFamilies(tx, [household])).has(household) } : {}) } });
  if (!frees || !r.holdsSpot || !holds || registered) return { ...NOBODY, registered };
  return { ...(await promoteNext(tx, tenantId, r.classId, by)), registered };
}

/** What member services can still act on: requests waiting, and ones the family refused that keep a place. */
const undecided = (now: Date) => ({ OR: [{ status: 'PENDING' as const }, { status: 'REJECTED' as const, decidedById: null, holdUntil: { gt: now } }] });

/**
 * The family on file, by the emailed link: what is asked, while it can still be answered. Whether
 * they may be asked is checked again each time, not only when the email went out.
 */
async function requestByToken(tx: Tx, token: string) {
  const r = await tx.guardianRequest.findUnique({ where: { tokenHash: tokenHash(token) } });
  if (!r || r.status !== 'PENDING' || r.expiresAt <= new Date() || !r.familyAsked || !(await checkedFamilies(tx, [r.householdId])).has(r.householdId)) throw notFound('Request');
  return r;
}

publicSignupRouter.get(
  '/public/guardian-requests/:token',
  requireFeature('registration'),
  h(async (req, res) => {
    await rate(req, 'guardian', 30);
    const token = z.string().min(20).max(100).parse(req.params.token);
    const out = await withTenant(req.tenantId!, async (tx) => {
      const r = await requestByToken(tx, token);
      const { current: e } = await subjectOf(tx, r, await tx.lessonEnrollment.findUnique({ where: { id: r.enrollmentId } }));
      // A family that cancelled, or whose child is another one, can't answer any more, so they aren't shown who asked either.
      if (e?.householdId !== r.householdId) throw conflict('REGISTRATION_CANCELLED', CANCELLED);
      const set = await tx.lessonClass.findUniqueOrThrow({ where: { id: r.classId }, select: { name: true } });
      // The address and phone that would join the family: the name alone is whatever was typed.
      return { requester: `${r.firstName} ${r.lastName}`, email: r.email, phone: r.phone, participant: e.swimmerName, set: set.name, expiresAt: r.expiresAt };
    });
    res.setHeader('Cache-Control', 'no-store');
    res.json(out);
  }),
);

publicSignupRouter.post(
  '/public/guardian-requests/:token',
  requireFeature('registration'),
  h(async (req, res) => {
    await rate(req, 'guardian', 30);
    const token = z.string().min(20).max(100).parse(req.params.token);
    const { approve } = z.object({ approve: z.boolean() }).parse(req.body);
    await withTenant(req.tenantId!, async (tx) => {
      const r = await requestByToken(tx, token);
      const { promoted, registered } = await decideGuardianRequest(tx, req.tenantId!, r.id, approve, null);
      // Nobody from member services is watching: tell them who to call, the next in line or the child
      // moved off the waitlist into the request's spot. The answer below never does.
      const toCall = registered?.status === 'ENROLLED' ? registered : promoted;
      if (toCall) await tellPromoted(tx, req.tenantId!, r.classId, toCall);
    });
    res.json({ ok: true });
  }),
);

signupRouter.use('/guardian-requests', requireFeature('registration'));

/** Member services: requests to add a guardian still waiting, or refused by the family but keeping a place: people to call first, then newest first. */
signupRouter.get(
  '/guardian-requests',
  requirePermission('members.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const out = await withTenant(a.tenantId, async (tx) => {
      const rows = await tx.guardianRequest.findMany({ where: undecided(new Date()), orderBy: [{ spotTakenAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }], take: 200 });
      const sets = await tx.lessonClass.findMany({ where: { id: { in: rows.map((r) => r.classId) } }, select: { id: true, name: true } });
      const first = await tx.lessonEnrollment.findMany({ where: { id: { in: rows.map((r) => r.enrollmentId) } } });
      const subjects: Subject[] = [];
      for (const r of rows) subjects.push(await subjectOf(tx, r, first.find((x) => x.id === r.enrollmentId)));
      // The file a decision would touch: where the child is registered now.
      const files = rows.map((r, i) => subjects[i]!.current?.householdId ?? r.householdId);
      const [checked, people] = await Promise.all([checkedFamilies(tx, files), tx.member.findMany({ where: { householdId: { in: files } }, orderBy: { createdAt: 'asc' }, select: { id: true, householdId: true, role: true, firstName: true, lastName: true, dateOfBirth: true } })]);
      return rows.map((r, i) => {
        const { current: e, otherChild } = subjects[i]!;
        const household = files[i]!;
        const was = first.find((x) => x.id === r.enrollmentId);
        const child = people.find((m) => m.id === (e ?? was)?.memberId);
        return {
          id: r.id, reference: r.reference, requester: `${r.firstName} ${r.lastName}`, email: r.email, phone: r.phone,
          participant: e?.swimmerName ?? r.participantName ?? '', typedName: r.participantName, birthDate: r.participantBirthDate ? iso(r.participantBirthDate) : null,
          /** The child on file, beside what was typed. */
          onFile: child ? { name: `${child.firstName} ${child.lastName}`, birthDate: child.dateOfBirth ? iso(child.dateOfBirth) : null } : null,
          /** Approving would add the guardian to a child registered under another name: another spelling, or a sibling. */
          nameDiffers: !!e && !!child && !!r.participantName && nameKey(r.participantName) !== nameKey(`${child.firstName} ${child.lastName}`), set: sets.find((x) => x.id === r.classId)?.name ?? '', householdId: household,
          /** Who is on the file the child is registered from, and whether member services made that file. */
          family: people.filter((m) => m.householdId === household && m.role !== 'CHILD').map((m) => `${m.firstName} ${m.lastName}`), familyChecked: checked.has(household),
          familyAsked: r.familyAsked && !!e && household === r.householdId, familyRefused: r.status === 'REJECTED',
          /** The first registration was cancelled and there is none since: whoever the child is, approving gives them the place the request holds. */
          registrationCancelled: !e && was?.status !== 'ENROLLED' && was?.status !== 'WAITLISTED',
          /** The birth date now on file isn't the one typed: another child, whom approving registers, or a mistyped date (staff compare and call). */
          differentChild: !e && otherChild,
          /** The registered child has no birth date on file: maybe another child with the same name. */
          birthDateMissing: !!e && !child?.dateOfBirth, holdsSpot: r.holdsSpot,
          /** The desk gave the spot it held to another child: the person who asked was told the child is registered. */
          spotTakenAt: r.spotTakenAt,
          /** Whether the child has a spot of their own (ENROLLED), waits in line, or isn't registered (null). */
          childStatus: e?.status ?? null,
          createdAt: r.createdAt, expiresAt: r.expiresAt,
        };
      });
    });
    res.json(out);
  }),
);

signupRouter.post(
  '/guardian-requests/:id/:decision',
  requirePermission('members.manage'),
  h(async (req, res) => {
    const a = authOf(req);
    const id = uuid.parse(req.params.id);
    const decision = z.enum(['approve', 'reject']).parse(req.params.decision);
    const next = await withTenant(a.tenantId, (tx) => decideGuardianRequest(tx, a.tenantId, id, decision === 'approve', a.userId));
    // Who has the spot it freed, as when a registration is cancelled (members.ts).
    res.json({ ok: true, ...next });
  }),
);
