/**
 * How many sign-ins at once (the owner's decision 2): 3, or 1 with HR-level powers. One more needs a
 * second factor, ends the oldest and tells the person. Their own list, and HR ending everything.
 */
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { resetLimits } from '../../src/auth/rateLimit.js';
import { forgetSessionClock } from '../../src/auth/sessions.js';
import { epochSeconds, hashPassword, signAccessToken, verifyAccessToken } from '../../src/auth/tokens.js';
import { forgetCustomPermissions } from '../../src/services/people/customRoles.js';
import { forgetFeatures } from '../../src/services/platform/features.js';
import { app as appDb, owner, seedTenant } from './fixtures.js';

const server = createApp();
const SUB = 'places';
const PASSWORD = 'correct horse battery staple';
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
let t: Awaited<ReturnType<typeof seedTenant>>;
let hr = '';
let guard = '';
let other = '';
const emailOf = new Map<string, string>();

type Session = { token: string; cookie: string; sid: string };
const call = (method: 'get' | 'post' | 'delete', path: string, s: { token?: string; cookie?: string }) => {
  let r = request(server)[method](path).set('x-tenant-subdomain', SUB).set('user-agent', CHROME);
  if (s.cookie) r = r.set('Cookie', s.cookie);
  return s.token ? r.auth(s.token, { type: 'bearer' }) : r;
};
/** With a password alone: no second factor yet. */
async function signIn(userId: string): Promise<Session> {
  const r = await call('post', '/api/auth/login', {}).send({ email: emailOf.get(userId), password: PASSWORD });
  expect(r.status).toBe(200);
  const token = r.body.accessToken as string;
  return { token, cookie: String(r.headers['set-cookie']).split(';')[0]!, sid: (await verifyAccessToken(token)).sid! };
}
/** The same sign-in once a passkey confirmed it. */
async function confirmed(s: Session): Promise<Session> {
  const c = await verifyAccessToken(s.token);
  return { ...s, token: await signAccessToken({ ...c, aat: epochSeconds(), mfa: true, pk: true }) };
}
const open = async (s: Session) => {
  const r = await call('get', '/api/me/shifts?from=2026-11-01T00:00:00Z&to=2026-11-02T00:00:00Z', s);
  return r.status === 200 ? 'open' : (r.body.code as string);
};
const rowOf = (s: Session) => owner.userSession.findUniqueOrThrow({ where: { id: s.sid } });
/** Signs in and opens a screen, a minute apart so "oldest" is certain. */
async function placed(userId: string, minutesAgo: number): Promise<Session> {
  const s = await signIn(userId);
  await owner.userSession.update({ where: { id: s.sid }, data: { startedAt: new Date(Date.now() - minutesAgo * 60_000) } });
  await forgetSessionClock(s.sid);
  expect(await open(s)).toBe('open');
  return s;
}
const told = (userId: string, type: string) => owner.notification.count({ where: { userId, type } });

beforeAll(async () => {
  t = await seedTenant(SUB, 2);
  const passwordHash = await hashPassword(PASSWORD);
  hr = (await owner.user.create({ data: { tenantId: t.tenant.id, roles: ['HR_ADMIN'], employmentStatus: 'FULL_TIME', firstName: 'Robin', lastName: 'Ash', email: `hr@${SUB}.test`, passwordHash } })).id;
  [guard, other] = [t.users[0]!.id, t.users[1]!.id];
  await owner.user.updateMany({ where: { id: { in: [guard, other] } }, data: { passwordHash } });
  for (const u of await owner.user.findMany({ where: { tenantId: t.tenant.id } })) emailOf.set(u.id, u.email);
});
beforeEach(async () => {
  resetLimits();
  await owner.userSession.updateMany({ where: { tenantId: t.tenant.id, endedAt: null }, data: { endedAt: new Date(), endedReason: 'signed_out' } });
  await owner.trustedDevice.deleteMany({ where: { tenantId: t.tenant.id } });
  await owner.notification.deleteMany({ where: { tenantId: t.tenant.id } });
});
afterAll(async () => {
  await appDb.$disconnect();
  await owner.$disconnect();
});

