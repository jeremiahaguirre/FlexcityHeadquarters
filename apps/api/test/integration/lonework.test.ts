import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { signAccessToken } from '../../src/auth/tokens.js';
import { withTenant } from '../../src/lib/db.js';
import { applyRetention } from '../../src/services/privacy/retention.js';
import { keepPosition, loneWorkChecks } from '../../src/services/safety/loneWork.js';
import { app as appDb, owner, seedTenant } from './fixtures.js';

const server = createApp();
const SUB = 'alone';
let t: Awaited<ReturnType<typeof seedTenant>>;
let worker: string;
let sup: string;
let hr: string;
let tok: { worker: string; sup: string };

const as = (token: string) => ({
  get: (p: string) => request(server).get(p).set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }),
  post: (p: string, b: object = {}) => request(server).post(p).set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }).send(b),
});
const sign = (sub: string, roles: ('EMPLOYEE' | 'AQUATIC_SUPERVISOR' | 'HR_ADMIN')[]) => signAccessToken({ sub, tid: t.tenant.id, roles, aat: Math.floor(Date.now() / 1000) });
const notes = (userId: string, type: string) => owner.notification.count({ where: { userId, type } });

beforeAll(async () => {
  t = await seedTenant(SUB, 1);
  const mk = (roles: ('EMPLOYEE' | 'AQUATIC_SUPERVISOR' | 'HR_ADMIN')[], email: string) =>
    owner.user.create({ data: { tenantId: t.tenant.id, roles, employmentStatus: 'FULL_TIME', firstName: email, lastName: 'X', email: `${email}@alone.test` } });
  worker = (await mk(['EMPLOYEE'], 'pat')).id;
  sup = (await mk(['AQUATIC_SUPERVISOR'], 'sup')).id;
  hr = (await mk(['HR_ADMIN'], 'hr')).id;
  tok = { worker: await sign(worker, ['EMPLOYEE']), sup: await sign(sup, ['AQUATIC_SUPERVISOR']) };
});
afterAll(async () => {
  await appDb.$disconnect();
  await owner.$disconnect();
});

describe('working alone', () => {
  it('starts one session at a time, on a listed interval', async () => {
    expect((await as(tok.worker).post('/api/me/lone-work', { location: 'Pump station 4', intervalMinutes: 7 })).status).toBe(400);
    const r = await as(tok.worker).post('/api/me/lone-work', { location: 'Pump station 4', task: 'Valve inspection', intervalMinutes: 30, latitude: 49.9, longitude: -119.4 });
    expect(r.status).toBe(201);
    expect(new Date(r.body.nextDueAt).getTime() - new Date(r.body.startedAt).getTime()).toBe(30 * 60_000);
    expect((await as(tok.worker).post('/api/me/lone-work', { location: 'Elsewhere', intervalMinutes: 30 })).body.code).toBe('ALREADY_ALONE');
    expect((await as(tok.sup).get('/api/lone-work')).body).toEqual([expect.objectContaining({ person: 'pat X', location: 'Pump station 4', status: 'ACTIVE' })]);
  });

  it('a missed check-in alerts the worker and monitors, then escalates to HR', async () => {
    await owner.loneWorkSession.updateMany({ where: { userId: worker }, data: { nextDueAt: new Date(Date.now() - 60_000) } });
    expect(await withTenant(t.tenant.id, (tx) => loneWorkChecks(tx))).toBe(1);
    expect(await notes(worker, 'lonework_check_in_now')).toBe(1);
    expect(await notes(sup, 'lonework_overdue')).toBe(1);
    expect(await notes(hr, 'lonework_escalated')).toBe(0);
    // Running again inside the grace period does nothing new.
    expect(await withTenant(t.tenant.id, (tx) => loneWorkChecks(tx))).toBe(0);
    // After the grace period: escalate, with an email.
    expect(await withTenant(t.tenant.id, (tx) => loneWorkChecks(tx, new Date(Date.now() + 16 * 60_000)))).toBe(1);
    expect(await notes(hr, 'lonework_escalated')).toBe(1);
    expect(await notes(sup, 'lonework_escalated')).toBe(1);
    expect(await owner.emailOutbox.count({ where: { template: 'lonework_escalated', tenantId: t.tenant.id } })).toBe(2);
  });

  it('checking in clears it, tells monitors, and resets the timer', async () => {
    const r = await as(tok.worker).post('/api/me/lone-work/check-in', {});
    expect(r.body.status).toBe('ACTIVE');
    expect(await notes(sup, 'lonework_ok')).toBe(1);
  });

  it('"I need help" reaches everyone at once; a monitor responds and the worker is told', async () => {
    const r = await as(tok.worker).post('/api/me/lone-work/help', { note: 'Slipped, ankle hurt' });
    expect(r.body.status).toBe('HELP');
    expect(await notes(sup, 'lonework_help')).toBe(1);
    expect(await notes(hr, 'lonework_help')).toBe(1);
    // A later check-in doesn't hide a help request.
    expect((await as(tok.worker).post('/api/me/lone-work/check-in', {})).body.status).toBe('HELP');
    const list = await as(tok.sup).get('/api/lone-work');
    expect((await as(tok.sup).post(`/api/lone-work/${list.body[0].id}/respond`)).status).toBe(200);
    expect(await notes(worker, 'lonework_responding')).toBe(1);
    expect((await as(tok.sup).get('/api/lone-work')).body[0]).toMatchObject({ status: 'HELP', responder: 'sup X' });
  });

  it('ends; workers can’t see the board and monitors can close a forgotten session', async () => {
    expect((await as(tok.worker).get('/api/lone-work')).status).toBe(403);
    expect((await as(tok.worker).post('/api/me/lone-work/end')).status).toBe(200);
    expect((await as(tok.worker).get('/api/me/lone-work')).body).toBeNull();
    await as(tok.worker).post('/api/me/lone-work', { location: 'Arena', intervalMinutes: 60 });
    const id = (await as(tok.sup).get('/api/lone-work')).body.find((s: { status: string }) => s.status === 'ACTIVE').id;
    expect((await as(tok.sup).post(`/api/lone-work/${id}/close`, { note: 'Called, home safe' })).status).toBe(200);
    expect((await as(tok.worker).get('/api/me/lone-work')).body).toBeNull();
  });
});

