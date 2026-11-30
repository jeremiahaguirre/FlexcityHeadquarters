import request from 'supertest';
import { DateTime } from 'luxon';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { signAccessToken } from '../../src/auth/tokens.js';
import { forgetCustomPermissions } from '../../src/services/people/customRoles.js';
import { app as appDb, owner, seedTenant } from './fixtures.js';

const server = createApp();
const SUB = 'theta';
let t: Awaited<ReturnType<typeof seedTenant>>;
let sup: string;
let staff: string;
let guardId: string;

const at = (days: number, hourUtc: number) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  d.setUTCHours(hourUtc, 0, 0, 0);
  return d;
};
const call = (token: string) => ({
  get: (p: string) => request(server).get(p).set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }),
  post: (p: string, b: object = {}) => request(server).post(p).set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }).send(b),
  put: (p: string, b: object) => request(server).put(p).set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }).send(b),
  patch: (p: string, b: object) => request(server).patch(p).set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }).send(b),
});

beforeAll(async () => {
  t = await seedTenant(SUB, 2);
  guardId = t.users[0]!.id;
  const s = await owner.user.create({
    data: { tenantId: t.tenant.id, roles: ['AQUATIC_SUPERVISOR'], employmentStatus: 'FULL_TIME', firstName: 'Sam', lastName: 'Sup', email: 'sup@theta.test' },
  });
  sup = await signAccessToken({ sub: s.id, tid: t.tenant.id, roles: ['AQUATIC_SUPERVISOR'] });
  staff = await signAccessToken({ sub: guardId, tid: t.tenant.id, roles: ['STAFF'] });
});
afterAll(async () => {
  await appDb.$disconnect();
  await owner.$disconnect();
});

describe('availability', () => {
  it('replaces the weekly pattern from a date without rewriting history', async () => {
    const first = await call(staff).put('/api/me/availability', { effectiveFrom: '2026-01-01', windows: [{ dayOfWeek: 1, startMinute: 360, endMinute: 1080 }] });
    expect(first.status).toBe(200);
    const second = await call(staff).put('/api/me/availability', { effectiveFrom: '2026-12-01', windows: [{ dayOfWeek: 2, startMinute: 480, endMinute: 960 }] });
    expect(second.body).toHaveLength(1);
    const all = await owner.availability.findMany({ where: { userId: guardId }, orderBy: { effectiveFrom: 'asc' } });
    expect(all.map((w) => [w.dayOfWeek, w.effectiveTo?.toISOString().slice(0, 10) ?? null])).toEqual([
      [1, '2026-11-30'],
      [2, null],
    ]);
  });
});

describe('time off', () => {
  it('approving frees overlapping shifts and posts them to the board', async () => {
    const shift = await owner.shift.create({
      data: { tenantId: t.tenant.id, facilityId: t.facility.id, positionId: t.position.id, userId: guardId, status: 'PUBLISHED', startsAt: at(20, 16), endsAt: at(20, 20) },
    });
    const r = await call(staff).post('/api/me/time-off', { type: 'VACATION', startsAt: at(20, 0), endsAt: at(21, 0) });
    expect(r.status).toBe(201);
    expect(r.body.affectedShifts).toBe(1);

    const queue = await call(sup).get('/api/time-off');
    expect(queue.body[0]).toMatchObject({ id: r.body.request.id, affectedShifts: 1 });

    const d = await call(sup).post(`/api/time-off/${r.body.request.id}/decision`, { decision: 'APPROVE' });
    expect(d.body).toEqual({ status: 'APPROVED', reopenedShifts: 1 });
    const after = await owner.shift.findUniqueOrThrow({ where: { id: shift.id } });
    expect(after.userId).toBeNull();
    expect(await owner.shiftOffer.count({ where: { shiftId: shift.id, status: 'OPEN' } })).toBe(1);
  });

  it('rejects overlapping requests', async () => {
    const r = await call(staff).post('/api/me/time-off', { type: 'OTHER', startsAt: at(20, 6), endsAt: at(20, 9) });
    expect(r.status).toBe(409);
  });

  it('requires a reason to decline statutory sick leave', async () => {
    const r = await call(staff).post('/api/me/time-off', { type: 'SICK', startsAt: at(30, 0), endsAt: at(31, 0) });
    const bare = await call(sup).post(`/api/time-off/${r.body.request.id}/decision`, { decision: 'DENY' });
    expect(bare.status).toBe(400);
    const withNote = await call(sup).post(`/api/time-off/${r.body.request.id}/decision`, { decision: 'DENY', note: 'Duplicate of an approved request' });
    expect(withNote.body.status).toBe('DENIED');
  });

  it('keeps staff out of the approval queue', async () => {
    expect((await call(staff).get('/api/time-off')).status).toBe(403);
  });
});