describe('how many at once', () => {
  it('staff hold three; a fourth with only a password opens nothing and ends nothing', async () => {
    const three = [await placed(guard, 30), await placed(guard, 20), await placed(guard, 10)];
    const fourth = await signIn(guard);
    const r = await call('get', '/api/notifications', fourth);
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'MFA_REQUIRED', details: { sessions: 3 } });
    // The app's own first request says a confirmation is owed.
    expect((await call('get', '/api/me', fourth)).body.mfaRequired).toBe(true);
    for (const s of three) expect(await open(s)).toBe('open');
    expect(await told(guard, 'session_replaced')).toBe(0);
  });

  it('confirming with a second factor ends the oldest, says why there, and tells the person', async () => {
    const [oldest, second, third] = [await placed(guard, 30), await placed(guard, 20), await placed(guard, 10)];
    const fourth = await confirmed(await signIn(guard));
    expect(await open(fourth)).toBe('open');
    expect(await open(oldest)).toBe('SESSION_REPLACED');
    // Closed for a while, that device only refreshes: it is told why too, every time.
    for (let i = 0; i < 2; i++) expect((await call('post', '/api/auth/refresh', { cookie: oldest.cookie })).body.code).toBe('SESSION_REPLACED');
    expect(await rowOf(oldest)).toMatchObject({ endedReason: 'replaced' });
    for (const s of [second, third, fourth]) expect(await open(s)).toBe('open');
    expect(await told(guard, 'session_replaced')).toBe(1);
    expect(await owner.auditLog.count({ where: { tenantId: t.tenant.id, actorId: guard, action: 'session.replaced' } })).toBe(1);
  });

  it('says a sign-in will be ended before the confirmation, also where everyone needs a passkey', async () => {
    const [oldest] = [await placed(guard, 30), await placed(guard, 20), await placed(guard, 10)];
    await owner.tenant.update({ where: { id: t.tenant.id }, data: { passkeysRequired: true } });
    forgetFeatures(t.tenant.id);
    try {
      const fourth = await signIn(guard);
      expect((await call('get', '/api/notifications', fourth)).body).toMatchObject({ code: 'MFA_REQUIRED', details: { sessions: 3 } });
      expect(await rowOf(oldest)).toMatchObject({ endedAt: null });
      expect(await open(await confirmed(fourth))).toBe('open');
      expect(await rowOf(oldest)).toMatchObject({ endedReason: 'replaced' });
      // With a place free there is nothing to announce.
      await owner.userSession.updateMany({ where: { userId: guard, endedAt: null }, data: { endedAt: new Date(), endedReason: 'signed_out' } });
      const alone = (await call('get', '/api/notifications', await signIn(guard))).body;
      expect(alone.code).toBe('MFA_REQUIRED');
      expect(alone.details).toBeUndefined();
    } finally {
      await owner.tenant.update({ where: { id: t.tenant.id }, data: { passkeysRequired: false } });
      forgetFeatures(t.tenant.id);
    }
  });

  it('HR-level powers hold one', async () => {
    const first = await placed(hr, 5);
    const second = await signIn(hr);
    expect(await open(second)).toBe('MFA_REQUIRED');
    expect(await open(first)).toBe('open');
    expect(await open(await confirmed(second))).toBe('open');
    expect(await open(first)).toBe('SESSION_REPLACED');
  });

  it('sign-ins that are over, or not used for too long, hold no place', async () => {
    const [a, b, c] = [await placed(guard, 200), await placed(guard, 20), await placed(guard, 10)];
    await owner.userSession.update({ where: { id: a.sid }, data: { lastActiveAt: new Date(Date.now() - 31 * 60_000) } });
    const d = await signIn(guard);
    expect(await open(d)).toBe('open');
    expect((await call('post', '/api/auth/logout', b)).status).toBeLessThan(300);
    const e = await signIn(guard);
    expect(await open(e)).toBe('open');
    for (const s of [c, d, e]) expect(await open(s)).toBe('open');
    expect(await told(guard, 'session_replaced')).toBe(0);
  });

  it('sign-ins at the same moment never hold more places than allowed', async () => {
    const many = await Promise.all(Array.from({ length: 6 }, () => signIn(guard)));
    const got = await Promise.all(many.map(open));
    expect(got.filter((g) => g === 'open')).toHaveLength(3);
    expect(got.filter((g) => g === 'MFA_REQUIRED')).toHaveLength(3);
    const all = await Promise.all((await Promise.all(many.map(confirmed))).map(open));
    expect(all.every((g) => g === 'open' || g === 'SESSION_REPLACED')).toBe(true);
    expect(await owner.userSession.count({ where: { userId: guard, endedAt: null, admittedAt: { not: null } } })).toBe(3);
  });
});

