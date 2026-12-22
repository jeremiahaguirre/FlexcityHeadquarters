import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { isLivePlatformSession, markPlatformMfa, startPlatformSession } from '../../src/auth/platform.js';
import { hashPassword } from '../../src/auth/tokens.js';
import { deliverTrustAlerts } from '../../src/services/trust/reminders.js';
import { app as appDb, owner } from './fixtures.js';

/** The Dev console's automatic sign-out and its one sign-in at a time (the owner's decision 2, an administrator's values). */
const server = createApp();
const MIN = 60_000;
const email = `sess-${randomBytes(4).toString('hex')}@flexcity.dev`;
let adminId: string;
const before = process.env.PLATFORM_MFA;

const get = (raw: string, path = '/me', idle?: number) => {
  const r = request(server).get(`/api/platform${path}`).set('x-fh-platform', '1').set('Cookie', `fh_platform=${raw}`);
  return idle === undefined ? r : r.set('x-fh-idle', String(idle));
};
const rowOf = async (raw: string) => {
  const { createHash } = await import('node:crypto');
  return owner.platformSession.findUniqueOrThrow({ where: { tokenHash: createHash('sha256').update(raw).digest('hex') } });
};
const age = async (raw: string, d: { startedMin?: number; idleMin?: number }) =>
  owner.platformSession.update({
    where: { id: (await rowOf(raw)).id },
    data: { ...(d.startedMin === undefined ? {} : { createdAt: new Date(Date.now() - d.startedMin * MIN) }), ...(d.idleMin === undefined ? {} : { lastActiveAt: new Date(Date.now() - d.idleMin * MIN) }) },
  });

beforeAll(async () => {
  process.env.PLATFORM_MFA = 'required';
  adminId = (await owner.platformAdmin.create({ data: { email, name: 'Session Dev', passwordHash: await hashPassword('right password!') } })).id;
});
afterAll(async () => {
  if (before === undefined) delete process.env.PLATFORM_MFA;
  else process.env.PLATFORM_MFA = before;
  await appDb.$disconnect();
  await owner.$disconnect();
});
beforeEach(async () => {
  await owner.platformSession.updateMany({ where: { adminId, revokedAt: null }, data: { revokedAt: new Date() } });
  await owner.trustAlert.deleteMany({ where: { ownerId: adminId } });
});

describe('automatic sign-out of the Dev console', () => {
  it('ends after 15 minutes without use, and says so from then on', async () => {
    const raw = await startPlatformSession(adminId, true);
    await age(raw, { idleMin: 14 });
    expect((await get(raw, '/tenants', 14 * 60)).status).toBe(200);
    await age(raw, { idleMin: 15 });
    expect(await isLivePlatformSession(raw)).toBe(false);
    // Coming back now is too late, whatever the page says.
    expect((await get(raw, '/tenants', 0)).body.code).toBe('SESSION_IDLE');
    expect((await get(raw)).body.code).toBe('SESSION_IDLE');
    expect(await rowOf(raw)).toMatchObject({ endedReason: 'idle', revokedAt: expect.any(Date) });
  });

  it('a screen refreshing by itself isn’t use; a tap is', async () => {
    const raw = await startPlatformSession(adminId, true);
    await age(raw, { idleMin: 10 });
    const left = await get(raw, '/session', 10 * 60);
    expect(left.body.idleMinutes).toBe(15);
    expect(left.body.idleLeft).toBeLessThanOrEqual(5 * 60);
    expect((await get(raw, '/session', 0)).body.idleLeft).toBe(15 * 60);
  });

  it('ends 4 hours after signing in, however much it is used, also for a session from the version before', async () => {
    const raw = await startPlatformSession(adminId, true);
    await owner.platformSession.update({ where: { id: (await rowOf(raw)).id }, data: { expiresAt: new Date(Date.now() + 8 * 60 * MIN) } });
    await age(raw, { startedMin: 239 });
    expect((await get(raw)).status).toBe(200);
    await age(raw, { startedMin: 240 });
    expect((await get(raw)).body.code).toBe('SESSION_EXPIRED');
  });
});