describe('punch review', () => {
  it('lists punches needing attention first and approves or rejects them', async () => {
    const shift = await owner.shift.create({
      data: { tenantId: t.tenant.id, facilityId: t.facility.id, positionId: t.position.id, userId: guardId, status: 'PUBLISHED', startsAt: at(-2, 16), endsAt: at(-2, 20) },
    });
    const onTime = await owner.timePunch.create({
      data: { tenantId: t.tenant.id, userId: guardId, facilityId: t.facility.id, shiftId: shift.id, positionId: t.position.id, clockIn: at(-2, 16), clockOut: at(-2, 20), locationStatus: 'VERIFIED' },
    });
    const late = await owner.timePunch.create({
      data: {
        tenantId: t.tenant.id, userId: guardId, facilityId: t.facility.id, positionId: t.position.id,
        clockIn: new Date(at(-3, 16).getTime() + 25 * 60_000), clockOut: at(-3, 20), locationStatus: 'OUTSIDE_RADIUS',
      },
    });
    const q = await call(sup).get('/api/punches');
    expect(q.body[0].id).toBe(late.id);
    expect(q.body[0].attention).toEqual(['UNSCHEDULED', 'OUTSIDE_GEOFENCE']);

    const noNote = await call(sup).post('/api/punches/decision', { ids: [late.id], decision: 'REJECT' });
    expect(noNote.status).toBe(400);
    const ok = await call(sup).post('/api/punches/decision', { ids: [onTime.id], decision: 'APPROVE' });
    expect(ok.body.updated).toBe(1);
    expect((await owner.timePunch.findUniqueOrThrow({ where: { id: onTime.id } })).status).toBe('APPROVED');
  });

  it('shows staff their own punches in facility time', async () => {
    const r = await call(staff).get(`/api/me/punches?from=${at(-5, 0).toISOString()}&to=${at(1, 0).toISOString()}`);
    expect(r.body.length).toBe(2);
    expect(r.body[0].localClockIn).toMatch(/-0[78]:00$/);
  });
});

describe('punch corrections (supervisors fix and add time)', () => {
  // A facility-local wall-clock time `days` from today, as the date-time picker sends it.
  const local = (days: number, hhmm: string) => `${DateTime.now().setZone('America/Vancouver').plus({ days }).toISODate()}T${hhmm}`;
  const supId = async () => (await owner.user.findFirstOrThrow({ where: { email: 'sup@theta.test' } })).id;
  // In-app notices go through the event outbox (delivered after commit).
  const told = async (userId: string, type: string) => (await owner.eventOutbox.findMany({ where: { tenantId: t.tenant.id, type: 'notify' } })).some((e) => JSON.stringify(e.payload).includes(userId) && JSON.stringify(e.payload).includes(type));

  it('adds a punch someone forgot, in facility time, for review, with the reason kept', async () => {
    const other = t.users[1]!.id;
    const body = { userId: other, facilityId: t.facility.id, positionId: t.position.id, localClockIn: local(-1, '06:00'), localClockOut: local(-1, '10:30'), reason: 'Phone died; confirmed with the head guard' };
    expect((await call(staff).post('/api/punches', body)).status).toBe(403);
    const r = await call(sup).post('/api/punches', body);
    expect(r.status).toBe(201);
    expect(r.body.status).toBe('PENDING');
    const p = await owner.timePunch.findUniqueOrThrow({ where: { id: r.body.id } });
    expect((p.clockOut!.getTime() - p.clockIn.getTime()) / 3_600_000).toBe(4.5);
    expect(DateTime.fromJSDate(p.clockIn, { zone: 'America/Vancouver' }).toFormat('HH:mm')).toBe('06:00');
    const edits = await owner.timePunchEdit.findMany({ where: { punchId: p.id } });
    expect(edits.map((e) => [e.field, e.oldValue, e.reason]).sort()).toEqual([
      ['clockIn', null, body.reason],
      ['clockOut', null, body.reason],
    ]);
    expect(await owner.auditLog.count({ where: { action: 'punch.add', entityId: p.id } })).toBe(1);
    expect(await told(other, 'punch_added')).toBe(true);
    // It is waiting in the review list like any other punch.
    expect((await call(sup).get('/api/punches')).body.map((x: { id: string }) => x.id)).toContain(p.id);

    // Overlapping time, the future, and their own time are refused.
    const overlap = await call(sup).post('/api/punches', { ...body, localClockIn: local(-1, '09:00'), localClockOut: local(-1, '12:00') });
    expect(overlap.status).toBe(409);
    expect(overlap.body.code).toBe('PUNCH_OVERLAPS');
    expect((await call(sup).post('/api/punches', { ...body, localClockIn: local(1, '06:00'), localClockOut: local(1, '08:00') })).body.code).toBe('PUNCH_IN_FUTURE');
    const own = await call(sup).post('/api/punches', { ...body, userId: await supId() });
    expect(own.status).toBe(403);
    expect(own.body.code).toBe('OWN_PUNCH');
  });

  it('closes a punch someone forgot to clock out of, and tells them', async () => {
    const other = t.users[1]!.id;
    const open = await owner.timePunch.create({ data: { tenantId: t.tenant.id, userId: other, facilityId: t.facility.id, positionId: t.position.id, clockIn: DateTime.fromISO(local(-2, '14:00'), { zone: 'America/Vancouver' }).toJSDate() } });
    const r = await call(sup).patch(`/api/punches/${open.id}`, { localClockOut: local(-2, '18:15'), reason: 'Forgot to clock out at close' });
    expect(r.status).toBe(200);
    const p = await owner.timePunch.findUniqueOrThrow({ where: { id: open.id } });
    expect(DateTime.fromJSDate(p.clockOut!, { zone: 'America/Vancouver' }).toFormat('HH:mm')).toBe('18:15');
    expect(await owner.timePunchEdit.count({ where: { punchId: open.id, field: 'clockOut', oldValue: null } })).toBe(1);
    expect(await told(other, 'punch_corrected')).toBe(true);
    const backwards = await call(sup).patch(`/api/punches/${open.id}`, { localClockOut: local(-2, '13:00'), reason: 'typo' });
    expect(backwards.body.code).toBe('PUNCH_OUT_BEFORE_IN');
  });

  it('a supervisor’s own punches and time off stay out of their queue, and deciding them says why', async () => {
    const me = await supId();
    const mine = await owner.timePunch.create({ data: { tenantId: t.tenant.id, userId: me, facilityId: t.facility.id, positionId: t.position.id, clockIn: at(-4, 16), clockOut: at(-4, 20) } });
    const myLeave = await owner.timeOffRequest.create({ data: { tenantId: t.tenant.id, userId: me, type: 'VACATION', startsAt: at(30, 0), endsAt: at(31, 0) } });
    expect((await call(sup).get('/api/punches')).body.map((x: { id: string }) => x.id)).not.toContain(mine.id);
    expect((await call(sup).get('/api/time-off')).body.map((x: { id: string }) => x.id)).not.toContain(myLeave.id);
    const p = await call(sup).post('/api/punches/decision', { ids: [mine.id], decision: 'APPROVE' });
    expect(p.status).toBe(403);
    expect(p.body.code).toBe('OWN_PUNCH');
    const d = await call(sup).post(`/api/time-off/${myLeave.id}/decision`, { decision: 'APPROVE' });
    expect(d.status).toBe(403);
    expect(d.body.code).toBe('OWN_REQUEST');
  });
});

