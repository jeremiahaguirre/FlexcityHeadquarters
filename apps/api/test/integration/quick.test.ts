import { type KeyObject, createHash, createSign, generateKeyPairSync } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { quickMayOpen } from '../../src/auth/middleware.js';
import { resetLimits } from '../../src/auth/rateLimit.js';
import { hashPassword, signAccessToken, verifyAccessToken } from '../../src/auth/tokens.js';
import { withTenant } from '../../src/lib/db.js';
import { forgetActive } from '../../src/services/people/customRoles.js';
import { forgetFeatures } from '../../src/services/platform/features.js';
import { applyRetention } from '../../src/services/privacy/retention.js';
import { app as appDb, owner, seedTenant } from './fixtures.js';

/** Quick punch (SECURITY.md D-33): a known device, a passkey or the kiosk PIN, and only punches and working-alone check-ins. */
const server = createApp();
const SUB = 'quick';
const PASSWORD = 'correct horse battery staple';
const PIN = '4826';
let t: Awaited<ReturnType<typeof seedTenant>>;
let guard: string;
let privateKey: KeyObject;

const signIn = async (email = `guard0@${SUB}.test`) => (await request(server).post('/api/auth/login').set('x-tenant-subdomain', SUB).send({ email, password: PASSWORD })).body.accessToken as string;
const call = (method: 'get' | 'post' | 'patch' | 'delete', path: string, o: { token?: string; device?: string; body?: object } = {}) => {
  let r = request(server)[method](path).set('x-tenant-subdomain', SUB);
  if (o.device) r = r.set('Cookie', o.device);
  if (o.token) r = r.auth(o.token, { type: 'bearer' });
  return method === 'post' || method === 'patch' ? r.send(o.body ?? {}) : r;
};
const deviceCookie = (r: { headers: Record<string, unknown> }) => String(r.headers['set-cookie']).split(';')[0]!;
/** Signs in with a password, remembers the device, and returns its cookie. */
async function remember(email?: string, device?: string) {
  // More devices than sign-ins allowed at once (sessionCount.test.ts): the earlier ones are over, as after 30 minutes.
  await owner.userSession.updateMany({ where: { tenantId: t.tenant.id, endedAt: null }, data: { endedAt: new Date(), endedReason: 'idle' } });
  const r = await call('post', '/api/quick/device', { token: await signIn(email), device });
  expect(r.status).toBe(204);
  return deviceCookie(r);
}
const withPin = (device: string, pin = PIN) => call('post', '/api/quick/unlock', { device, body: { pin } });

/** What a phone's passkey answers to a challenge. */
function assertion(options: { challenge: string; rpId: string }) {
  const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin: `http://${options.rpId}:3000`, crossOrigin: false }));
  const counter = Buffer.alloc(4);
  const authData = Buffer.concat([createHash('sha256').update(options.rpId).digest(), Buffer.from([0x05]), counter]);
  const signature = createSign('SHA256').update(Buffer.concat([authData, createHash('sha256').update(clientData).digest()])).sign(privateKey);
  const id = Buffer.from('quick-credential').toString('base64url');
  return { id, rawId: id, type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: clientData.toString('base64url'), authenticatorData: authData.toString('base64url'), signature: signature.toString('base64url') } };
}

beforeAll(async () => {
  t = await seedTenant(SUB, 2);
  guard = t.users[0]!.id;
  await owner.user.update({ where: { id: guard }, data: { employeeNumber: 'Q100', kioskPinHash: await hashPassword(`kiosk:${PIN}`), passwordHash: await hashPassword(PASSWORD) } });
  await owner.user.update({ where: { id: t.users[1]!.id }, data: { passwordHash: await hashPassword(PASSWORD) } });
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  privateKey = pair.privateKey;
  const jwk = pair.publicKey.export({ format: 'jwk' });
  // COSE: {1: 2 (EC2), 3: -7 (ES256), -1: 1 (P-256), -2: x, -3: y}
  const cose = Buffer.concat([Buffer.from('a5010203262001215820', 'hex'), Buffer.from(jwk.x!, 'base64url'), Buffer.from('225820', 'hex'), Buffer.from(jwk.y!, 'base64url')]);
  await owner.passkey.create({ data: { tenantId: t.tenant.id, userId: guard, credentialId: Buffer.from('quick-credential').toString('base64url'), publicKey: cose, name: 'Phone' } });
});
beforeEach(() => resetLimits());
afterAll(async () => {
  await appDb.$disconnect();
  await owner.$disconnect();
});