describe('a person’s own list', () => {
  it('shows their sign-ins and nobody else’s, with this one marked', async () => {
    await placed(other, 5);
    const [a, b] = [await placed(guard, 20), await placed(guard, 10)];
    const r = await call('get', '/api/me/sessions', b);
    expect(r.body.most).toBe(3);
    expect(r.body.sessions).toEqual([
      { id: b.sid, device: 'Chrome, Windows', startedAt: expect.any(String), lastActiveAt: expect.any(String), current: true },
      { id: a.sid, device: 'Chrome, Windows', startedAt: expect.any(String), lastActiveAt: expect.any(String), current: false },
    ]);
  });

  it('ends one, with quick punch on that device, and never someone else’s', async () => {
    const theirs = await placed(other, 5);
    const [a, b] = [await placed(guard, 20), await placed(guard, 10)];
    const remembered = await call('post', '/api/quick/device', a);
    const device = String(remembered.headers['set-cookie']).split(';')[0]!;
    expect((await call('get', '/api/quick', { cookie: device })).body).toMatchObject({ firstName: expect.any(String) });
    expect((await call('delete', `/api/me/sessions/${theirs.sid}`, b)).status).toBe(404);
    expect(await open(theirs)).toBe('open');
    expect((await call('delete', `/api/me/sessions/${a.sid}`, b)).status).toBe(204);
    expect(await open(a)).toBe('SESSION_ENDED');
    expect((await call('get', '/api/quick', { cookie: device })).body).toBeNull();
    expect(await open(b)).toBe('open');
  });

  it('lists a phone that still takes quick punch after its sign-in ended, and forgets it', async () => {
    const a = await placed(guard, 20);
    const device = String((await call('post', '/api/quick/device', a)).headers['set-cookie']).split(';')[0]!;
    const b = await placed(guard, 10);
    expect((await call('get', '/api/me/sessions', b)).body.devices).toEqual([]);
    await owner.userSession.update({ where: { id: a.sid }, data: { endedAt: new Date(), endedReason: 'idle' } });
    const { devices } = (await call('get', '/api/me/sessions', b)).body as { devices: Array<{ id: string; device: string }> };
    expect(devices).toEqual([expect.objectContaining({ device: 'Chrome, Windows' })]);
    const x = await placed(other, 5);
    expect((await call('delete', `/api/me/quick-devices/${devices[0]!.id}`, x)).status).toBe(404);
    expect((await call('delete', `/api/me/quick-devices/${devices[0]!.id}`, b)).status).toBe(204);
    expect((await call('get', '/api/quick', { cookie: device })).body).toBeNull();
  });

  it('ends every other one, a half-finished sign-in too, and keeps this one', async () => {
    const [a, b, c] = [await placed(guard, 30), await placed(guard, 20), await placed(guard, 10)];
    const pending = await signIn(guard);
    const kept = String((await call('post', '/api/quick/device', c)).headers['set-cookie']).split(';')[0]!;
    const r = await call('delete', '/api/me/sessions', c);
    expect(r.body).toEqual({ ended: 3 });
    for (const s of [a, b, pending]) expect(await open(s)).toBe('SESSION_ENDED');
    expect(await open(c)).toBe('open');
    expect((await call('get', '/api/quick', { cookie: kept })).body).not.toBeNull();
  });
});