describe('punch corrections: payroll integrity', () => {
  const VAN_TZ = 'America/Vancouver';
  const local = (days: number, hhmm: string) => `${DateTime.now().setZone(VAN_TZ).plus({ days }).toISODate()}T${hhmm}`;
  const instant = (l: string) => DateTime.fromISO(l, { zone: VAN_TZ }).toJSDate();
  let sup2: string;
  let supId: string;
  let worker: { id: string };
  beforeAll(async () => {
    supId = (await owner.user.findFirstOrThrow({ where: { email: 'sup@theta.test' } })).id;
    const s2 = await owner.user.create({ data: { tenantId: t.tenant.id, roles: ['AQUATIC_SUPERVISOR'], employmentStatus: 'FULL_TIME', firstName: 'Second', lastName: 'Sup', email: 'sup2@theta.test' } });
    sup2 = await signAccessToken({ sub: s2.id, tid: t.tenant.id, roles: ['AQUATIC_SUPERVISOR'] });
    worker = await owner.user.create({ data: { tenantId: t.tenant.id, roles: ['STAFF'], employmentStatus: 'PART_TIME', firstName: 'Pia', lastName: 'Payroll', email: 'pia@theta.test' } });
    await owner.userPosition.create({ data: { tenantId: t.tenant.id, userId: worker.id, positionId: t.position.id } });
  });
  const add = (token: string, inAt: string, outAt: string) => call(token).post('/api/punches', { userId: worker.id, facilityId: t.facility.id, positionId: t.position.id, localClockIn: inAt, localClockOut: outAt, reason: 'Forgot to punch' });

  it('whoever adds or changes time can’t approve it; another supervisor can', async () => {
    const r = await add(sup, local(-5, '06:00'), local(-5, '14:00'));
    expect(r.status).toBe(201);
    const listed = (await call(sup).get('/api/punches')).body.find((p: { id: string }) => p.id === r.body.id);
    expect(listed.correctedByYou).toBe(true);
    const own = await call(sup).post('/api/punches/decision', { ids: [r.body.id], decision: 'APPROVE' });
    expect(own.status).toBe(403);
    expect(own.body.code).toBe('OWN_CORRECTION');
    expect((await call(sup2).post('/api/punches/decision', { ids: [r.body.id], decision: 'APPROVE' })).status).toBe(200);
    // Approved, then padded by the same supervisor: back to review, and again not theirs to approve.
    expect((await call(sup).patch(`/api/punches/${r.body.id}`, { localClockOut: local(-5, '15:00'), reason: 'Stayed late' })).status).toBe(200);
    expect((await owner.timePunch.findUniqueOrThrow({ where: { id: r.body.id } })).status).toBe('PENDING');
    expect((await call(sup).post('/api/punches/decision', { ids: [r.body.id], decision: 'APPROVE' })).body.code).toBe('OWN_CORRECTION');
  });

  it('a rejected punch can’t be approved straight after by the supervisor who added it', async () => {
    const r = await add(sup, local(-4, '06:00'), local(-4, '10:00'));
    expect(r.status).toBe(201);
    expect((await call(sup2).post('/api/punches/decision', { ids: [r.body.id], decision: 'REJECT', note: 'They weren’t on shift that morning' })).status).toBe(200);
    // Only punches waiting for review can be decided; a decided one goes back through a correction.
    const again = await call(sup).post('/api/punches/decision', { ids: [r.body.id], decision: 'APPROVE' });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('NOT_PENDING');
    expect((await owner.timePunch.findUniqueOrThrow({ where: { id: r.body.id } })).status).toBe('REJECTED');
  });

  it('punches in an approved or paid pay period can’t be approved or rejected', async () => {
    const day = DateTime.now().setZone(VAN_TZ).minus({ days: 10 }).toISODate()!;
    const p = await owner.timePunch.create({ data: { tenantId: t.tenant.id, userId: worker.id, facilityId: t.facility.id, positionId: t.position.id, clockIn: instant(`${day}T08:00`), clockOut: instant(`${day}T12:00`), status: 'PENDING' } });
    const run = await owner.payRun.create({ data: { tenantId: t.tenant.id, periodStart: new Date(`${day}T00:00:00Z`), periodEnd: new Date(`${day}T00:00:00Z`), payDate: new Date(`${day}T00:00:00Z`), periodsPerYear: 26, status: 'APPROVED', preparedById: supId } });
    try {
      const approve = await call(sup2).post('/api/punches/decision', { ids: [p.id], decision: 'APPROVE' });
      expect(approve.status).toBe(409);
      expect(approve.body.code).toBe('PERIOD_PAID');
      expect((await call(sup2).post('/api/punches/decision', { ids: [p.id], decision: 'REJECT', note: 'Wrong day' })).body.code).toBe('PERIOD_PAID');
      expect((await owner.timePunch.findUniqueOrThrow({ where: { id: p.id } })).status).toBe('PENDING');
    } finally {
      await owner.payRun.update({ where: { id: run.id }, data: { status: 'VOID' } });
    }
  });

  it('time in an approved or paid pay period can’t be added or changed', async () => {
    const day = DateTime.now().setZone(VAN_TZ).minus({ days: 9 }).toISODate()!;
    const p = await owner.timePunch.create({ data: { tenantId: t.tenant.id, userId: worker.id, facilityId: t.facility.id, positionId: t.position.id, clockIn: instant(`${day}T08:00`), clockOut: instant(`${day}T12:00`), status: 'APPROVED' } });
    const run = await owner.payRun.create({ data: { tenantId: t.tenant.id, periodStart: new Date(`${day}T00:00:00Z`), periodEnd: new Date(`${day}T00:00:00Z`), payDate: new Date(`${day}T00:00:00Z`), periodsPerYear: 26, status: 'PAID', preparedById: supId } });
    try {
      const edit = await call(sup2).patch(`/api/punches/${p.id}`, { localClockOut: `${day}T13:00`, reason: 'Stayed late' });
      expect(edit.status).toBe(409);
      expect(edit.body.code).toBe('PERIOD_PAID');
      const added = await add(sup2, `${day}T14:00`, `${day}T16:00`);
      expect(added.body.code).toBe('PERIOD_PAID');
      // A voided run doesn't lock the period.
      await owner.payRun.update({ where: { id: run.id }, data: { status: 'VOID' } });
      expect((await add(sup2, `${day}T14:00`, `${day}T16:00`)).status).toBe(201);
    } finally {
      await owner.payRun.update({ where: { id: run.id }, data: { status: 'VOID' } });
    }
  });

  it('the Approved view lists the last two weeks, newest first', async () => {
    const old = await owner.timePunch.create({ data: { tenantId: t.tenant.id, userId: worker.id, facilityId: t.facility.id, positionId: t.position.id, clockIn: instant(local(-40, '08:00')), clockOut: instant(local(-40, '12:00')), status: 'APPROVED' } });
    const a = await owner.timePunch.create({ data: { tenantId: t.tenant.id, userId: worker.id, facilityId: t.facility.id, positionId: t.position.id, clockIn: instant(local(-3, '08:00')), clockOut: instant(local(-3, '12:00')), status: 'APPROVED' } });
    const b = await owner.timePunch.create({ data: { tenantId: t.tenant.id, userId: worker.id, facilityId: t.facility.id, positionId: t.position.id, clockIn: instant(local(-2, '08:00')), clockOut: instant(local(-2, '12:00')), status: 'APPROVED' } });
    const ids = (await call(sup).get('/api/punches?status=APPROVED')).body.map((x: { id: string }) => x.id);
    expect(ids).not.toContain(old.id);
    expect(ids.indexOf(b.id)).toBeLessThan(ids.indexOf(a.id));
    expect((await call(sup).get(`/api/punches?status=APPROVED&from=${instant(local(-45, '00:00')).toISOString()}`)).body.map((x: { id: string }) => x.id)).toContain(old.id);
  });

  it('a rejected punch can be corrected back into review, or the right time added over it', async () => {
    const r = await owner.timePunch.create({ data: { tenantId: t.tenant.id, userId: worker.id, facilityId: t.facility.id, positionId: t.position.id, clockIn: instant(local(-6, '08:00')), clockOut: instant(local(-6, '20:00')), status: 'REJECTED' } });
    expect((await add(sup, local(-6, '09:00'), local(-6, '13:00'))).status).toBe(201);
    const fixed = await call(sup).patch(`/api/punches/${r.id}`, { localClockOut: local(-6, '08:45'), reason: 'Wrong clock-out; corrected' });
    expect(fixed.status).toBe(200);
    expect((await owner.timePunch.findUniqueOrThrow({ where: { id: r.id } })).status).toBe('PENDING');
  });

  it('a lead limited to one position can’t add or change time under another position', async () => {
    const arena = await owner.position.create({ data: { tenantId: t.tenant.id, name: 'Arena Attendant' } });
    await owner.userPosition.create({ data: { tenantId: t.tenant.id, userId: worker.id, positionId: arena.id } });
    const role = await owner.customRole.create({ data: { tenantId: t.tenant.id, name: 'Pool lead', permissions: ['timeclock.review', 'users.read'], scopePositionIds: [t.position.id] } });
    const leadUser = await owner.user.create({ data: { tenantId: t.tenant.id, roles: ['EMPLOYEE'], employmentStatus: 'FULL_TIME', firstName: 'Lena', lastName: 'Lead', email: 'lena@theta.test' } });
    await owner.userCustomRole.create({ data: { tenantId: t.tenant.id, userId: leadUser.id, customRoleId: role.id } });
    const lead = await signAccessToken({ sub: leadUser.id, tid: t.tenant.id, roles: ['EMPLOYEE'] });
    const asArena = await call(lead).post('/api/punches', { userId: worker.id, facilityId: t.facility.id, positionId: arena.id, localClockIn: local(-7, '08:00'), localClockOut: local(-7, '10:00'), reason: 'Rink shift' });
    expect(asArena.status).toBe(403);
    const arenaPunch = await owner.timePunch.create({ data: { tenantId: t.tenant.id, userId: worker.id, facilityId: t.facility.id, positionId: arena.id, clockIn: instant(local(-8, '08:00')), clockOut: instant(local(-8, '10:00')) } });
    expect((await call(lead).patch(`/api/punches/${arenaPunch.id}`, { localClockOut: local(-8, '11:00'), reason: 'Stayed late' })).status).toBe(403);
    expect((await call(lead).post('/api/punches', { userId: worker.id, facilityId: t.facility.id, positionId: t.position.id, localClockIn: local(-7, '08:00'), localClockOut: local(-7, '10:00'), reason: 'Pool shift' })).status).toBe(201);
  });

  it('daylight saving: a skipped time is refused, a doubled time asks which one, an edit can’t stretch past 24 h', async () => {
    // Ontario still changes its clocks (British Columbia stays on daylight time from 2026).
    const toronto = await owner.facility.create({ data: { tenantId: t.tenant.id, name: 'Lakeshore Arena', province: 'ON', timezone: 'America/Toronto', latitude: 43.6, longitude: -79.4, costCenter: 'CC-ON' } });
    const addAt = (inAt: string, outAt: string) => call(sup).post('/api/punches', { userId: worker.id, facilityId: toronto.id, positionId: t.position.id, localClockIn: inAt, localClockOut: outAt, reason: 'Forgot to punch' });
    const skipped = await addAt('2026-03-08T02:30', '2026-03-08T05:00');
    expect(skipped.body).toMatchObject({ code: 'TIME_NOT_EXIST', details: { field: 'localClockIn' } });
    const twice = await addAt('2026-11-01T01:30', '2026-11-01T04:00');
    expect(twice.body).toMatchObject({ code: 'AMBIGUOUS_TIME', details: { field: 'localClockIn', offsets: ['-04:00', '-05:00'] } });
    const first = await addAt('2026-11-01T01:30-04:00', '2026-11-01T04:00');
    expect(first.status).toBe(201);
    const p = await owner.timePunch.findUniqueOrThrow({ where: { id: first.body.id } });
    expect(p.clockIn.toISOString()).toBe('2026-11-01T05:30:00.000Z');
    // 01:30 EDT to 04:00 EST is 3.5 hours, not 2.5.
    expect((p.clockOut!.getTime() - p.clockIn.getTime()) / 3_600_000).toBe(3.5);
    expect((await call(sup2).patch(`/api/punches/${p.id}`, { localClockOut: '2026-11-02T09:00', reason: 'typo' })).status).toBe(400);
  });
});


