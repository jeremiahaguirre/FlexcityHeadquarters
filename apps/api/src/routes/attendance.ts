/** Availability, time-off requests and decisions, and punches (a person's own and the supervisor review). */
import { Router } from 'express';
import { assertUserInScope, peopleWhere, shiftInScope, userInScope } from '../services/people/scope.js';
import { z } from 'zod';
import { authOf, requirePermission } from '../auth/middleware.js';
import { withTenant } from '../lib/db.js';
import { HttpError, badRequest, forbidden, invalid, notFound } from '../lib/errors.js';
import { dispatchSoon, recordEvents, withEvents } from '../lib/events.js';
import { atLocal, localIso, localTime } from '../lib/time.js';
import { assertLeavePeriodOpen, cancelTimeOff, decideTimeOff, replaceAvailability, requestTimeOff, reviseTimeOff } from '../services/people/timeOff.js';
import { chainOf } from '../services/people/leaveTypes.js';
import type { AuthContext } from '../auth/middleware.js';
import { correctedBy, decidePunches, punchVariance } from '../services/timeclock/review.js';
import { addPunch } from '../services/timeclock/punches.js';
import { teamOf, teamQuery } from '../services/people/reporting.js';
import { confirmAvailability } from '../services/scheduling/fillRun.js';
import { h } from './context.js';

export const attendanceRouter = Router();
const uuid = z.string().uuid();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const window = z.object({ dayOfWeek: z.number().int().min(0).max(6), startMinute: z.number().int().min(0).max(1439), endMinute: z.number().int().min(1).max(1440) });

// ------------------------------------------------------------ Availability
attendanceRouter.get(
  '/me/availability',
  h(async (req, res) => {
    const a = authOf(req);
    const today = new Date(new Date().toISOString().slice(0, 10));
    const rows = await withTenant(a.tenantId, (tx) =>
      tx.availability.findMany({
        where: { userId: a.userId, OR: [{ effectiveTo: null }, { effectiveTo: { gte: today } }] },
        orderBy: [{ effectiveFrom: 'asc' }, { dayOfWeek: 'asc' }, { startMinute: 'asc' }],
      }),
    );
    res.json(rows.map((r) => ({ ...r, effectiveFrom: r.effectiveFrom.toISOString().slice(0, 10), effectiveTo: r.effectiveTo?.toISOString().slice(0, 10) ?? null })));
  }),
);

attendanceRouter.put(
  '/me/availability',
  requirePermission('availability.self'),
  h(async (req, res) => {
    const a = authOf(req);
    const body = z.object({ effectiveFrom: isoDate, windows: z.array(window).max(42) }).parse(req.body);
    const rows = await withTenant(a.tenantId, async (tx) => {
      const out = await replaceAvailability(tx, a.tenantId, a.userId, body.effectiveFrom, body.windows);
      // Updating availability counts as keeping it current through the planning window.
      await confirmAvailability(tx, a.tenantId, a.userId, 'availability.update');
      return out;
    });
    res.json(rows);
  }),
);

attendanceRouter.get(
  '/users/:id/availability',
  requirePermission('schedule.write'),
  h(async (req, res) => {
    const a = authOf(req);
    const today = new Date(new Date().toISOString().slice(0, 10));
    res.json(
      await withTenant(a.tenantId, async (tx) =>
        (await assertUserInScope(tx, a, uuid.parse(req.params.id)), tx).availability.findMany({
          where: { userId: uuid.parse(req.params.id), OR: [{ effectiveTo: null }, { effectiveTo: { gte: today } }] },
          orderBy: [{ dayOfWeek: 'asc' }, { startMinute: 'asc' }],
        }),
      ),
    );
  }),
);

// ---------------------------------------------------------------- Time off
/** What a time-off list shows of each request's kind of leave (with its chain, for "waiting for HR"). */
const LEAVE_TYPE_BRIEF = { id: true, code: true, name: true, nameFr: true, system: true, protectedLeave: true, approvalChain: true } as const;
const timeOffType = z.enum(['VACATION', 'SICK', 'PROTECTED_LEAVE', 'UNPAID_PERSONAL', 'OTHER', 'LIEU']);