describe('a sign-in from the version before', () => {
  it('has only its refresh tokens until it next refreshes, and ends with all the others', async () => {
    const old = await signIn(guard);
    await owner.userSession.delete({ where: { id: old.sid } });
    const here = await placed(guard, 5);
    expect((await call('delete', '/api/me/sessions', here)).body).toEqual({ ended: 1 });
    expect((await call('post', '/api/auth/refresh', { cookie: old.cookie })).status).toBe(401);
    expect(await open(here)).toBe('open');
  });
});

describe('HR ends everything a person has open', () => {
  it('every device at once, quick punch too; the person is told and can sign in again', async () => {
    const admin = await placed(hr, 5);
    const [a, b] = [await placed(guard, 20), await placed(guard, 10)];
    const device = String((await call('post', '/api/quick/device', a)).headers['set-cookie']).split(';')[0]!;
    expect((await call('post', `/api/users/${guard}/end-sessions`, admin)).body).toEqual({ ended: 2 });
    for (const s of [a, b]) expect(await open(s)).toBe('SESSION_ENDED');
    expect((await call('post', '/api/auth/refresh', { cookie: a.cookie })).status).toBe(401);
    expect((await call('get', '/api/quick', { cookie: device })).body).toBeNull();
    expect(await told(guard, 'sessions_ended_by_hr')).toBe(1);
    expect(await owner.auditLog.count({ where: { actorId: hr, action: 'session.ended_by_hr', entityId: guard } })).toBe(1);
    expect(await open(await signIn(guard))).toBe('open');
  });

  it('a department’s HR helper signs out their staff, never someone whose access goes beyond theirs', async () => {
    const position = t.position.id;
    const role = await owner.customRole.create({ data: { tenantId: t.tenant.id, name: 'Pool HR helper', permissions: ['users.read', 'users.write'], scopePositionIds: [position] } });
    await owner.userCustomRole.create({ data: { tenantId: t.tenant.id, userId: other, customRoleId: role.id } });
    for (const userId of [guard, hr]) await owner.userPosition.createMany({ data: [{ tenantId: t.tenant.id, userId, positionId: position }], skipDuplicates: true });
    forgetCustomPermissions(t.tenant.id);
    try {
      const [admin, helper, g] = [await placed(hr, 5), await placed(other, 5), await placed(guard, 5)];
      expect((await call('post', `/api/users/${hr}/end-sessions`, helper)).body.code).toBe('SESSIONS_PROTECTED');
      expect(await open(admin)).toBe('open');
      expect((await call('post', `/api/users/${guard}/end-sessions`, helper)).status).toBe(200);
      expect(await open(g)).toBe('SESSION_ENDED');
    } finally {
      await owner.userCustomRole.deleteMany({ where: { customRoleId: role.id } });
      await owner.customRole.delete({ where: { id: role.id } });
      await owner.userPosition.deleteMany({ where: { userId: hr } });
      forgetCustomPermissions(t.tenant.id);
    }
  });

  it('only with that permission, in this organization, and not for oneself', async () => {
    const admin = await placed(hr, 5);
    const g = await placed(guard, 5);
    expect((await call('post', `/api/users/${other}/end-sessions`, g)).status).toBe(403);
    expect((await call('post', `/api/users/${hr}/end-sessions`, admin)).body.code).toBe('OWN_SESSIONS');
    const elsewhere = await seedTenant(`${SUB}2`, 1);
    expect((await call('post', `/api/users/${elsewhere.users[0]!.id}/end-sessions`, admin)).status).toBe(404);
    expect(await open(g)).toBe('open');
  });
});