describe('changing approved time off', () => {
  // In-app notices go through the event outbox (delivered after commit).
  const notices = async (type: string) => (await owner.eventOutbox.findMany({ where: { tenantId: t.tenant.id, type: 'notify' } })).flatMap((e) => (e.payload as { drafts: Array<{ userId: string; type: string; params: Record<string, unknown> }> }).drafts).filter((d) => d.type === type);
  const shiftFor = (userId: string, days: number) =>
    owner.shift.create({ data: { tenantId: t.tenant.id, facilityId: t.facility.id, positionId: t.position.id, userId, status: 'PUBLISHED', startsAt: at(days, 16), endsAt: at(days, 20) } });
  const newGuard = async (first: string) => {
    const u = await owner.user.create({ data: { tenantId: t.tenant.id, roles: ['STAFF'], employmentStatus: 'PART_TIME', firstName: first, lastName: 'theta', email: `${first.toLowerCase()}@theta.test` } });
    await owner.userPosition.create({ data: { tenantId: t.tenant.id, userId: u.id, positionId: t.position.id } });
    return { id: u.id, token: await signAccessToken({ sub: u.id, tid: t.tenant.id, roles: ['STAFF'] }) };
  };
  const supId = async () => (await owner.user.findFirstOrThrow({ where: { email: 'sup@theta.test' } })).id;

  it('cancelling approved leave gives back the shifts nobody took and tells the approver', async () => {
    const g = await newGuard('Cass');
    const open = await shiftFor(g.id, 40);
    const takenShift = await shiftFor(g.id, 41);
    const r = await call(g.token).post('/api/me/time-off', { type: 'VACATION', startsAt: at(40, 0), endsAt: at(42, 0) });
    expect((await call(sup).post(`/api/time-off/${r.body.request.id}/decision`, { decision: 'APPROVE' })).body.reopenedShifts).toBe(2);
    // A coworker picks up the second shift from the board.
    await owner.shift.update({ where: { id: takenShift.id }, data: { userId: guardId } });
    await owner.shiftOffer.updateMany({ where: { shiftId: takenShift.id, status: 'OPEN' }, data: { status: 'COMPLETED', claimedById: guardId } });

    const c = await call(g.token).post(`/api/me/time-off/${r.body.request.id}/cancel`);
    expect(c.status).toBe(200);
    expect(c.body).toMatchObject({ status: 'CANCELLED', restoredShifts: 1, takenShifts: 1 });
    expect((await owner.shift.findUniqueOrThrow({ where: { id: open.id } })).userId).toBe(g.id);
    expect(await owner.shiftOffer.count({ where: { shiftId: open.id, status: 'OPEN' } })).toBe(0);
    expect((await owner.shift.findUniqueOrThrow({ where: { id: takenShift.id } })).userId).toBe(guardId);
    const told = (await notices('time_off_cancelled')).filter((d) => d.params.requestId === r.body.request.id);
    expect(told.map((d) => d.userId)).toContain(await supId());
    expect(told[0]!.params).toMatchObject({ restored: 1, taken: 1 });
  });

  it('a supervisor ends approved leave early: later shifts come back, the hours are measured again, the person is told', async () => {
    const g = await newGuard('Dana');
    const kept = await shiftFor(g.id, 51);
    const later = await shiftFor(g.id, 54);
    const r = await call(g.token).post('/api/me/time-off', { type: 'VACATION', startsAt: at(50, 0), endsAt: at(56, 0) });
    await call(sup).post(`/api/time-off/${r.body.request.id}/decision`, { decision: 'APPROVE' });
    expect(Number((await owner.timeOffRequest.findUniqueOrThrow({ where: { id: r.body.request.id } })).chargedHours)).toBe(8);

    expect((await call(g.token).post(`/api/time-off/${r.body.request.id}/revise`, { action: 'END_EARLY', endsAt: at(53, 0), reason: 'Back early' })).status).toBe(403);
    expect((await call(sup).post(`/api/time-off/${r.body.request.id}/revise`, { action: 'END_EARLY', endsAt: at(53, 0) })).status).toBe(400);
    expect((await call(sup).post(`/api/time-off/${r.body.request.id}/revise`, { action: 'END_EARLY', endsAt: at(57, 0), reason: 'Back early' })).body.code).toBe('BAD_END');
    const approved = await call(sup).get('/api/time-off?status=APPROVED');
    expect(approved.body.map((x: { id: string }) => x.id)).toContain(r.body.request.id);

    const v = await call(sup).post(`/api/time-off/${r.body.request.id}/revise`, { action: 'END_EARLY', endsAt: at(53, 0), reason: 'Back from holidays early' });
    expect(v.status).toBe(200);
    expect(v.body).toMatchObject({ status: 'APPROVED', restoredShifts: 1 });
    const row = await owner.timeOffRequest.findUniqueOrThrow({ where: { id: r.body.request.id } });
    expect(row.endsAt.toISOString()).toBe(at(53, 0).toISOString());
    expect(Number(row.chargedHours)).toBe(4);
    expect((await owner.shift.findUniqueOrThrow({ where: { id: later.id } })).userId).toBe(g.id);
    expect((await owner.shift.findUniqueOrThrow({ where: { id: kept.id } })).userId).toBeNull();
    expect(await owner.auditLog.count({ where: { action: 'timeoff.end_early', entityId: row.id } })).toBe(1);
    expect((await notices('time_off_shortened')).some((d) => d.userId === g.id && d.params.reason === 'Back from holidays early')).toBe(true);
  });

  it('approved leave can be cancelled by a supervisor even once it has started, but never their own', async () => {
    const g = await newGuard('Eli');
    const started = await owner.timeOffRequest.create({ data: { tenantId: t.tenant.id, userId: g.id, type: 'VACATION', status: 'APPROVED', startsAt: at(-1, 0), endsAt: at(3, 0) } });
    expect((await call(g.token).post(`/api/me/time-off/${started.id}/cancel`)).body.code).toBe('ALREADY_STARTED');
    const v = await call(sup).post(`/api/time-off/${started.id}/revise`, { action: 'CANCEL', reason: 'Approved the wrong dates' });
    expect(v.body.status).toBe('CANCELLED');
    expect((await owner.timeOffRequest.findUniqueOrThrow({ where: { id: started.id } })).decisionNote).toBe('Approved the wrong dates');
    expect(await owner.auditLog.count({ where: { action: 'timeoff.revoke', entityId: started.id } })).toBe(1);
    expect((await notices('time_off_revoked')).some((d) => d.userId === g.id)).toBe(true);

    const mine = await owner.timeOffRequest.create({ data: { tenantId: t.tenant.id, userId: await supId(), type: 'VACATION', status: 'APPROVED', startsAt: at(60, 0), endsAt: at(61, 0) } });
    expect((await call(sup).post(`/api/time-off/${mine.id}/revise`, { action: 'CANCEL', reason: 'Not going' })).body.code).toBe('OWN_REQUEST');
  });

  it('a supervisor records a sick day after the fact (up to two weeks back); staff can enter their own past sick day', async () => {
    const g = await newGuard('Fay');
    const yesterday = await shiftFor(g.id, -1);
    expect((await call(staff).post(`/api/users/${g.id}/time-off`, { type: 'SICK', startsAt: at(-1, 0), endsAt: at(0, 0) })).status).toBe(403);
    const r = await call(sup).post(`/api/users/${g.id}/time-off`, { type: 'SICK', startsAt: at(-1, 0), endsAt: at(0, 0), note: 'Called in sick' });
    expect(r.status).toBe(201);
    const row = await owner.timeOffRequest.findUniqueOrThrow({ where: { id: r.body.id } });
    expect(row).toMatchObject({ status: 'APPROVED', decidedById: await supId(), type: 'SICK' });
    // A past shift isn't posted to the board.
    expect((await owner.shift.findUniqueOrThrow({ where: { id: yesterday.id } })).userId).toBe(g.id);
    expect((await call(sup).post(`/api/users/${g.id}/time-off`, { type: 'SICK', startsAt: at(-20, 0), endsAt: at(-19, 0) })).body.code).toBe('TIME_OFF_TOO_OLD');

    const own = await call(g.token).post('/api/me/time-off', { type: 'SICK', startsAt: at(-3, 0), endsAt: at(-2, 0) });
    expect(own.status).toBe(201);
  });
});