attendanceRouter.get(
  '/me/time-off',
  h(async (req, res) => {
    const a = authOf(req);
    res.json(await withTenant(a.tenantId, (tx) => tx.timeOffRequest.findMany({ where: { userId: a.userId }, orderBy: { startsAt: 'desc' }, take: 100, include: { leaveType: { select: LEAVE_TYPE_BRIEF } } })));
  }),
);

attendanceRouter.post(
  '/me/time-off',
  requirePermission('timeoff.self'),
  h(async (req, res) => {
    const a = authOf(req);
    // A system type by `type`, or the organization's own by `leaveTypeId`.
    const body = z
      .object({ type: timeOffType.optional(), leaveTypeId: uuid.optional(), startsAt: z.coerce.date(), endsAt: z.coerce.date(), note: z.string().max(500).nullable().optional() })
      .refine((b) => !!b.type !== !!b.leaveTypeId, 'Send a type or a leaveTypeId.')
      .parse(req.body);
    const out = await withTenant(a.tenantId, (tx) => withEvents(tx, requestTimeOff(tx, a.tenantId, a.userId, body)));
    dispatchSoon(a.tenantId);
    res.status(201).json({ request: out.request, affectedShifts: out.affectedShifts });
  }),
);

attendanceRouter.post(
  '/me/time-off/:id/cancel',
  h(async (req, res) => {
    const a = authOf(req);
    const out = await withTenant(a.tenantId, (tx) => withEvents(tx, cancelTimeOff(tx, a.userId, uuid.parse(req.params.id))));
    if (out.events.length) dispatchSoon(a.tenantId);
    res.json({ ...out.request, restoredShifts: out.restoredShifts, takenShifts: out.takenShifts });
  }),
);

/** Supervisors approve time off; HR leave administrators manage it once approved. */
const LEAVE_ADMIN = ['timeoff.approve', 'leave.manage'] as const;
const canManageLeave = (a: AuthContext) => LEAVE_ADMIN.some((p) => a.permissions.has(p));
// Two weeks back, counted from local midnight anywhere in Canada.
const PAST_LIMIT_MS = 15 * 86_400_000;

/** Approved time off changed after the fact: ended early or cancelled (reason required, audited, the person told). */
attendanceRouter.post(
  '/time-off/:id/revise',
  h(async (req, res) => {
    const a = authOf(req);
    if (!canManageLeave(a)) throw forbidden();
    const id = uuid.parse(req.params.id);
    const body = z.object({ action: z.enum(['END_EARLY', 'CANCEL']), endsAt: z.coerce.date().optional(), reason: z.string().trim().min(3).max(500) }).parse(req.body);
    const out = await withTenant(a.tenantId, async (tx) => {
      const r = await tx.timeOffRequest.findUnique({ where: { id }, select: { userId: true } });
      if (r) await assertUserInScope(tx, a, r.userId);
      return withEvents(tx, reviseTimeOff(tx, { userId: a.userId, tenantId: a.tenantId }, id, body));
    });
    dispatchSoon(a.tenantId);
    res.json({ status: out.status, endsAt: out.endsAt, restoredShifts: out.restoredShifts, takenShifts: out.takenShifts });
  }),
);

/**
 * A supervisor or HR records time off for someone (they called in sick, or HR enters a leave): saved
 * as approved by the person recording it, with the usual effects (shifts released to the board, the
 * person told). Up to two weeks in the past.
 */
