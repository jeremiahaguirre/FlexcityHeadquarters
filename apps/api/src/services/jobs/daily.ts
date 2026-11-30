/**
 * Recurring jobs. Each one is idempotent: running it twice in a row changes
 * nothing the second time, so overlapping or retried runs are safe.
 */
import type { Tx } from '../../lib/db.js';
import type { Permission } from '../../auth/permissions.js';
import { type Holder, notify, permissionHolders, reaching, safetyRecipients } from '../notifications/notifier.js';
import { anonymizeUser } from '../privacy/erasure.js';
import { loadScoreInputs, reliabilityPolicy, scoreOf } from '../reliability/load.js';
import { reviewList } from '../people/reviewList.js';
import { overdueRotations } from '../ops/rotation.js';

const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const dayStart = (iso: string) => new Date(`${iso}T00:00:00Z`);

/** Nightly: store each active person's advisory reliability score. */
export async function recomputeReliability(tx: Tx, now = new Date()): Promise<number> {
  const policy = await reliabilityPolicy(tx);
  const [users, inputs] = await Promise.all([
    tx.user.findMany({ where: { status: 'ACTIVE', anonymizedAt: null }, select: { id: true, reliabilityScore: true } }),
    loadScoreInputs(tx, null, policy, now),
  ]);
  let changed = 0;
  for (const u of users) {
    const { score } = scoreOf(inputs.get(u.id), policy, now);
    if (score !== u.reliabilityScore) {
      await tx.user.update({ where: { id: u.id }, data: { reliabilityScore: score } });
      changed++;
    }
  }
  return changed;
}

/**
 * Missed shifts: a published shift that ended at least an hour ago with no punch
 * for it, while the person had no time off covering it. Supervisors can excuse
 * a mistaken one (forgot to punch but worked), and punch review can add the punch.
 */
export async function detectNoShows(tx: Tx, now = new Date()): Promise<number> {
  const shifts = await tx.shift.findMany({
    where: { status: 'PUBLISHED', userId: { not: null }, endsAt: { gte: new Date(now.getTime() - 48 * 3_600_000), lte: new Date(now.getTime() - 3_600_000) } },
    select: { id: true, tenantId: true, userId: true, startsAt: true, endsAt: true },
  });
  let created = 0;
  for (const s of shifts) {
    const userId = s.userId!;
    const [already, punch, leave] = await Promise.all([
      tx.reliabilityEvent.findFirst({ where: { userId, sourceId: s.id }, select: { id: true } }),
      tx.timePunch.findFirst({
        where: { userId, OR: [{ shiftId: s.id }, { clockIn: { lt: s.endsAt }, OR: [{ clockOut: null }, { clockOut: { gt: s.startsAt } }] }] },
        select: { id: true },
      }),
      tx.timeOffRequest.findFirst({ where: { userId, status: { in: ['APPROVED', 'PENDING'] }, startsAt: { lt: s.endsAt }, endsAt: { gt: s.startsAt } }, select: { id: true } }),
    ]);
    if (already || punch || leave) continue;
    await tx.reliabilityEvent.create({ data: { tenantId: s.tenantId, userId, type: 'NO_SHOW', occurredAt: s.startsAt, sourceId: s.id } });
    created++;
  }
  return created;
}

/**
 * The holders of a permission in each organization a job touches, looked up once per run
 * (permissionHolders: switched-off features and department scope included).
 */
function holdersCache(tx: Tx, permission: Permission) {
  const seen = new Map<string, Promise<Holder[]>>();
  return (tenantId: string) => {
    let h = seen.get(tenantId);
    if (!h) seen.set(tenantId, (h = permissionHolders(tx, tenantId, permission)));
    return h;
  };
}

/**
 * Flags people for review when their facts cross a threshold, and tells whoever reads reliability
 * for that person (HR, and supervisors whose departments include them) once, not every night.
 * Clears the flag when things improve.
 */