describe('a position is kept only while the worker shares it (SEC-22)', () => {
  const stored = () => owner.loneWorkSession.findFirstOrThrow({ where: { userId: worker }, orderBy: { startedAt: 'desc' }, select: { latitude: true, longitude: true, locationAt: true } });
  const board = async () => (await as(tok.sup).get('/api/lone-work')).body.find((s: { person: string; status: string }) => s.person === 'pat X' && s.status !== 'ENDED');
  const here = { latitude: 49.9, longitude: -119.4 };
  // Each case starts with no open session, so one failing doesn't fail the next.
  beforeEach(() => owner.loneWorkSession.updateMany({ where: { userId: worker, status: { not: 'ENDED' } }, data: { status: 'ENDED', endedAt: new Date() } }));

  it('not sharing: start, check-in and help keep no position, and monitors see none', async () => {
    expect((await as(tok.worker).post('/api/me/lone-work', { location: 'Reservoir', intervalMinutes: 30, shareLocation: false, ...here })).status).toBe(201);
    expect((await as(tok.worker).post('/api/me/lone-work/check-in', here)).status).toBe(200);
    expect((await as(tok.worker).post('/api/me/lone-work/help', { note: 'Need a hand', ...here })).status).toBe(200);
    expect(await stored()).toEqual({ latitude: null, longitude: null, locationAt: null });
    expect(await board()).toMatchObject({ latitude: null, longitude: null, locationAt: null });
    expect((await as(tok.worker).post('/api/me/lone-work/end')).status).toBe(200);
  });

  it('sharing turned off mid-session: later check-ins keep no position', async () => {
    expect((await as(tok.worker).post('/api/me/lone-work', { location: 'Reservoir', intervalMinutes: 30, shareLocation: true, ...here })).body).toMatchObject(here);
    expect((await request(server).put('/api/me/lone-work/share-location').set('x-tenant-subdomain', SUB).auth(tok.worker, { type: 'bearer' }).send({ on: false })).status).toBe(200);
    expect((await as(tok.worker).post('/api/me/lone-work/check-in', here)).status).toBe(200);
    expect(await stored()).toEqual({ latitude: null, longitude: null, locationAt: null });
    expect(await board()).toMatchObject({ latitude: null, longitude: null });
    expect((await as(tok.worker).post('/api/me/lone-work/end')).status).toBe(200);
  });

  it('a shared position is removed when the session ends, by the worker or by a monitor', async () => {
    await as(tok.worker).post('/api/me/lone-work', { location: 'Reservoir', intervalMinutes: 30, shareLocation: true, ...here });
    expect((await stored()).latitude).not.toBeNull();
    expect((await as(tok.worker).post('/api/me/lone-work/end')).status).toBe(200);
    expect(await stored()).toEqual({ latitude: null, longitude: null, locationAt: null });

    await as(tok.worker).post('/api/me/lone-work', { location: 'Reservoir', intervalMinutes: 30, shareLocation: true, ...here });
    const id = (await board()).id;
    expect((await as(tok.sup).post(`/api/lone-work/${id}/close`, { note: 'Called, all fine' })).status).toBe(200);
    expect(await stored()).toEqual({ latitude: null, longitude: null, locationAt: null });
  });

  it('a position arriving after the session ended or sharing went off is not kept (review of #154)', async () => {
    const r = await as(tok.worker).post('/api/me/lone-work', { location: 'Reservoir', intervalMinutes: 30, shareLocation: true });
    // The device read the session while it was open; the end commits before its write.
    expect((await as(tok.worker).post('/api/me/lone-work/end')).status).toBe(200);
    expect(await withTenant(t.tenant.id, (tx) => keepPosition(tx, r.body.id, here.latitude, here.longitude))).toBe(false);
    expect(await stored()).toEqual({ latitude: null, longitude: null, locationAt: null });
  });

  it('someone deactivated mid-session: the session ends and its position goes', async () => {
    await as(tok.worker).post('/api/me/lone-work', { location: 'Reservoir', intervalMinutes: 30, shareLocation: true, ...here });
    expect((await stored()).latitude).not.toBeNull();
    const hrTok = await signAccessToken({ sub: hr, tid: t.tenant.id, roles: ['HR_ADMIN'], aat: Math.floor(Date.now() / 1000), mfa: true });
    const off = await request(server).patch(`/api/users/${worker}`).set('x-tenant-subdomain', SUB).auth(hrTok, { type: 'bearer' }).send({ status: 'INACTIVE' });
    expect(off.status).toBe(200);
    const row = await owner.loneWorkSession.findFirstOrThrow({ where: { userId: worker }, orderBy: { startedAt: 'desc' } });
    expect(row).toMatchObject({ status: 'ENDED', shareLocation: false, latitude: null, longitude: null, locationAt: null });
    await owner.user.update({ where: { id: worker }, data: { status: 'ACTIVE' } });
  });

  it('the retention run clears positions left from before, under row-level security', async () => {
    // Left by the old code: an ended session and an open one with sharing off, both with a position.
    const base = { tenantId: t.tenant.id, userId: worker, location: 'Old', intervalMinutes: 30, startedAt: new Date(), lastCheckInAt: new Date(), nextDueAt: new Date(Date.now() + 1_800_000), latitude: 49.9, longitude: -119.4, locationAt: new Date() };
    const ended = await owner.loneWorkSession.create({ data: { ...base, status: 'ENDED', endedAt: new Date(), shareLocation: false } });
    const open = await owner.loneWorkSession.create({ data: { ...base, status: 'ACTIVE', shareLocation: false } });
    const sharing = await owner.loneWorkSession.create({ data: { ...base, userId: sup, status: 'ACTIVE', shareLocation: true } });
    // The app's own role, in the organization's context: what the worker runs as.
    await withTenant(t.tenant.id, (tx) => applyRetention(tx), { prisma: appDb });
    const pos = (id: string) => owner.loneWorkSession.findUniqueOrThrow({ where: { id }, select: { latitude: true, longitude: true, locationAt: true } });
    expect(await pos(ended.id)).toEqual({ latitude: null, longitude: null, locationAt: null });
    expect(await pos(open.id)).toEqual({ latitude: null, longitude: null, locationAt: null });
    // A session that is still sharing keeps its position.
    expect((await pos(sharing.id)).latitude).not.toBeNull();
    await owner.loneWorkSession.updateMany({ where: { id: { in: [open.id, sharing.id] } }, data: { status: 'ENDED' } });
  });
});