describe('approved time off in a paid pay period', () => {
  it('can’t be cancelled or shortened there, and can’t be recorded there', async () => {
    const u = await owner.user.create({ data: { tenantId: t.tenant.id, roles: ['STAFF'], employmentStatus: 'PART_TIME', firstName: 'Hal', lastName: 'theta', email: 'hal@theta.test' } });
    await owner.userPosition.create({ data: { tenantId: t.tenant.id, userId: u.id, positionId: t.position.id } });
    const supId = (await owner.user.findFirstOrThrow({ where: { email: 'sup@theta.test' } })).id;
    const leave = await owner.timeOffRequest.create({ data: { tenantId: t.tenant.id, userId: u.id, type: 'VACATION', status: 'APPROVED', startsAt: at(-12, 8), endsAt: at(-10, 8) } });
    const day = at(-11, 20).toISOString().slice(0, 10);
    const run = await owner.payRun.create({ data: { tenantId: t.tenant.id, periodStart: new Date(`${day}T00:00:00Z`), periodEnd: new Date(`${day}T00:00:00Z`), payDate: new Date(`${day}T00:00:00Z`), periodsPerYear: 26, status: 'PAID', preparedById: supId } });
    try {
      const c = await call(sup).post(`/api/time-off/${leave.id}/revise`, { action: 'CANCEL', reason: 'Came back early' });
      expect(c.status).toBe(409);
      expect(c.body.code).toBe('PERIOD_PAID');
      const rec = await call(sup).post(`/api/users/${u.id}/time-off`, { type: 'SICK', startsAt: at(-11, 12), endsAt: at(-11, 20) });
      expect(rec.body.code).toBe('PERIOD_PAID');
      await owner.payRun.update({ where: { id: run.id }, data: { status: 'VOID' } });
      expect((await call(sup).post(`/api/time-off/${leave.id}/revise`, { action: 'CANCEL', reason: 'Came back early' })).status).toBe(200);
    } finally {
      await owner.payRun.update({ where: { id: run.id }, data: { status: 'VOID' } });
    }
  });

  const paidRunOn = async (dayOffset: number) => {
    const supId = (await owner.user.findFirstOrThrow({ where: { email: 'sup@theta.test' } })).id;
    const day = at(dayOffset, 20).toISOString().slice(0, 10);
    return owner.payRun.create({ data: { tenantId: t.tenant.id, periodStart: new Date(`${day}T00:00:00Z`), periodEnd: new Date(`${day}T00:00:00Z`), payDate: new Date(`${day}T00:00:00Z`), periodsPerYear: 26, status: 'PAID', preparedById: supId } });
  };
  const person = async (first: string) => {
    const u = await owner.user.create({ data: { tenantId: t.tenant.id, roles: ['STAFF'], employmentStatus: 'PART_TIME', firstName: first, lastName: 'theta', email: `${first.toLowerCase()}@theta.test` } });
    await owner.userPosition.create({ data: { tenantId: t.tenant.id, userId: u.id, positionId: t.position.id } });
    return { id: u.id, token: await signAccessToken({ sub: u.id, tid: t.tenant.id, roles: ['STAFF'] }) };
  };

  it('leave that started in a paid period can’t be ended early: that would change the hours already paid', async () => {
    const u = await person('Ivy');
    const leave = await owner.timeOffRequest.create({ data: { tenantId: t.tenant.id, userId: u.id, type: 'VACATION', status: 'APPROVED', startsAt: at(-12, 8), endsAt: at(3, 8), chargedHours: 80 } });
    const run = await paidRunOn(-11);
    try {
      // Only the days after the new end go away, and they're not in the paid period, but the hours are measured again for all of it.
      const r = await call(sup).post(`/api/time-off/${leave.id}/revise`, { action: 'END_EARLY', endsAt: at(1, 8).toISOString(), reason: 'Back early' });
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('PERIOD_PAID');
      expect(Number((await owner.timeOffRequest.findUniqueOrThrow({ where: { id: leave.id } })).chargedHours)).toBe(80);
    } finally {
      await owner.payRun.update({ where: { id: run.id }, data: { status: 'VOID' } });
    }
  });

  it('a past sick day in a paid period is refused when asked for, and can’t be approved', async () => {
    const u = await person('Jo');
    const run = await paidRunOn(-11);
    try {
      const asked = await call(u.token).post('/api/me/time-off', { type: 'SICK', startsAt: at(-11, 12), endsAt: at(-11, 20) });
      expect(asked.status).toBe(409);
      expect(asked.body.code).toBe('PERIOD_PAID');
      // One asked for before the period was paid.
      const pending = await owner.timeOffRequest.create({ data: { tenantId: t.tenant.id, userId: u.id, type: 'SICK', status: 'PENDING', startsAt: at(-11, 12), endsAt: at(-11, 20) } });
      const d = await call(sup).post(`/api/time-off/${pending.id}/decision`, { decision: 'APPROVE' });
      expect(d.status).toBe(409);
      expect(d.body.code).toBe('PERIOD_PAID');
      expect((await owner.timeOffRequest.findUniqueOrThrow({ where: { id: pending.id } })).status).toBe('PENDING');
    } finally {
      await owner.payRun.update({ where: { id: run.id }, data: { status: 'VOID' } });
    }
  });
});

