/**
 * Who gets a program's spot when one frees. A request to add a guardian (SEC-27) that would have
 * been waitlisted as a new sign-up stands in the same line: skipping it would put the spot back on
 * the public page, which only happens when the named child was already enrolled.
 */
import { type Tx, audit } from '../../lib/db.js';

export interface NextInLine {
  /** A registration that now has the spot: member services call the family and take payment. */
  promoted: { id: string; swimmerName: string; householdId: string | null } | null;
  /** A request that now holds the spot: nobody to call and nothing to pay, only a request to decide. */
  heldByRequest: { id: string; requester: string; participant: string } | null;
}
export const NOBODY: NextInLine = { promoted: null, heldByRequest: null };

/** One change at a time to who has a program's spots. Taken before any registration or request row. */
export async function lockSpots(tx: Tx, classId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "LessonClass" WHERE "id" = ${classId}::uuid FOR NO KEY UPDATE`;
}

/**
 * Gives a freed spot to the first in line, by when they signed up. A request keeps its place until
 * it's approved or member services reject it (its hold then ends): the family's own "no" doesn't
 * take it out of the line, as nothing would take out a stranger's registration. Call lockSpots first.
 */
export async function promoteNext(tx: Tx, tenantId: string, classId: string, actorId: string | null): Promise<NextInLine> {
  const [reg, ask] = await Promise.all([
    tx.lessonEnrollment.findFirst({ where: { classId, status: 'WAITLISTED' }, orderBy: { createdAt: 'asc' } }),
    tx.guardianRequest.findFirst({ where: { classId, holdsSpot: false, holdUntil: { gt: new Date() } }, orderBy: { createdAt: 'asc' } }),
  ]);
  if (ask && (!reg || ask.createdAt < reg.createdAt)) {
    await tx.guardianRequest.update({ where: { id: ask.id }, data: { holdsSpot: true } });
    await audit(tx, { tenantId, actorId, action: 'registration.guardian_request_spot', entity: 'GuardianRequest', entityId: ask.id });
    const child = await tx.lessonEnrollment.findUnique({ where: { id: ask.enrollmentId }, select: { swimmerName: true } });
    return { promoted: null, heldByRequest: { id: ask.id, requester: `${ask.firstName} ${ask.lastName}`, participant: child?.swimmerName ?? '' } };
  }
  if (!reg) return NOBODY;
  await tx.lessonEnrollment.update({ where: { id: reg.id }, data: { status: 'ENROLLED', active: true } });
  await audit(tx, { tenantId, actorId, action: 'registration.promote', entity: 'LessonEnrollment', entityId: reg.id });
  return { promoted: { id: reg.id, swimmerName: reg.swimmerName, householdId: reg.householdId }, heldByRequest: null };
}