export async function flagForReview(tx: Tx, now = new Date()): Promise<number> {
  const rows = await reviewList(tx, now);
  const reviewers = holdersCache(tx, 'reliability.read');
  let flagged = 0;
  for (const r of rows) {
    const substantive = r.review.flags.some((f) => f.code !== 'UNSIGNED_RECORD');
    if (substantive && !r.flaggedSince) {
      await tx.user.update({ where: { id: r.id }, data: { reviewFlaggedAt: now } });
      const to = await reaching(tx, await reviewers(r.tenantId), { userId: r.id });
      await notify(
        tx,
        r.tenantId,
        to.filter((id) => id !== r.id).map((userId) => ({ userId, type: 'review_needed', params: { name: r.name }, link: `/manage/staff/person?id=${r.id}` })),
      );
      flagged++;
    } else if (!substantive && r.flaggedSince) {
      await tx.user.update({ where: { id: r.id }, data: { reviewFlaggedAt: null } });
    }
  }
  return flagged;
}

/**
 * Every minute: when a rotation is overdue, tell whoever runs the deck (deck.rotate) and is clocked
 * in at that facility, or, if none is, everyone who runs the deck there (safetyRecipients: never
 * nobody); and the guard on the chair. Once per rotation.
 */
export async function rotationAlerts(tx: Tx, now = new Date()): Promise<number> {
  const due = await overdueRotations(tx, now);
  const runners = holdersCache(tx, 'deck.rotate');
  for (const log of due) {
    const atFacility = await reaching(tx, await runners(log.tenantId), { facilityId: log.facilityId });
    const clockedIn = new Set((await tx.timePunch.findMany({ where: { facilityId: log.facilityId, clockOut: null }, select: { userId: true } })).map((p) => p.userId));
    const onDuty = atFacility.filter((id) => clockedIn.has(id));
    const to = onDuty.length ? onDuty : atFacility.length ? atFacility : await safetyRecipients(tx, log.tenantId, ['deck.rotate'], [log.userId], { facilityId: log.facilityId });
    const station = log.stationId ? await tx.deckStation.findUnique({ where: { id: log.stationId }, select: { name: true } }) : null;
    // Leads run the rotation on Deck; the guard still on the station opens Today (they can't open Deck).
    const leadsTo = new Set(to);
    await notify(tx, log.tenantId, [...new Set([...to, log.userId])].map((userId) => ({ userId, type: 'rotation_overdue', params: { station: station?.name ?? '' }, link: leadsTo.has(userId) ? '/deck' : '/today' })));
    await tx.rotationLog.update({ where: { id: log.id }, data: { overdueNotifiedAt: now } });
  }
  return due.length;
}