attendanceRouter.post(
  '/users/:id/time-off',
  h(async (req, res) => {
    const a = authOf(req);
    if (!canManageLeave(a)) throw forbidden();
    const userId = uuid.parse(req.params.id);
    const body = z.object({ type: timeOffType, startsAt: z.coerce.date(), endsAt: z.coerce.date(), note: z.string().trim().max(500).nullable().optional() }).parse(req.body);
    if (userId === a.userId) throw new HttpError(403, 'OWN_REQUEST', 'You can’t approve your own time off. Request it on your Time off page.');
    if (body.startsAt.getTime() < Date.now() - PAST_LIMIT_MS) throw new HttpError(400, 'TIME_OFF_TOO_OLD', 'Time off more than two weeks ago can’t be recorded here.');
    const out = await withTenant(a.tenantId, async (tx) => {
      await assertUserInScope(tx, a, userId);
      const person = await tx.user.findUnique({ where: { id: userId }, select: { status: true } });
      if (!person || person.status !== 'ACTIVE') throw invalid('PERSON_NOT_ACTIVE', 'They aren’t an active member of staff.');
      await assertLeavePeriodOpen(tx, userId, body.startsAt, body.endsAt);
      // Recorded, not requested: no "request waiting" notices to approvers.
      const made = await requestTimeOff(tx, a.tenantId, userId, { ...body, note: body.note ?? null });
      const decided = await withEvents(tx, decideTimeOff(tx, { userId: a.userId, tenantId: a.tenantId }, made.request.id, 'APPROVE', body.note ?? null));
      return { id: made.request.id, reopenedShifts: decided.reopenedShifts };
    });
    dispatchSoon(a.tenantId);
    res.status(201).json({ id: out.id, status: 'APPROVED', reopenedShifts: out.reopenedShifts });
  }),
);

/** Approvers, and HR (leave.manage) for the HR steps of a leave type's approval chain. */
const decidesTimeOff = (a: { permissions: ReadonlySet<string> }) => {
  if (!a.permissions.has('timeoff.approve') && !a.permissions.has('leave.manage')) throw forbidden();
};

attendanceRouter.get(
  '/time-off',
  h(async (req, res) => {
    const a = authOf(req);
    decidesTimeOff(a);
    const q = z.object({ status: z.enum(['PENDING', 'APPROVED', 'DENIED', 'CANCELLED']).default('PENDING'), team: teamQuery }).parse(req.query);
    const rows = await withTenant(a.tenantId, async (tx) => {
      const team = q.team ? await teamOf(tx, a.userId) : null;
      const list = await tx.timeOffRequest.findMany({
        // Never their own request: someone else decides it.
        // Approved: what is still to come or under way (to end early or cancel).
        where: { status: q.status, ...(q.status === 'APPROVED' ? { endsAt: { gt: new Date() } } : {}), user: peopleWhere(a.scope), userId: team ? { in: team, not: a.userId } : { not: a.userId } },
        include: { user: { select: { id: true, firstName: true, lastName: true } }, leaveType: { select: LEAVE_TYPE_BRIEF } },
        orderBy: { startsAt: 'asc' },
        take: 200,
      });
      // Someone who manages leave but doesn't approve time off sees only requests waiting for an HR step.
      const shown = a.permissions.has('timeoff.approve') ? list : list.filter((r) => chainOf(r.leaveType ?? { approvalChain: [] })[r.approvalStep] === 'HR');
      return Promise.all(
        shown.map(async (r) => ({
          ...r,
          user: { id: r.user.id, name: `${r.user.firstName} ${r.user.lastName}` },
          affectedShifts: await tx.shift.count({ where: { userId: r.userId, status: 'PUBLISHED', startsAt: { lt: r.endsAt }, endsAt: { gt: r.startsAt } } }),
        })),
      );
    });
    res.json(rows);
  }),
);

attendanceRouter.post(
  '/time-off/:id/decision',
  h(async (req, res) => {
    const a = authOf(req);
    decidesTimeOff(a);
    const body = z.object({ decision: z.enum(['APPROVE', 'DENY']), note: z.string().max(500).nullable().optional() }).parse(req.body);
    const out = await withTenant(a.tenantId, async (tx) => {
      const r = await tx.timeOffRequest.findUnique({ where: { id: uuid.parse(req.params.id) }, select: { userId: true } });
      if (r) await assertUserInScope(tx, a, r.userId);
      return withEvents(tx, decideTimeOff(tx, { userId: a.userId, tenantId: a.tenantId }, uuid.parse(req.params.id), body.decision, body.note, { permissions: a.permissions }));
    });
    dispatchSoon(a.tenantId);
    // Waiting for the next step of the kind's approval chain: which step it's at now.
    res.json({ status: out.status, reopenedShifts: out.reopenedShifts, ...(out.status === 'PENDING' ? { step: out.step } : {}) });
  }),
);