describe('quick punch', () => {
  it('knows only a device the person has fully signed in on, by an HttpOnly cookie', async () => {
    expect((await call('get', '/api/quick')).body).toBeNull();
    expect((await call('post', '/api/quick/device')).status).toBe(401);
    expect((await withPin('fh_quick=not-a-device')).body.code).toBe('QUICK_UNKNOWN');
    const r = await call('post', '/api/quick/device', { token: await signIn() });
    expect(String(r.headers['set-cookie'])).toMatch(/^fh_quick=[\w-]{43}; Max-Age=\d+; Path=\/api\/quick; Expires=[^;]+; HttpOnly; SameSite=Strict$/);
    expect((await call('get', '/api/quick', { device: deviceCookie(r) })).body).toEqual({ firstName: 'Guard0', pin: true, passkey: true });
    // Only its hash is stored.
    expect(await owner.trustedDevice.count({ where: { tokenHash: deviceCookie(r).split('=')[1]! } })).toBe(0);
  });

  it('a session that still owes its second factor can’t have the device remembered', async () => {
    await owner.tenant.update({ where: { id: t.tenant.id }, data: { passkeysRequired: true } });
    forgetFeatures(t.tenant.id);
    try {
      expect((await call('post', '/api/quick/device', { token: await signIn() })).body.code).toBe('MFA_REQUIRED');
    } finally {
      await owner.tenant.update({ where: { id: t.tenant.id }, data: { passkeysRequired: false } });
      forgetFeatures(t.tenant.id);
    }
  });

  it('the PIN opens a punch in and out, and nothing else', async () => {
    const device = await remember();
    const { accessToken: token } = (await withPin(device)).body as { accessToken: string };
    const claims = await verifyAccessToken(token);
    expect(claims).toMatchObject({ sub: guard, quick: true });
    expect([claims.mfa, claims.pk, claims.aat]).toEqual([false, undefined, undefined]);
    const state = await call('get', '/api/quick/state', { token });
    expect(state.body).toMatchObject({ userId: guard, firstName: 'Guard0', punches: true, open: null, shift: null, facilities: [{ id: t.facility.id, name: 'Rec Centre' }], positions: [{ id: t.position.id }] });
    expect((await call('post', '/api/timeclock/in', { token, body: { facilityId: t.facility.id, positionId: t.position.id } })).status).toBe(201);
    expect((await call('get', '/api/quick/state', { token })).body.open).toMatchObject({ facility: 'Rec Centre' });
    expect((await call('post', '/api/timeclock/out', { token })).status).toBe(200);
    for (const [method, path] of [['get', '/api/me'], ['get', '/api/me/shifts?from=2026-12-01T00:00:00Z&to=2026-12-31T00:00:00Z'], ['get', '/api/users'], ['get', '/api/timeclock/in'], ['post', '/api/quick/device'], ['post', '/api/me/lone-work'], ['post', '/api/me/lone-work/end'], ['post', '/api/me/password'], ['post', '/api/auth/step-up'], ['post', '/api/me/passkeys/options']] as const) {
      const r = await call(method, path, { token });
      expect([r.status, r.body.code], `${method} ${path}`).toEqual([403, 'QUICK_ONLY']);
    }
    // It isn't a session: there is nothing to renew it with.
    expect((await call('post', '/api/auth/refresh', { device })).status).toBe(401);
    expect(await owner.auditLog.count({ where: { action: 'quick.unlock', entityId: guard } })).toBe(1);
  });

  it('the allowed list is judged on the path the router reads', () => {
    expect(quickMayOpen('POST', '/api/Timeclock/in/')).toBe(true);
    for (const [m, u] of [['POST', '/api/timeclock/in/../../users'], ['GET', '/api/timeclock/in'], ['POST', '/api/me/lone-work'], ['POST', '/api/me/lone-work/%zz']] as const) expect(quickMayOpen(m, u), `${m} ${u}`).toBe(false);
  });

  it('a passkey opens it too; the answer works once, and only for this person', async () => {
    const device = await remember();
    const o = await call('post', '/api/quick/passkey/options', { device });
    expect(o.status).toBe(200);
    const body = { challengeId: o.body.challengeId, response: assertion(o.body.options) };
    const other = await remember(`guard1@${SUB}.test`);
    expect((await call('post', '/api/quick/passkey/options', { device: other })).body.code).toBe('NO_PASSKEY');
    const r = await call('post', '/api/quick/unlock', { device, body });
    expect(r.status).toBe(200);
    expect(await verifyAccessToken(r.body.accessToken)).toMatchObject({ sub: guard, quick: true });
    expect((await call('post', '/api/quick/unlock', { device, body })).body.code).toBe('PASSKEY_EXPIRED');
    // A challenge for signing in isn't one for quick punch.
    const login = await request(server).post('/api/auth/passkey/options').set('x-tenant-subdomain', SUB).send({});
    expect((await call('post', '/api/quick/unlock', { device, body: { challengeId: login.body.challengeId, response: assertion(login.body.options) } })).status).not.toBe(200);
    // Another person's device doesn't take this person's passkey.
    const o2 = await call('post', '/api/quick/passkey/options', { device });
    expect((await call('post', '/api/quick/unlock', { device: other, body: { challengeId: o2.body.challengeId, response: assertion(o2.body.options) } })).status).not.toBe(200);
  });

  it('answers a working-alone check and calls for help; starting and ending need a sign-in', async () => {
    const full = await signIn();
    expect((await call('post', '/api/me/lone-work', { token: full, body: { location: 'Pump station 4', intervalMinutes: 30 } })).status).toBe(201);
    await owner.loneWorkSession.updateMany({ where: { userId: guard }, data: { status: 'OVERDUE', overdueAt: new Date() } });
    const { accessToken: token } = (await withPin(await remember())).body as { accessToken: string };
    expect((await call('get', '/api/quick/state', { token })).body.loneWork).toMatchObject({ location: 'Pump station 4', status: 'OVERDUE' });
    expect((await call('post', '/api/me/lone-work/check-in', { token })).body.status).toBe('ACTIVE');
    expect((await call('post', '/api/me/lone-work/help', { token })).body.status).toBe('HELP');
  });

  it('five wrong PINs forget the device and lock the number at the kiosk too', async () => {
    const device = await remember();
    for (let i = 0; i < 4; i++) expect((await withPin(device, '9999')).body.code).toBe('QUICK_WRONG_PIN');
    expect((await withPin(device, '9999')).body.code).toBe('QUICK_FORGOTTEN');
    expect((await withPin(device)).body.code).toBe('QUICK_UNKNOWN');
    expect((await call('get', '/api/quick', { device })).body).toBeNull();
    // A second known device doesn't give more guesses, and the kiosk's count is the same one.
    expect((await withPin(await remember())).body.code).toBe('QUICK_LOCKED');
    expect(await owner.auditLog.count({ where: { action: { in: ['quick.device_forgotten', 'quick.pin_locked'] }, entityId: guard } })).toBe(2);
  });

  it('parallel wrong PINs are counted one by one', async () => {
    const device = await remember();
    const codes = (await Promise.all(Array.from({ length: 12 }, () => withPin(device, '9999')))).map((r) => r.body.code as string);
    // Five are checked: one of them forgets the device, one at most is told of the lock. The rest never are.
    expect(codes.filter((c) => c === 'QUICK_FORGOTTEN')).toHaveLength(1);
    expect(codes.filter((c) => c === 'QUICK_WRONG_PIN').length).toBeLessThanOrEqual(4);
    expect(codes.filter((c) => !['QUICK_FORGOTTEN', 'QUICK_WRONG_PIN', 'QUICK_LOCKED', 'QUICK_UNKNOWN'].includes(c))).toEqual([]);
    expect(await owner.trustedDevice.findFirst({ where: { userId: guard }, orderBy: { createdAt: 'desc' } })).toMatchObject({ failedPins: 5, revokedAt: expect.any(Date) });
    expect((await withPin(device)).body.code).toBe('QUICK_UNKNOWN');
  });

  it('more parallel tries than the connection pool holds neither stall the API nor escape the counts', async () => {
    const before = process.env.RATE_LIMIT_STORE;
    process.env.RATE_LIMIT_STORE = 'database';
    try {
      const device = await remember();
      const began = Date.now();
      const tries = Promise.all(Array.from({ length: 50 }, () => withPin(device, '9999')));
      expect((await call('get', '/api/public/tenant')).status).toBe(200);
      const answers = await tries;
      expect(Date.now() - began).toBeLessThan(8000);
      expect(answers.filter((r) => r.status >= 500)).toEqual([]);
      expect(await owner.trustedDevice.findFirst({ where: { userId: guard }, orderBy: { createdAt: 'desc' } })).toMatchObject({ failedPins: 5, revokedAt: expect.any(Date) });
      expect(await owner.rateLimitHit.count({ where: { key: { endsWith: ':Q100:locks' } } })).toBe(1);
    } finally {
      await owner.rateLimitHit.deleteMany();
      if (before === undefined) delete process.env.RATE_LIMIT_STORE;
      else process.env.RATE_LIMIT_STORE = before;
    }
  });

  it('is forgotten on sign-out, for the next person on the device, after 30 days and when sessions end', async () => {
    const first = await remember();
    const open = (await withPin(first)).body.accessToken as string;
    // Signing in again on the same device keeps it; someone else signing in takes it over.
    expect(await remember(undefined, first)).toBe(first);
    const second = await remember(`guard1@${SUB}.test`, first);
    expect(second).not.toBe(first);
    expect((await call('get', '/api/quick', { device: first })).body).toBeNull();
    expect((await call('get', '/api/quick', { device: second })).body).toEqual({ firstName: 'Guard1', pin: false, passkey: false });

    // Someone who never punches signs in on it: nobody's quick punch is offered there any more.
    const office = `office@${SUB}.test`;
    await owner.user.create({ data: { tenantId: t.tenant.id, roles: ['UNION_STEWARD'], employmentStatus: 'FULL_TIME', firstName: 'Avery', lastName: 'Oak', email: office, passwordHash: await hashPassword(PASSWORD) } });
    const theirs = await remember();
    const taken = await call('post', '/api/quick/device', { token: await signIn(office), device: theirs });
    expect([taken.status, String(taken.headers['set-cookie']).split(';')[0]]).toEqual([204, 'fh_quick=']);
    expect((await call('get', '/api/quick', { device: theirs })).body).toBeNull();

    const out = await remember();
    expect((await call('delete', '/api/quick/device', { device: out })).status).toBe(204);
    expect((await withPin(out)).body.code).toBe('QUICK_UNKNOWN');

    const old = await remember();
    await owner.trustedDevice.updateMany({ where: { userId: guard, revokedAt: null }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await withPin(old)).body.code).toBe('QUICK_UNKNOWN');

    const ended = await remember();
    await owner.user.update({ where: { id: guard }, data: { sessionsVersion: { increment: 1 } } });
    expect((await withPin(ended)).body.code).toBe('QUICK_UNKNOWN');
    forgetActive(guard);
    expect((await call('get', '/api/quick/state', { token: open })).body.code).toBe('SESSION_ENDED');
  });

  it('30 days run from the last full sign-in, not from opening the app', async () => {
    const aat = Math.floor(Date.now() / 1000) - 10 * 86_400;
    const { sessionsVersion } = await owner.user.findUniqueOrThrow({ where: { id: guard } });
    const token = await signAccessToken({ sub: guard, tid: t.tenant.id, roles: ['STAFF'], aat, sv: sessionsVersion });
    const device = deviceCookie(await call('post', '/api/quick/device', { token }));
    const row = await owner.trustedDevice.findUniqueOrThrow({ where: { tokenHash: createHash('sha256').update(device.split('=')[1]!).digest('hex') } });
    expect(row.expiresAt.getTime()).toBe((aat + 30 * 86_400) * 1000);
  });

  it('deactivating someone forgets their devices for good, even if they come back', async () => {
    const device = await remember();
    const hrId = (await owner.user.create({ data: { tenantId: t.tenant.id, roles: ['HR_ADMIN'], employmentStatus: 'FULL_TIME', firstName: 'Robin', lastName: 'Ash', email: `hr@${SUB}.test` } })).id;
    const token = await signAccessToken({ sub: hrId, tid: t.tenant.id, roles: ['HR_ADMIN'], aat: Math.floor(Date.now() / 1000), mfa: true, pk: true });
    for (const status of ['INACTIVE', 'ACTIVE']) {
      const r = await call('patch', `/api/users/${guard}`, { token, body: { status } });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
    }
    expect((await withPin(device)).body.code).toBe('QUICK_UNKNOWN');

    // Finishing an offboarding does the same, and ends their sessions.
    const last = await remember();
    const left = await owner.offboarding.create({ data: { tenantId: t.tenant.id, userId: guard, lastDay: new Date('2026-12-22'), reason: 'RESIGNATION', checklist: [], createdById: hrId } });
    const done = await call('post', `/api/offboarding/${left.id}/complete`, { token });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(await owner.refreshToken.count({ where: { userId: guard, revokedAt: null } })).toBe(0);
    await owner.user.update({ where: { id: guard }, data: { status: 'ACTIVE' } });
    expect((await withPin(last)).body.code).toBe('QUICK_UNKNOWN');
  });

  it('the limit on new devices never leaves the last person’s quick punch behind', async () => {
    const token = await signIn(`guard1@${SUB}.test`);
    for (let i = 0; i < 20; i++) expect((await call('post', '/api/quick/device', { token })).status).toBe(204);
    const theirs = await remember();
    const r = await call('post', '/api/quick/device', { token, device: theirs });
    expect([r.status, String(r.headers['set-cookie']).split(';')[0]]).toEqual([429, 'fh_quick=']);
    expect((await withPin(theirs)).body.code).toBe('QUICK_UNKNOWN');
  });

  it('a terminated person’s devices stop working; ended devices are cleaned up', async () => {
    const device = await remember();
    await owner.user.update({ where: { id: guard }, data: { status: 'TERMINATED' } });
    expect((await call('get', '/api/quick', { device })).body).toBeNull();
    expect((await withPin(device)).body.code).toBe('QUICK_UNKNOWN');
    await owner.trustedDevice.updateMany({ where: { userId: guard, revokedAt: null }, data: { revokedAt: new Date(Date.now() - 1000) } });
    await withTenant(t.tenant.id, (tx) => applyRetention(tx));
    expect(await owner.trustedDevice.count({ where: { userId: guard } })).toBe(0);
  });
});
