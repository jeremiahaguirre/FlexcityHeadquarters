/**
 * Who has a program's spots, and who gets one when it frees. Everything that gives, frees or counts
 * a spot (online sign-up, the desk, class lists, cancelling, deciding a request, a set's size) takes
 * lockSpots first and counts with spotsTaken, so while anyone waits in line no spot is free.
 *
 * A request to add a guardian (SEC-27) that would have been waitlisted as a new sign-up stands in
 * the same line: skipping it would put the spot back on the public page, which only happens when
 * the named child was already enrolled.
 *
 * Member services may put a child ahead of the line on purpose, with a reason (passLine in
 * routes/members.ts): into a spot a request holds, or else first in line for the next free one.
 */
import type { GuardianRequest, LessonEnrollment, Prisma } from '../../generated/prisma/client.js';
import { type Tx, audit } from '../../lib/db.js';
import { notify, usersWithPermission } from '../notifications/notifier.js';

export interface NextInLine {
  /** A registration that now has the spot: member services call the family and take payment. */
  promoted: { id: string; swimmerName: string; householdId: string | null } | null;
  /** A request that now holds the spot: nobody to call and nothing to pay, only a request to decide. */
  heldByRequest: { id: string; requester: string; participant: string } | null;
}
export const NOBODY: NextInLine = { promoted: null, heldByRequest: null };