// ------------------------------------------------------------------ Punches
const punchInclude = {
  facility: { select: { id: true, name: true, timezone: true } },
  shift: { select: { id: true, startsAt: true, endsAt: true, position: { select: { name: true, nameFr: true } } } },
} as const;

attendanceRouter.get(
  '/me/punches',
  h(async (req, res) => {
    const a = authOf(req);
    const q = z.object({ from: z.coerce.date(), to: z.coerce.date() }).parse(req.query);
    const rows = await withTenant(a.tenantId, (tx) =>
      tx.timePunch.findMany({ where: { userId: a.userId, clockIn: { gte: q.from, lt: q.to } }, include: punchInclude, orderBy: { clockIn: 'desc' } }),
    );
    res.json(
      rows.map((p) => ({
        id: p.id,
        status: p.status,
        locationStatus: p.locationStatus,
        varianceReason: p.varianceReason,
        recordedOffline: p.recordedOffline,
        facility: p.facility,
        localClockIn: localIso(p.clockIn, p.facility.timezone),
        localClockOut: p.clockOut ? localIso(p.clockOut, p.facility.timezone) : null,
        hours: p.clockOut ? (p.clockOut.getTime() - p.clockIn.getTime()) / 3_600_000 : null,
        shift: p.shift && { id: p.shift.id, position: p.shift.position },
      })),
    );
  }),
);

attendanceRouter.get(
  '/me/punch/open',
  h(async (req, res) => {
    const a = authOf(req);
    const p = await withTenant(a.tenantId, (tx) => tx.timePunch.findFirst({ where: { userId: a.userId, clockOut: null }, include: punchInclude }));
    res.json(p ? { id: p.id, clockIn: p.clockIn, localClockIn: localIso(p.clockIn, p.facility.timezone), facility: p.facility, locationStatus: p.locationStatus, recordedOffline: p.recordedOffline, shift: p.shift } : null);
  }),
);

attendanceRouter.get(
  '/punches',
  requirePermission('timeclock.review'),
  h(async (req, res) => {
    const a = authOf(req);
    const q = z.object({ status: z.enum(['PENDING', 'APPROVED', 'REJECTED']).default('PENDING'), facilityId: uuid.optional(), team: teamQuery, from: z.coerce.date().optional(), to: z.coerce.date().optional() }).parse(req.query);
    // Decided punches: the recent ones, newest first (the last two weeks unless asked for a range).
    const decided = q.status !== 'PENDING';
    const from = q.from ?? (decided ? new Date(Date.now() - 14 * 86_400_000) : undefined);
    const rows = await withTenant(a.tenantId, async (tx) =>
      tx.timePunch.findMany({
        where: {
          status: q.status,
          ...(from || q.to ? { clockIn: { ...(from ? { gte: from } : {}), ...(q.to ? { lt: q.to } : {}) } } : {}),
          ...(q.facilityId ? { facilityId: q.facilityId } : {}),
          user: peopleWhere(a.scope),
          ...(a.scope?.facilityIds.length ? { facilityId: { in: a.scope.facilityIds } } : {}),
          // "My team" only narrows what the permission already shows.
          // Never their own punches: someone else reviews them.
          userId: q.team ? { in: await teamOf(tx, a.userId), not: a.userId } : { not: a.userId },
        },
        include: { ...punchInclude, user: { select: { id: true, firstName: true, lastName: true } } },
        orderBy: { clockIn: decided ? 'desc' : 'asc' },
        take: 300,
      }),
    );
    // Time this supervisor added or changed: someone else approves it.
    const mine = await withTenant(a.tenantId, (tx) => correctedBy(tx, a.userId, rows));
    const view = rows.map((p) => {
      const v = punchVariance(p);
      return {
        id: p.id,
        status: p.status,
        user: { id: p.user.id, name: `${p.user.firstName} ${p.user.lastName}` },
        facility: p.facility,
        localClockIn: localIso(p.clockIn, p.facility.timezone),
        localClockOut: p.clockOut ? localIso(p.clockOut, p.facility.timezone) : null,
        localShiftStart: p.shift ? localIso(p.shift.startsAt, p.facility.timezone) : null,
        localShiftEnd: p.shift ? localIso(p.shift.endsAt, p.facility.timezone) : null,
        hours: p.clockOut ? (p.clockOut.getTime() - p.clockIn.getTime()) / 3_600_000 : null,
        locationStatus: p.locationStatus,
        distanceM: p.distanceM,
        // Offline punches: when it happened (above) and when it reached us.
        recordedOffline: p.recordedOffline,
        localClockInReceivedAt: p.clockInReceivedAt ? localIso(p.clockInReceivedAt, p.facility.timezone) : null,
        localClockOutReceivedAt: p.clockOutReceivedAt ? localIso(p.clockOutReceivedAt, p.facility.timezone) : null,
        clockSkewS: p.clockSkewS,
        correctedByYou: mine.has(p.id),
        ...v,
      };
    });
    // Punches that need a look come first.
    if (!decided) view.sort((x, y) => y.attention.length - x.attention.length);
    res.json(view);
  }),
);