describe('changing approved time off at the same moment as something else', () => {
  const person = async (first: string) => {
    const u = await owner.user.create({ data: { tenantId: t.tenant.id, roles: ['STAFF'], employmentStatus: 'PART_TIME', firstName: first, lastName: 'theta', email: `${first.toLowerCase()}@theta.test` } });
    await owner.userPosition.create({ data: { tenantId: t.tenant.id, userId: u.id, positionId: t.position.id } });
    return { id: u.id, token: await signAccessToken({ sub: u.id, tid: t.tenant.id, roles: ['STAFF'] }) };
  };
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('a shift a coworker is claiming while the leave is cancelled stays the coworker’s', async () => {
    const g = await person('Kit');
    const shift = await owner.shift.create({ data: { tenantId: t.tenant.id, facilityId: t.facility.id, positionId: t.position.id, userId: g.id, status: 'PUBLISHED', startsAt: at(70, 16), endsAt: at(70, 20) } });
    const r = await call(g.token).post('/api/me/time-off', { type: 'VACATION', startsAt: at(70, 0), endsAt: at(71, 0) });
    expect((await call(sup).post(`/api/time-off/${r.body.request.id}/decision`, { decision: 'APPROVE' })).body.reopenedShifts).toBe(1);
    let cancelling!: Promise<request.Response>;
    // A coworker's claim, part-way through (as claimOffer does it: the shift's lock, then the writes).
    await owner.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`shift:${shift.id}`}, 0))`;
      await tx.shift.update({ where: { id: shift.id }, data: { userId: guardId, version: { increment: 1 } } });
      await tx.shiftOffer.updateMany({ where: { shiftId: shift.id, status: 'OPEN' }, data: { status: 'COMPLETED', claimedById: guardId } });
      cancelling = call(g.token).post(`/api/me/time-off/${r.body.request.id}/cancel`).then((x) => x);
      await pause(600);
    }, { timeout: 20_000 });
    const c = await cancelling;
    expect(c.status).toBe(200);
    expect(c.body).toMatchObject({ restoredShifts: 0, takenShifts: 1 });
    expect((await owner.shift.findUniqueOrThrow({ where: { id: shift.id } })).userId).toBe(guardId);
  });

  it('two supervisors revoking the same leave at once: one change, one notice', async () => {
    const g = await person('Lou');
    const leave = await owner.timeOffRequest.create({ data: { tenantId: t.tenant.id, userId: g.id, type: 'VACATION', status: 'APPROVED', startsAt: at(80, 0), endsAt: at(81, 0) } });
    const s2 = await owner.user.create({ data: { tenantId: t.tenant.id, roles: ['AQUATIC_SUPERVISOR'], employmentStatus: 'FULL_TIME', firstName: 'Other', lastName: 'Sup', email: 'sup-revise@theta.test' } });
    const sup2 = await signAccessToken({ sub: s2.id, tid: t.tenant.id, roles: ['AQUATIC_SUPERVISOR'] });
    let first!: Promise<request.Response>;
    let second!: Promise<request.Response>;
    // Both arrive while something else holds the request's row (both read it as approved before either writes).
    await owner.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "TimeOffRequest" WHERE id = ${leave.id}::uuid FOR UPDATE`;
      first = call(sup).post(`/api/time-off/${leave.id}/revise`, { action: 'CANCEL', reason: 'Approved by mistake' }).then((x) => x);
      second = call(sup2).post(`/api/time-off/${leave.id}/revise`, { action: 'CANCEL', reason: 'Not needed any more' }).then((x) => x);
      await pause(800);
    }, { timeout: 20_000 });
    const [a, b] = await Promise.all([first, second]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(await owner.auditLog.count({ where: { action: 'timeoff.revoke', entityId: leave.id } })).toBe(1);
  });
});