describe('one Dev console sign-in at a time', () => {
  it('a complete sign-in ends the earlier one, which says why, and its owner is told', async () => {
    const first = await startPlatformSession(adminId, true);
    const second = await startPlatformSession(adminId, true);
    expect((await get(second)).status).toBe(200);
    expect((await get(first)).body.code).toBe('SESSION_REPLACED');
    expect(await owner.trustAlert.findMany({ where: { ownerId: adminId } })).toEqual([expect.objectContaining({ kind: 'sign_in', emailedAt: null })]);
    expect(await owner.platformAudit.count({ where: { adminId, action: 'session.replaced' } })).toBe(1);
  });

  it('only its owner hears of it, by email: not everyone who reads Trust', async () => {
    const other = (await owner.platformAdmin.create({ data: { email: `other-${email}`, name: 'Trust Reader', passwordHash: 'x', permissions: ['trust.read', 'trust.manage'] } })).id;
    const kept = await owner.trustAlert.create({ data: { kind: 'reminder', title: 'Vendor review due', titleFr: 'Révision à faire', ownerId: adminId } });
    await startPlatformSession(adminId, true);
    await startPlatformSession(adminId, true);
    const reader = await startPlatformSession(other, true);
    const seen = (await get(reader, '/trust/alerts')).body as Array<{ id: string; kind: string }>;
    expect(seen.map((x) => x.id)).toContain(kept.id);
    expect(seen.filter((x) => x.kind === 'sign_in')).toEqual([]);
    expect(((await get(reader, '/trust/overview')).body.alerts as Array<{ kind: string }>).filter((x) => x.kind === 'sign_in')).toEqual([]);
    // The database is shared with other test files: what they left unsent isn't this test's.
    await owner.trustAlert.updateMany({ where: { emailedAt: null, ownerId: { not: adminId } }, data: { emailedAt: new Date() } });
    await owner.trustAlert.updateMany({ where: { emailedAt: null, ownerId: null }, data: { emailedAt: new Date() } });
    const sent: string[] = [];
    await deliverTrustAlerts(owner, { send: async (m) => void (m.text.includes('another device') && sent.push(m.to)) });
    expect(sent).toEqual([email]);
    // Disabled before the email went out: still nobody else's business.
    await startPlatformSession(adminId, true);
    await owner.platformAdmin.update({ where: { id: adminId }, data: { disabledAt: new Date() } });
    try {
      sent.length = 0;
      await deliverTrustAlerts(owner, { send: async (m) => void (m.text.includes('another device') && sent.push(m.to)) });
      expect(sent).toEqual([]);
    } finally {
      await owner.platformAdmin.update({ where: { id: adminId }, data: { disabledAt: null } });
    }
  });

  it('signing in again in the same browser is no other device: the earlier one ends without a notice', async () => {
    const first = await startPlatformSession(adminId, true);
    const r = await request(server).post('/api/platform/auth/login').set('x-fh-platform', '1').set('Cookie', `fh_platform=${first}`).send({ email, password: 'right password!' });
    const raw = /fh_platform=([^;]+)/.exec(String(r.headers['set-cookie']))![1]!;
    await markPlatformMfa((await rowOf(raw)).id);
    const third = await startPlatformSession(adminId, true, raw);
    expect((await get(third, '/tenants')).status).toBe(200);
    for (const old of [first, raw]) expect((await get(old)).body.code).toBe('SESSION_ENDED');
    expect(await owner.trustAlert.count({ where: { ownerId: adminId } })).toBe(0);
    expect(await owner.platformAudit.count({ where: { adminId, action: 'session.renewed' } })).toBe(2);
  });

  it('two passkey sign-ins at once: both answer, one stays', async () => {
    for (let i = 0; i < 8; i++) {
      const raws = await Promise.all([startPlatformSession(adminId, true), startPlatformSession(adminId, true)]);
      const codes = await Promise.all(raws.map(async (raw) => (await get(raw)).status));
      expect(codes.sort()).toEqual([200, 401]);
    }
  });

  it('a password alone ends nothing: only its passkey does', async () => {
    const first = await startPlatformSession(adminId, true);
    const r = await request(server).post('/api/platform/auth/login').set('x-fh-platform', '1').send({ email, password: 'right password!' });
    expect(r.status).toBe(200);
    const raw = /fh_platform=([^;]+)/.exec(String(r.headers['set-cookie']))![1]!;
    expect((await get(first, '/tenants')).status).toBe(200);
    expect((await get(raw, '/tenants')).body.code).toBe('MFA_REQUIRED');
    await markPlatformMfa((await rowOf(raw)).id);
    expect((await get(raw, '/tenants')).status).toBe(200);
    expect((await get(first)).body.code).toBe('SESSION_REPLACED');
  });

  it('confirming for a sensitive action leaves a sign-in still waiting for its passkey alone', async () => {
    const mine = await startPlatformSession(adminId, true);
    const waiting = await startPlatformSession(adminId);
    await markPlatformMfa((await rowOf(mine)).id);
    expect((await get(waiting)).status).toBe(200);
    expect(await owner.trustAlert.count({ where: { ownerId: adminId } })).toBe(0);
  });

  it('two at once: exactly one stays, and an ended one can’t come back by confirming', async () => {
    const [a, b] = await Promise.all([startPlatformSession(adminId), startPlatformSession(adminId)]);
    const ids = [(await rowOf(a)).id, (await rowOf(b)).id];
    await Promise.allSettled(ids.map((id) => markPlatformMfa(id)));
    const open = await owner.platformSession.findMany({ where: { adminId, revokedAt: null } });
    expect(open).toHaveLength(1);
    const ended = ids.find((id) => id !== open[0]!.id)!;
    await expect(markPlatformMfa(ended)).rejects.toMatchObject({ code: 'SESSION_REPLACED' });
    expect(await owner.platformSession.count({ where: { adminId, revokedAt: null } })).toBe(1);
  });
});