/**
 * A supervisor adds a punch for someone (forgot to punch, or an offline punch refused as too old).
 * Times are the facility's local wall clock. It waits for review like any other punch.
 */
attendanceRouter.post(
  '/punches',
  requirePermission('timeclock.review'),
  h(async (req, res) => {
    const a = authOf(req);
    const body = z.object({ userId: uuid, facilityId: uuid, shiftId: uuid.nullable().optional(), positionId: uuid.nullable().optional(), localClockIn: localTime, localClockOut: localTime, reason: z.string().trim().min(3).max(500) }).parse(req.body);
    if (a.scope?.facilityIds.length && !a.scope.facilityIds.includes(body.facilityId)) throw forbidden('This facility isn’t in your department.');
    const p = await withTenant(a.tenantId, async (tx) => {
      const facility = await tx.facility.findUnique({ where: { id: body.facilityId }, select: { timezone: true } });
      if (!facility) throw notFound('Facility');
      const punch = await addPunch(tx, {
        tenantId: a.tenantId,
        actorId: a.userId,
        userId: body.userId,
        facilityId: body.facilityId,
        shiftId: body.shiftId ?? null,
        positionId: body.positionId ?? null,
        clockIn: atLocal(body.localClockIn, facility.timezone, 'localClockIn'),
        clockOut: atLocal(body.localClockOut, facility.timezone, 'localClockOut'),
        reason: body.reason,
        inScope: (userId) => userInScope(tx, a.scope, userId),
        placeInScope: (place) => shiftInScope(a.scope, place),
      });
      await recordEvents(tx, { type: 'notify', tenantId: a.tenantId, drafts: [{ userId: body.userId, type: 'punch_added', params: { reason: body.reason }, link: '/timeclock' }] });
      return punch;
    });
    dispatchSoon(a.tenantId);
    res.status(201).json({ id: p.id, status: p.status });
  }),
);

attendanceRouter.post(
  '/punches/decision',
  requirePermission('timeclock.review'),
  h(async (req, res) => {
    const a = authOf(req);
    const body = z.object({ ids: z.array(uuid).min(1).max(300), decision: z.enum(['APPROVE', 'REJECT']), note: z.string().max(500).nullable().optional() }).parse(req.body);
    if (new Set(body.ids).size !== body.ids.length) throw badRequest('Duplicate punch ids.');
    const out = await withTenant(a.tenantId, async (tx) => {
      if (a.scope) {
        const ps = await tx.timePunch.findMany({ where: { id: { in: body.ids } }, select: { userId: true, facilityId: true } });
        for (const p of ps) {
          await assertUserInScope(tx, a, p.userId);
          if (a.scope.facilityIds.length && !a.scope.facilityIds.includes(p.facilityId)) throw forbidden('This punch isn’t in your department.');
        }
      }
      const r = await decidePunches(tx, { userId: a.userId, tenantId: a.tenantId }, body.ids, body.decision, body.note);
      if (r.rejectedUserIds.length) {
        await recordEvents(tx, {
          type: 'notify',
          tenantId: a.tenantId,
          drafts: r.rejectedUserIds.map((userId) => ({ userId, type: 'punch_rejected', params: { note: body.note }, link: '/timeclock' })),
        });
      }
      return r;
    });
    if (out.rejectedUserIds.length) dispatchSoon(a.tenantId);
    res.json({ updated: out.updated });
  }),
);