/** Daily: onboarding checks and training expiring within 30 days, once per record, to the person and HR. */
export async function onboardingReminders(tx: Tx, now = new Date()): Promise<number> {
  const soon = new Date(now.getTime() + 30 * 86_400_000);
  const due = await tx.onboardingRecord.findMany({
    where: { status: 'COMPLETE', reminderSentAt: null, expiresOn: { not: null, lte: soon }, user: { status: 'ACTIVE', anonymizedAt: null } },
    include: { item: { select: { name: true, archivedAt: true } }, user: { select: { firstName: true, lastName: true } } },
    orderBy: { recordedAt: 'desc' },
  });
  // Only the latest record per person and item (an older one may already be renewed).
  const seen = new Set<string>();
  const hrHolders = holdersCache(tx, 'onboarding.hr');
  let sent = 0;
  for (const r of due) {
    const k = `${r.userId}|${r.itemId}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const newer = await tx.onboardingRecord.findFirst({ where: { userId: r.userId, itemId: r.itemId, recordedAt: { gt: r.recordedAt } }, select: { id: true } });
    if (newer || r.item.archivedAt) continue;
    const params = { item: r.item.name, date: r.expiresOn!.toISOString().slice(0, 10), name: `${r.user.firstName} ${r.user.lastName}` };
    const hr = await reaching(tx, await hrHolders(r.tenantId), { userId: r.userId });
    await notify(tx, r.tenantId, [{ userId: r.userId, type: 'onboarding_expiring', params, link: '/profile' }, ...hr.map((userId) => ({ userId, type: 'staff_onboarding_expiring', params, link: `/manage/onboarding?user=${r.userId}` }))]);
    await tx.onboardingRecord.update({ where: { id: r.id }, data: { reminderSentAt: now } });
    sent++;
  }
  return sent;
}

/** Daily: accommodation reviews due within 7 days, once, to HR. */
export async function accommodationReviews(tx: Tx, now = new Date()): Promise<number> {
  const due = await tx.accommodationCase.findMany({
    where: { status: 'ACTIVE', reviewNotifiedAt: null, reviewOn: { not: null, lte: new Date(now.getTime() + 7 * 86_400_000) } },
    include: { user: { select: { firstName: true, lastName: true } } },
  });
  const hrHolders = holdersCache(tx, 'accommodation.manage');
  for (const c of due) {
    const hr = await reaching(tx, await hrHolders(c.tenantId), { userId: c.userId });
    await notify(tx, c.tenantId, hr.map((userId) => ({ userId, type: 'accommodation_review', params: { name: `${c.user.firstName} ${c.user.lastName}`, date: c.reviewOn!.toISOString().slice(0, 10) }, link: `/manage/staff/person?id=${c.userId}` })));
    await tx.accommodationCase.update({ where: { id: c.id }, data: { reviewNotifiedAt: now } });
  }
  return due.length;
}

export const REMINDER_DAYS = [90, 60, 30, 7] as const;

/** Certification reminders at 90/60/30/7 days; whoever verifies that person's certificates hears at 30 and 7. */
export async function certificationReminders(tx: Tx, now = new Date()): Promise<number> {
  let sent = 0;
  const verifiers = holdersCache(tx, 'certs.verify');
  for (const days of REMINDER_DAYS) {
    const target = isoDay(new Date(now.getTime() + days * 86_400_000));
    const certs = await tx.userCertification.findMany({
      where: { expiryDate: dayStart(target), verifiedAt: { not: null }, user: { status: 'ACTIVE', anonymizedAt: null } },
      include: { certification: { select: { name: true } }, user: { select: { firstName: true, lastName: true } } },
    });
    for (const c of certs) {
      const already = await tx.notification.findFirst({ where: { userId: c.userId, type: 'cert_expiring', params: { equals: { userCertificationId: c.id, days, certification: c.certification.name, expiryDate: target } } } });
      if (already) continue;
      const params = { userCertificationId: c.id, days, certification: c.certification.name, expiryDate: target };
      const supervisors = days <= 30 ? (await reaching(tx, await verifiers(c.tenantId), { userId: c.userId })).filter((id) => id !== c.userId) : [];
      await notify(tx, c.tenantId, [
        { userId: c.userId, type: 'cert_expiring', params, link: '/profile', email: 'cert_expiring' },
        ...(days <= 30
          ? supervisors.map((id) => ({ userId: id, type: 'staff_cert_expiring', params: { ...params, name: `${c.user.firstName} ${c.user.lastName}` }, link: '/manage/certifications' }))
          : []),
      ]);
      sent++;
    }
  }
  return sent;
}

/** Nudge anyone still clocked in 14 hours after clocking in (once per punch). */
export async function forgottenClockOuts(tx: Tx, now = new Date()): Promise<number> {
  const open = await tx.timePunch.findMany({ where: { clockOut: null, clockIn: { lt: new Date(now.getTime() - 14 * 3_600_000) } } });
  let n = 0;
  for (const p of open) {
    const already = await tx.notification.findFirst({ where: { userId: p.userId, type: 'forgot_clock_out', params: { equals: { punchId: p.id } } } });
    if (already) continue;
    await notify(tx, p.tenantId, [{ userId: p.userId, type: 'forgot_clock_out', params: { punchId: p.id }, link: '/timeclock' }]);
    n++;
  }
  return n;
}

/** Anonymize people whose payroll retention has ended. */
export async function anonymizeDue(tx: Tx, now = new Date()): Promise<number> {
  const due = await tx.user.findMany({ where: { anonymizedAt: null, erasureDueAt: { lte: dayStart(isoDay(now)) } }, select: { id: true, tenantId: true } });
  for (const u of due) await anonymizeUser(tx, u.tenantId, null, u.id);
  return due.length;
}
