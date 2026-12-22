/**
 * A password alone doesn't become a second factor (SEC-02), and a changed password or a removed
 * passkey ends everyone else's sessions (SEC-31); a re-enabled or reset console admin starts with no
 * sessions (SEC-34).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/services/auth/passkeys.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/services/auth/passkeys.js')>();
  return {
    ...real,
    verifyRegistration: async (_rp: unknown, _id: string, _purpose: string, response: { id: string; who: { userId?: string } }) => ({ challenge: response.who, credentialId: response.id, publicKey: Buffer.from('test-key'), counter: 0, transports: [] }),
  };
});

const { createApp } = await import('../../src/app.js');
const { resetLimits } = await import('../../src/auth/rateLimit.js');
const { hashPassword, signAccessToken } = await import('../../src/auth/tokens.js');
const { setPlatformAdmin } = await import('../../src/auth/platform.js');
const { app: appDb, owner, seedTenant } = await import('./fixtures.js');

const server = createApp();
const SUB = 'sessions';
const PASSWORD = 'correct horse battery staple';
const EMAIL = `hr@${SUB}.test`;
let t: Awaited<ReturnType<typeof seedTenant>>;
let hrId = '';
const as = (token: string, cookie?: string) => {
  const w = <T extends request.Test>(r: T) => (cookie ? r.set('Cookie', cookie) : r).set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' });
  return { get: (p: string) => w(request(server).get(p)), post: (p: string, b: object = {}) => w(request(server).post(p)).send(b), delete: (p: string) => w(request(server).delete(p)) };
};
const signIn = async () => {
  const r = await request(server).post('/api/auth/login').set('x-tenant-subdomain', SUB).send({ email: EMAIL, password: PASSWORD });
  expect(r.status).toBe(200);
  return { token: r.body.accessToken as string, cookie: String(r.headers['set-cookie']).split(';')[0]! };
};
const enrol = (token: string, cookie: string) => as(token, cookie).post('/api/auth/passkeys', { challengeId: randomUUID(), response: { id: `cred-${randomBytes(4).toString('hex')}`, who: { userId: hrId } } });

beforeAll(async () => {
  t = await seedTenant(SUB, 0);
  await owner.tenant.update({ where: { id: t.tenant.id }, data: { mfaRoles: ['HR_ADMIN'], mfaCodes: true } });
  hrId = (await owner.user.create({ data: { tenantId: t.tenant.id, roles: ['HR_ADMIN'], employmentStatus: 'FULL_TIME', firstName: 'Robin', lastName: 'Ash', email: EMAIL, passwordHash: await hashPassword(PASSWORD) } })).id;
});
beforeEach(() => resetLimits());
afterAll(async () => {
  await appDb.$disconnect();
  await owner.$disconnect();
});

describe('a password alone can’t add a first passkey where codes are accepted (SEC-02)', () => {
  it('refuses the passkey until a code confirms the session; then adds it and tells the person', async () => {
    const { token, cookie } = await signIn();
    const refused = await enrol(token, cookie);
    expect([refused.status, refused.body.code]).toEqual([403, 'MFA_CODE_FIRST']);
    expect(await owner.passkey.count({ where: { userId: hrId } })).toBe(0);
    expect((await as(token).post('/api/me/passkeys/options')).body.code).toBe('MFA_CODE_FIRST');
    // A code confirms the session; now a passkey can be added, and the person is told by email.
    expect((await as(token).post('/api/auth/mfa/code', { channel: 'email' })).status).toBe(202);
    const mail = await owner.emailOutbox.findFirstOrThrow({ where: { tenantId: t.tenant.id, template: 'mfa_code' }, orderBy: { createdAt: 'desc' } });
    const ok = await as(token, cookie).post('/api/auth/mfa/code/verify', { code: (mail.params as { code: string }).code });
    expect(ok.status).toBe(200);
    const added = await enrol(ok.body.accessToken, cookie);
    expect(added.status).toBe(201);
    expect(await owner.emailOutbox.count({ where: { toEmail: EMAIL, template: 'passkey_added' } })).toBe(1);
  });
});

describe('a changed password or a removed passkey ends every other session (SEC-31)', () => {
  const live = () => owner.refreshToken.count({ where: { userId: hrId, revokedAt: null } });

  it('changing the password keeps this session and ends the others, and emails the person', async () => {
    await owner.refreshToken.updateMany({ where: { userId: hrId }, data: { revokedAt: new Date() } });
    const at = new Date(Math.floor(Date.now() / 1000) * 1000);
    const mine = randomUUID();
    await owner.refreshToken.create({ data: { tenantId: t.tenant.id, userId: hrId, familyId: mine, tokenHash: `mine-${randomUUID()}`, expiresAt: new Date(Date.now() + 86_400_000), authenticatedAt: at, mfaAt: at } });
    await owner.refreshToken.create({ data: { tenantId: t.tenant.id, userId: hrId, familyId: randomUUID(), tokenHash: `stolen-${randomUUID()}`, expiresAt: new Date(Date.now() + 86_400_000), authenticatedAt: new Date(at.getTime() - 3_600_000), mfaAt: at } });
    expect(await live()).toBe(2);
    const token = await signAccessToken({ sub: hrId, tid: t.tenant.id, roles: ['HR_ADMIN'], aat: at.getTime() / 1000, mfa: true });
    const r = await as(token).post('/api/me/password', { currentPassword: PASSWORD, newPassword: 'a brand new passphrase 77' });
    expect(r.status).toBe(200);
    const left = await owner.refreshToken.findMany({ where: { userId: hrId, revokedAt: null } });
    expect(left.map((x) => x.familyId)).toEqual([mine]);
    expect(await owner.emailOutbox.count({ where: { toEmail: EMAIL, template: 'password_changed_alert' } })).toBe(1);
  });

  it('removing a passkey ends the other sessions and emails the person', async () => {
    const at = new Date(Math.floor(Date.now() / 1000) * 1000);
    await owner.refreshToken.create({ data: { tenantId: t.tenant.id, userId: hrId, familyId: randomUUID(), tokenHash: `other-${randomUUID()}`, expiresAt: new Date(Date.now() + 86_400_000), authenticatedAt: new Date(at.getTime() - 7_200_000), mfaAt: at } });
    const pk = await owner.passkey.create({ data: { tenantId: t.tenant.id, userId: hrId, credentialId: `rogue-${randomBytes(4).toString('hex')}`, publicKey: Buffer.from('x'), name: 'Rogue key' } });
    const token = await signAccessToken({ sub: hrId, tid: t.tenant.id, roles: ['HR_ADMIN'], aat: at.getTime() / 1000, mfa: true, sv: (await owner.user.findUniqueOrThrow({ where: { id: hrId } })).sessionsVersion });
    const before = await owner.refreshToken.count({ where: { userId: hrId, revokedAt: null, authenticatedAt: { lt: new Date(at.getTime() - 1000) } } });
    expect(before).toBeGreaterThan(0);
    expect((await as(token).delete(`/api/me/passkeys/${pk.id}`)).status).toBe(204);
    expect(await owner.refreshToken.count({ where: { userId: hrId, revokedAt: null, authenticatedAt: { lt: new Date(at.getTime() - 1000) } } })).toBe(0);
    expect(await owner.emailOutbox.count({ where: { toEmail: EMAIL, template: 'passkey_removed' } })).toBe(1);
  });
});

describe('ending sessions can’t be outrun (review of 2b96c6c)', () => {
  // No word may be another test's subdomain (such as "winter"): a city's name is refused in passwords.
  const PW = ['amber lantern over quiet river 41', 'cobalt orchard beneath copper sky 58'];
  const GUARD = `guard@${SUB}.test`;
  let guardId = '';
  /** The guard's password as the tests leave it. */
  let pw = PW[0]!;
  const login = async (password: string) => {
    const r = await request(server).post('/api/auth/login').set('x-tenant-subdomain', SUB).send({ email: GUARD, password });
    expect(r.status).toBe(200);
    return { token: r.body.accessToken as string, cookie: String(r.headers['set-cookie']).split(';')[0]! };
  };
  const refresh = (cookie: string) => request(server).post('/api/auth/refresh').set('x-tenant-subdomain', SUB).set('Cookie', cookie);
  const cookieOf = (r: request.Response) => String(([] as string[]).concat(r.headers['set-cookie'] ?? []).find((c) => c.startsWith('fc_refresh=')) ?? '').split(';')[0]!;

  beforeAll(async () => {
    // An employee: no second factor required, as in the review's reproduction.
    guardId = (await owner.user.create({ data: { tenantId: t.tenant.id, roles: ['EMPLOYEE'], employmentStatus: 'FULL_TIME', firstName: 'Kai', lastName: 'Guard', email: GUARD, passwordHash: await hashPassword(PW[0]!) } })).id;
  });

  /** Refreshes `cookie` until told to stop or refused; keeps the last access token it got. */
  const refreshLoop = (start: string) => {
    const state = { cookie: start, token: '', stop: false };
    const done = (async () => {
      while (!state.stop) {
        const r = await refresh(state.cookie);
        if (r.status !== 200) break;
        state.cookie = cookieOf(r);
        state.token = r.body.accessToken as string;
      }
    })();
    return { state, done };
  };

  it('sessions refreshing in loops while the password changes are still ended', async () => {
    let current = 0;
    for (let round = 0; round < 8; round++) {
      resetLimits();
      const other = await login(PW[current]!);
      const mine = await login(PW[current]!);
      // Several loops at once on the same session, as a script holding a stolen cookie would.
      const loops = [refreshLoop(other.cookie), refreshLoop(other.cookie), refreshLoop(other.cookie)];
      await new Promise((r) => setTimeout(r, 20));
      const changed = await as(mine.token, mine.cookie).post('/api/me/password', { currentPassword: PW[current]!, newPassword: PW[1 - current]! });
      expect(changed.status, `round ${round}: ${changed.body.code}`).toBe(200);
      current = 1 - current;
      for (const l of loops) l.state.stop = true;
      await Promise.all(loops.map((l) => l.done));
      // Whatever the loops ended on no longer refreshes, and the person has one live session: this one.
      for (const l of loops) expect((await refresh(l.state.cookie)).status, `round ${round}`).toBe(401);
      expect(new Set((await owner.refreshToken.findMany({ where: { userId: guardId, revokedAt: null } })).map((x) => x.familyId)).size, `round ${round}`).toBe(1);
      expect((await refresh(mine.cookie)).status).toBe(200);
    }
    pw = PW[current]!;
  });

  it('the last access token a refreshing session got stops working at once, so it can’t add a passkey', async () => {
    let current = pw;
    for (let round = 0; round < 6; round++) {
      resetLimits();
      const other = await login(current);
      const mine = await login(current);
      // No waiting: the loop's last token is from the same second as the change, or later.
      const loop = refreshLoop(other.cookie);
      await new Promise((r) => setTimeout(r, 20));
      const next = current === PW[0] ? PW[1]! : PW[0]!;
      expect((await as(mine.token, mine.cookie).post('/api/me/password', { currentPassword: current, newPassword: next })).status).toBe(200);
      current = next;
      loop.state.stop = true;
      await loop.done;
      const last = loop.state.token || other.token;
      for (const r of [await as(last).get('/api/me'), await as(last).post('/api/me/passkeys/options'), await as(last).post('/api/me/passkeys', { challengeId: randomUUID(), response: { id: `cred-after-change-${round}`, who: { userId: guardId } } })]) {
        expect([r.status, r.body.code], `round ${round}`).toEqual([401, 'SESSION_ENDED']);
      }
      expect(await owner.passkey.count({ where: { userId: guardId } })).toBe(0);
      // The session that made the change carries on with a refreshed token.
      const fresh = await refresh(mine.cookie);
      expect(fresh.status).toBe(200);
      expect((await as(fresh.body.accessToken).get('/api/me')).status).toBe(200);
    }
    pw = current;
  });
});

describe('re-enabling or resetting a console admin ends their old sessions (SEC-34)', () => {
  it('a session taken before the account was disabled doesn’t come back with it', async () => {
    const email = `fh-${randomBytes(3).toString('hex')}@fh.test`;
    const admin = await owner.platformAdmin.create({ data: { email, name: 'FH', passwordHash: 'x', disabledAt: new Date() } });
    await owner.platformSession.create({ data: { adminId: admin.id, tokenHash: `stolen-${randomUUID()}`, expiresAt: new Date(Date.now() + 3_600_000), mfaAt: new Date() } });
    const r = await setPlatformAdmin(owner, { email, name: 'FH', passwordHash: await hashPassword('a new console password') });
    expect(r.sessionsEnded).toBe(1);
    expect(r.admin.disabledAt).toBeNull();
    expect(await owner.platformSession.count({ where: { adminId: admin.id, revokedAt: null } })).toBe(0);
  });
});