/** One change at a time to who has a program's spots. Taken before reading the set, or any registration or request row. */
export async function lockSpots(tx: Tx, classId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "LessonClass" WHERE "id" = ${classId}::uuid FOR NO KEY UPDATE`;
}

/** Spots held by requests to add a guardian, for as long as a registration would keep one (holdEnd). */
export async function heldSpots(tx: Tx, classIds: string[]): Promise<Map<string, number>> {
  const held = await tx.guardianRequest.groupBy({ by: ['classId'], where: { classId: { in: classIds }, holdsSpot: true, holdUntil: { gt: new Date() } }, _count: true });
  return new Map(held.map((r) => [r.classId, r._count]));
}

/**
 * Spots taken in a program: confirmed registrations, plus requests to add a guardian that would
 * have taken a spot, held as long as a registration keeps one: until the program ends (when the
 * page stops listing it, see ended in signup.ts), or it's approved, or member services reject it,
 * as cancelling would free it. The sign-up page then moves exactly as it would for a new
 * registration, so it never shows whether a named child was already there.
 */
export async function spotsTaken(tx: Tx, classIds: string[]): Promise<Map<string, number>> {
  const [enrolled, out] = await Promise.all([
    tx.lessonEnrollment.groupBy({ by: ['classId'], where: { classId: { in: classIds }, status: 'ENROLLED' }, _count: true }),
    heldSpots(tx, classIds),
  ]);
  for (const r of enrolled) out.set(r.classId, (out.get(r.classId) ?? 0) + r._count);
  return out;
}

/** Whether a newcomer waits in line. Call lockSpots first. */
export async function isFull(tx: Tx, set: { id: string; maxSwimmers: number }): Promise<boolean> {
  return ((await spotsTaken(tx, [set.id])).get(set.id) ?? 0) >= set.maxSwimmers;
}

/** When a request's hold ends on its own: the day after the program's last day. */
export const holdEnd = (endsOn: Date) => new Date(endsOn.getTime() + 86_400_000);

/** A name as compared to find the same person: "Jean-Luc ROY", "jean luc roy" and "Jéan-Luc Roy" are one. */
export const nameKey = (name: string) => {
  const plain = name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  return plain.replace(/[^\p{L}\p{N}]+/gu, ' ').trim() || plain.trim();
};

export interface ChildRegistration {
  id: string;
  status: 'ENROLLED' | 'WAITLISTED' | 'CANCELLED';
  memberId: string;
  householdId: string;
  /** False when a birth date is missing, so the shared name may be another child's. */
  sameBirthDate: boolean;
}

/**
 * A child's registrations in a set, cancelled ones included, oldest first, however they were made
 * (online or at the desk): the same name (any of `names`), as registered or as now corrected on the
 * family's file, and the same birth date. A registration whose birth date (or the one given) is missing counts
 * too, marked: nothing shows it is another child. Class-list entries typed by an instructor have
 * no family on file and aren't compared.
 */
export async function registrationsOf(tx: Tx, classId: string, names: string[], dateOfBirth: string | null): Promise<ChildRegistration[]> {
  const all = await tx.lessonEnrollment.findMany({ where: { classId, memberId: { not: null }, householdId: { not: null } }, select: { id: true, status: true, swimmerName: true, memberId: true, householdId: true }, orderBy: { createdAt: 'asc' } });
  const members = new Map((await tx.member.findMany({ where: { id: { in: all.map((d) => d.memberId!) } }, select: { id: true, firstName: true, lastName: true, dateOfBirth: true } })).map((m) => [m.id, m]));
  const keys = new Set(names.map(nameKey));
  return all.flatMap((d) => {
    const m = members.get(d.memberId!);
    if (!keys.has(nameKey(d.swimmerName)) && !(m && keys.has(nameKey(`${m.firstName} ${m.lastName}`)))) return [];
    const born = m?.dateOfBirth?.toISOString().slice(0, 10);
    if (born && dateOfBirth && born !== dateOfBirth) return [];
    return [{ id: d.id, status: d.status, memberId: d.memberId!, householdId: d.householdId!, sameBirthDate: !!born && !!dateOfBirth }];
  });
}

export type InLine = { reg: LessonEnrollment; ask?: undefined } | { ask: GuardianRequest; reg?: undefined };
/** Registrations waiting, first in line first: one staff put ahead, the latest first, then by when they signed up. */
export const LINE_ORDER: Prisma.LessonEnrollmentOrderByWithRelationInput[] = [{ passedLineAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'asc' }];

/** Everyone waiting for a spot, first in line first: registrations and requests together. */
export async function lineOf(tx: Tx, classId: string): Promise<InLine[]> {
  const [regs, asks] = await Promise.all([
    tx.lessonEnrollment.findMany({ where: { classId, status: 'WAITLISTED' }, orderBy: LINE_ORDER }),
    tx.guardianRequest.findMany({ where: { classId, holdsSpot: false, holdUntil: { gt: new Date() } }, orderBy: { createdAt: 'asc' } }),
  ]);
  const rest: InLine[] = [...regs.filter((r) => !r.passedLineAt).map((reg) => ({ reg })), ...asks.map((ask) => ({ ask }))];
  const since = (x: InLine) => (x.reg ?? x.ask).createdAt.getTime();
  return [...regs.filter((r) => r.passedLineAt).map((reg) => ({ reg })), ...rest.sort((x, y) => since(x) - since(y))];
}

/**
 * Gives a free spot, if there is one, to the first in line (lineOf). A request keeps
 * its place until it's approved or member services reject it (its hold then ends): the family's own
 * "no" doesn't take it out of the line, as nothing would take out a stranger's registration. Call
 * lockSpots first.
 */
export async function promoteNext(tx: Tx, tenantId: string, classId: string, actorId: string | null): Promise<NextInLine> {
  const set = await tx.lessonClass.findUnique({ where: { id: classId }, select: { id: true, maxSwimmers: true } });
  if (!set || (await isFull(tx, set))) return NOBODY;
  const { reg, ask } = (await lineOf(tx, classId))[0] ?? {};
  if (ask) {
    await tx.guardianRequest.update({ where: { id: ask.id }, data: { holdsSpot: true, spotTakenAt: null } });
    await audit(tx, { tenantId, actorId, action: 'registration.guardian_request_spot', entity: 'GuardianRequest', entityId: ask.id });
    const child = await tx.lessonEnrollment.findUnique({ where: { id: ask.enrollmentId }, select: { swimmerName: true } });
    return { promoted: null, heldByRequest: { id: ask.id, requester: `${ask.firstName} ${ask.lastName}`, participant: child?.swimmerName ?? '' } };
  }
  if (!reg) return NOBODY;
  await tx.lessonEnrollment.update({ where: { id: reg.id }, data: { status: 'ENROLLED', active: true, passedLineAt: null } });
  await audit(tx, { tenantId, actorId, action: 'registration.promote', entity: 'LessonEnrollment', entityId: reg.id });
  return { promoted: { id: reg.id, swimmerName: reg.swimmerName, householdId: reg.householdId }, heldByRequest: null };
}

/** Tells member services who to call for payment, when nobody there moved them in. */
export async function tellPromoted(tx: Tx, tenantId: string, classId: string, promoted: NonNullable<NextInLine['promoted']>): Promise<void> {
  const set = await tx.lessonClass.findUniqueOrThrow({ where: { id: classId }, select: { name: true } });
  const staff = await usersWithPermission(tx, tenantId, 'members.manage');
  await notify(tx, tenantId, staff.map((userId) => ({ userId, type: 'waitlist_promoted', params: { name: promoted.swimmerName, set: set.name }, link: promoted.householdId ? `/members?id=${promoted.householdId}` : '/members' })));
}
