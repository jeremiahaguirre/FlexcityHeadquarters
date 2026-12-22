/**
 * Automatic sign-out (the owner's decision 2): 30 minutes without use and 12 hours in all; with
 * HR-level powers 15 minutes and 4 hours. Judged on every request and every refresh.
 */
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { resetLimits } from '../../src/auth/rateLimit.js';
import { forgetSessionClock } from '../../src/auth/sessions.js';
import { hashPassword, issueRefreshToken, signAccessToken, verifyAccessToken } from '../../src/auth/tokens.js';
import { app as appDb, owner, seedTenant } from './fixtures.js';

const server = createApp();
const SUB = 'limits';
const PASSWORD = 'correct horse battery staple';
const MIN = 60_000;
let t: Awaited<ReturnType<typeof seedTenant>>;
let hr = '';
const email = { hr: `hr@${SUB}.test`, guard: '' };

type Session = { token: string; cookie: string; sid: string };
async function signIn(who: 'hr' | 'guard'): Promise<Session> {
  const r = await request(server).post('/api/auth/login').set('x-tenant-subdomain', SUB).send({ email: email[who], password: PASSWORD });
  expect(r.status).toBe(200);
  const token = r.body.accessToken as string;
  return { token, cookie: String(r.headers['set-cookie']).split(';')[0]!, sid: (await verifyAccessToken(token)).sid! };
}
const get = (s: { token: string }, path = '/api/me', idle?: number) => {
  const r = request(server).get(path).set('x-tenant-subdomain', SUB).auth(s.token, { type: 'bearer' });
  return idle === undefined ? r : r.set('x-fh-idle', String(idle));
};
const refresh = (s: { cookie: string }) => request(server).post('/api/auth/refresh').set('x-tenant-subdomain', SUB).set('Cookie', s.cookie);
/** As if the sign-in were this old and last used this long ago. */
async function age(s: Session, startedMin: number, activeMin: number) {
  await owner.userSession.update({ where: { id: s.sid }, data: { startedAt: new Date(Date.now() - startedMin * MIN), lastActiveAt: new Date(Date.now() - activeMin * MIN) } });
  await forgetSessionClock(s.sid);
}
const row = (s: Session) => owner.userSession.findUniqueOrThrow({ where: { id: s.sid } });
const answer = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];

beforeAll(async () => {
  t = await seedTenant(SUB, 1);
  const passwordHash = await hashPassword(PASSWORD);
  hr = (await owner.user.create({ data: { tenantId: t.tenant.id, roles: ['HR_ADMIN'], employmentStatus: 'FULL_TIME', firstName: 'Robin', lastName: 'Ash', email: email.hr, passwordHash } })).id;
  email.guard = (await owner.user.update({ where: { id: t.users[0]!.id }, data: { passwordHash } })).email;
});
beforeEach(() => resetLimits());
afterAll(async () => {
  await appDb.$disconnect();
  await owner.$disconnect();
});

describe('signed out after a while without use', () => {
  it('staff after 30 minutes, for good: the token, the refresh cookie and the session all end', async () => {
    const s = await signIn('guard');
    await age(s, 60, 29);
    expect((await get(s)).status).toBe(200);
    await age(s, 60, 31);
    expect(answer(await get(s))).toEqual([401, 'SESSION_IDLE']);
    expect(await row(s)).toMatchObject({ endedReason: 'idle' });
    expect((await refresh(s)).status).toBe(401);
    expect((await get(s)).status).toBe(401);
  });

  it('people with HR-level powers after 15, and refreshing first doesn’t help', async () => {
    const s = await signIn('hr');
    await age(s, 60, 14);
    expect((await get(s)).status).toBe(200);
    await age(s, 60, 16);
    const renewed = await refresh(s);
    expect(renewed.status).toBe(200);
    expect(answer(await get({ token: renewed.body.accessToken as string }))).toEqual([401, 'SESSION_IDLE']);
  });

  it('a screen refreshing by itself isn’t use; a tap a moment ago is', async () => {
    const s = await signIn('guard');
    await age(s, 60, 20);
    expect((await get(s, '/api/me', 20 * 60)).status).toBe(200);
    expect(Date.now() - (await row(s)).lastActiveAt.getTime()).toBeGreaterThan(19 * MIN);
    expect((await get(s, '/api/me/session', 20 * 60)).body).toMatchObject({ idleLeft: expect.closeTo(600, -1), left: expect.closeTo(11 * 3600, -2), idleMinutes: 30 });
    expect((await get(s, '/api/me', 5)).status).toBe(200);
    expect(Date.now() - (await row(s)).lastActiveAt.getTime()).toBeLessThan(MIN);
    // An idle header can only ever leave the recorded time as it was.
    await get(s, '/api/me', 25 * 60);
    expect(Date.now() - (await row(s)).lastActiveAt.getTime()).toBeLessThan(MIN);
  });

  it('another server process having seen the person in use counts: the stored time decides', async () => {
    const s = await signIn('guard');
    await age(s, 60, 29.99);
    expect((await get(s, '/api/me', 3600)).status).toBe(200); // now remembered here as 29.99 minutes old
    await owner.userSession.update({ where: { id: s.sid }, data: { lastActiveAt: new Date() } }); // …while used elsewhere
    await new Promise((r) => setTimeout(r, 1000));
    expect((await get(s, '/api/me', 3600)).status).toBe(200);
  });

  it('a refresh past the limit is refused with the reason', async () => {
    const s = await signIn('guard');
    await age(s, 60, 31);
    const r = await refresh(s);
    expect(answer(r)).toEqual([401, 'SESSION_IDLE']);
    expect(String(r.headers['set-cookie'])).toContain('fc_refresh=;');
    expect(answer(await get(s))).toEqual([401, 'SESSION_IDLE']);
  });
});