describe('recording time off for someone, within the recorder’s limits', () => {
  it('a lead limited to another position can’t record leave for this person', async () => {
    const other = await owner.position.create({ data: { tenantId: t.tenant.id, name: 'Water Works operator' } });
    const role = await owner.customRole.create({ data: { tenantId: t.tenant.id, name: 'Water Works lead', permissions: ['timeoff.approve'], scopePositionIds: [other.id] } });
    const lead = await owner.user.create({ data: { tenantId: t.tenant.id, roles: ['EMPLOYEE'], employmentStatus: 'FULL_TIME', firstName: 'Wren', lastName: 'Lead', email: 'wren@theta.test' } });
    await owner.userCustomRole.create({ data: { tenantId: t.tenant.id, userId: lead.id, customRoleId: role.id } });
    forgetCustomPermissions(t.tenant.id);
    const token = await signAccessToken({ sub: lead.id, tid: t.tenant.id, roles: ['EMPLOYEE'] });
    // guardId holds only the aquatics position.
    const r = await call(token).post(`/api/users/${guardId}/time-off`, { type: 'VACATION', startsAt: at(90, 0), endsAt: at(91, 0) });
    expect([403, 404]).toContain(r.status);
    expect(await owner.timeOffRequest.count({ where: { userId: guardId, startsAt: at(90, 0) } })).toBe(0);
  });
});