describe('signed out after the longest time allowed, however busy', () => {
  it('staff 12 hours, HR-level powers 4', async () => {
    const s = await signIn('guard');
    await age(s, 11.9 * 60, 0);
    expect((await get(s)).status).toBe(200);
    const r = await refresh(s);
    // The new cookie and token last no longer than the session can.
    expect(Number(/Max-Age=(\d+)/.exec(String(r.headers['set-cookie']))![1])).toBeLessThanOrEqual(6 * 60);
    expect((await owner.refreshToken.findFirstOrThrow({ where: { familyId: s.sid, revokedAt: null } })).expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 6 * MIN);
    await age(s, 12.1 * 60, 0);
    expect(answer(await get(s))).toEqual([401, 'SESSION_EXPIRED']);

    const h = await signIn('hr');
    await age(h, 3.9 * 60, 0);
    expect((await get(h)).status).toBe(200);
    await age(h, 4.1 * 60, 0);
    expect(answer(await get(h))).toEqual([401, 'SESSION_EXPIRED']);
  });

  it('confirming it’s you doesn’t stretch it', async () => {
    const s = await signIn('guard');
    await age(s, 11.9 * 60, 0);
    const r = await request(server).post('/api/auth/step-up').set('x-tenant-subdomain', SUB).set('Cookie', s.cookie).auth(s.token, { type: 'bearer' }).send({ password: PASSWORD });
    expect(r.status).toBe(200);
    expect((await verifyAccessToken(r.body.accessToken as string)).sid).toBe(s.sid);
    await age(s, 12.1 * 60, 0);
    expect((await get({ token: r.body.accessToken as string })).status).toBe(401);
  });
});

describe('the session row', () => {
  it('signing out ends the access token too, and only that session', async () => {
    const [a, b] = [await signIn('guard'), await signIn('guard')];
    expect((await request(server).post('/api/auth/logout').set('x-tenant-subdomain', SUB).set('Cookie', a.cookie)).status).toBe(204);
    expect(answer(await get(a))).toEqual([401, 'SESSION_ENDED']);
    expect((await get(b)).status).toBe(200);
  });

  it('a token can’t borrow someone else’s session, or one that doesn’t exist', async () => {
    const mine = await signIn('guard');
    for (const sid of [mine.sid, '00000000-0000-4000-8000-000000000000']) {
      const token = await signAccessToken({ sub: hr, tid: t.tenant.id, roles: ['HR_ADMIN'], sid });
      expect(answer(await get({ token }))).toEqual([401, 'SESSION_ENDED']);
    }
    expect((await get(mine)).status).toBe(200);
  });

  it('a sign-in from before the release gets its row at its next refresh, started when it did', async () => {
    const raw = await issueRefreshToken(owner as never, t.tenant.id, t.users[0]!.id);
    const { familyId } = await owner.refreshToken.findFirstOrThrow({ where: { userId: t.users[0]!.id }, orderBy: { createdAt: 'desc' } });
    const began = new Date(Date.now() - 3 * 60 * MIN);
    await owner.refreshToken.updateMany({ where: { familyId }, data: { createdAt: began } });
    await owner.userSession.delete({ where: { id: familyId } });
    expect((await refresh({ cookie: `fc_refresh=${raw}` })).status).toBe(200);
    expect((await owner.userSession.findUniqueOrThrow({ where: { id: familyId } })).startedAt).toEqual(began);
  });

  it('…and confirming it’s you gives its token the session, so the limits apply to it', async () => {
    const userId = t.users[0]!.id;
    const raw = await issueRefreshToken(owner as never, t.tenant.id, userId);
    const { familyId } = await owner.refreshToken.findFirstOrThrow({ where: { userId }, orderBy: { createdAt: 'desc' } });
    await owner.userSession.delete({ where: { id: familyId } });
    const old = await signAccessToken({ sub: userId, tid: t.tenant.id, roles: ['LIFEGUARD'] });
    const r = await request(server).post('/api/auth/step-up').set('x-tenant-subdomain', SUB).set('Cookie', `fc_refresh=${raw}`).auth(old, { type: 'bearer' }).send({ password: PASSWORD });
    const token = r.body.accessToken as string;
    expect((await verifyAccessToken(token)).sid).toBe(familyId);
    expect((await get({ token })).status).toBe(200);
  });
});
