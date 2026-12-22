/** Two people for changes to the whole organization (the owner's decision 3; SECURITY.md 2.1). */
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { resetLimits } from '../../src/auth/rateLimit.js';
import { epochSeconds, hashPassword, signAccessToken } from '../../src/auth/tokens.js';
import { forgetTenantLookup } from '../../src/routes/context.js';
import { forgetFeatures } from '../../src/services/platform/features.js';
import { forgetSessions } from '../../src/services/people/customRoles.js';
import { app as appDb, approveExport, owner, seedTenant } from './fixtures.js';

const server = createApp();
const SUB = 'twopeople';
let t: Awaited<ReturnType<typeof seedTenant>>;
const id: Record<string, string> = {};

type Opts = { mfa?: boolean; pk?: boolean; aat?: number };
async function as(name: string, o: Opts = {}) {
  const u = await owner.user.findUniqueOrThrow({ where: { id: id[name]! } });
  const token = await signAccessToken({ sub: u.id, tid: t.tenant.id, roles: u.roles, aat: o.aat ?? epochSeconds(), mfa: o.mfa ?? true, pk: o.pk ?? o.mfa ?? true, sv: u.sessionsVersion });
  const call = (m: 'get' | 'post' | 'put' | 'delete', p: string) => request(server)[m](p).set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' });
  return { get: (p: string) => call('get', p), post: (p: string, b: object) => call('post', p).send(b), put: (p: string, b: object) => call('put', p).send(b), del: (p: string) => call('delete', p) };
}
const passkey = (userId: string) => owner.passkey.create({ data: { tenantId: t.tenant.id, userId, credentialId: randomBytes(16).toString('base64url'), publicKey: randomBytes(32), counter: 0, name: 'Test' } });
const twoPerson = async () => ((await owner.tenant.findUniqueOrThrow({ where: { id: t.tenant.id } })).payrollSettings as { twoPersonApproval?: boolean; originatorId?: string });
const switchOff = async (who = 'hr') => (await as(who)).put('/api/payroll/settings', { twoPersonApproval: false, originatorId: 'CITY1' });
const decide = async (who: string, request: string, approve = true, o: Opts = {}) => (await as(who, o)).post(`/api/second-approvals/${request}/decision`, { approve });
const told = (name: string, type: string) => owner.notification.count({ where: { userId: id[name]!, type } });

beforeAll(async () => {
  t = await seedTenant(SUB, 0);
  for (const [name, role] of [['hr', 'HR_ADMIN'], ['hr2', 'HR_ADMIN'], ['manager', 'STAFF'], ['guard', 'STAFF']] as const) {
    id[name] = (await owner.user.create({ data: { tenantId: t.tenant.id, roles: [role], employmentStatus: 'FULL_TIME', firstName: name, lastName: 'Two', email: `${name}@${SUB}.test` } })).id;
    await passkey(id[name]!);
  }
});
beforeEach(async () => {
  resetLimits();
  await owner.approvalRequest.deleteMany({ where: { tenantId: t.tenant.id } });
  await owner.notification.deleteMany({ where: { tenantId: t.tenant.id } });
  await owner.emailOutbox.deleteMany({ where: { tenantId: t.tenant.id } });
  await owner.tenant.update({ where: { id: t.tenant.id }, data: { payrollSettings: {}, secondApproverId: null } });
  await owner.user.updateMany({ where: { tenantId: t.tenant.id }, data: { status: 'ACTIVE' } });
  await owner.user.update({ where: { id: id.hr! }, data: { roles: ['HR_ADMIN'] } });
  for (const x of Object.values(id)) await forgetSessions(x);
});
afterAll(async () => {
  await appDb.$disconnect();
  await owner.$disconnect();
});

describe('switching off two-person approval of pay runs (D-7)', () => {
  it('is only asked for by one person, and happens when another approves', async () => {
    const r = await switchOff();
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ twoPersonApproval: true, originatorId: 'CITY1', approval: { status: 'PENDING' } });
    expect((await twoPerson()).twoPersonApproval).toBeUndefined();
    expect(await told('hr2', 'approval_requested')).toBe(1);
    expect(await told('hr', 'approval_requested')).toBe(0);
    expect(await owner.emailOutbox.count({ where: { template: 'approval_requested', toEmail: `hr2@${SUB}.test` } })).toBe(1);

    expect((await decide('hr', r.body.approval.id)).body.code).toBe('OWN_APPROVAL');
    expect((await twoPerson()).twoPersonApproval).toBeUndefined();
    expect((await decide('hr2', r.body.approval.id)).body.status).toBe('APPROVED');
    expect(await twoPerson()).toMatchObject({ twoPersonApproval: false, originatorId: 'CITY1' });
    expect(await told('hr', 'approval_approved')).toBe(1);
    const log = await owner.auditLog.findMany({ where: { tenantId: t.tenant.id, action: { startsWith: 'approval.' } }, orderBy: { at: 'asc' } });
    expect(log.slice(-2).map((l) => [l.action, l.actorId])).toEqual([['approval.requested', id.hr], ['approval.approved', id.hr2]]);
  });

  it('saving again while it waits asks only once; switching it back on needs nobody', async () => {
    const [a, b] = [await switchOff(), await switchOff()];
    expect(b.body.approval.id).toBe(a.body.approval.id);
    await decide('hr2', a.body.approval.id);
    const on = await (await as('hr')).put('/api/payroll/settings', { twoPersonApproval: true });
    expect(on.body).toMatchObject({ twoPersonApproval: true, approval: null });
  });

  it('declined, cancelled, expired or already decided: nothing changes', async () => {
    const declined = (await switchOff()).body.approval.id as string;
    expect((await decide('hr2', declined, false)).body.status).toBe('DECLINED');
    expect((await decide('hr2', declined)).body.code).toBe('APPROVAL_CLOSED');
    const cancelled = (await switchOff()).body.approval.id as string;
    expect((await (await as('hr2')).del(`/api/second-approvals/${cancelled}`)).status).toBe(403);
    expect((await (await as('hr')).del(`/api/second-approvals/${cancelled}`)).status).toBe(204);
    expect((await decide('hr2', cancelled)).body.code).toBe('APPROVAL_CLOSED');
    const expired = (await switchOff()).body.approval.id as string;
    await owner.approvalRequest.update({ where: { id: expired }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await decide('hr2', expired)).body.code).toBe('APPROVAL_CLOSED');
    expect((await twoPerson()).twoPersonApproval).toBeUndefined();
  });

  it('the approver needs a passkey and a recent sign-in', async () => {
    const r = (await switchOff()).body.approval.id as string;
    expect((await decide('hr2', r, true, { mfa: false })).body.code).toBe('PASSKEY_REQUIRED');
    // An email or text code isn't one, even where the organization doesn't require passkeys.
    expect((await owner.tenant.findUniqueOrThrow({ where: { id: t.tenant.id } })).passkeysRequired).toBe(false);
    expect((await decide('hr2', r, true, { pk: false })).body.code).toBe('PASSKEY_REQUIRED');
    expect((await decide('hr2', r, true, { aat: epochSeconds() - 3600 })).body.code).toBe('STEP_UP_REQUIRED');
    expect((await twoPerson()).twoPersonApproval).toBeUndefined();
  });

  it('nobody else can approve or see it, nor another organization', async () => {
    const r = (await switchOff()).body.approval.id as string;
    expect((await decide('guard', r)).body.code).toBe('NOT_AN_APPROVER');
    expect((await (await as('guard')).get('/api/second-approvals')).body).toMatchObject({ requests: [], canName: false });
    const other = await seedTenant(`${SUB}2`, 0);
    const hr = await owner.user.create({ data: { tenantId: other.tenant.id, roles: ['HR_ADMIN'], employmentStatus: 'FULL_TIME', firstName: 'Else', lastName: 'Where', email: `hr@${SUB}2.test` } });
    const token = await signAccessToken({ sub: hr.id, tid: other.tenant.id, roles: ['HR_ADMIN'], aat: epochSeconds(), mfa: true, pk: true });
    expect((await request(server).post(`/api/second-approvals/${r}/decision`).set('x-tenant-subdomain', `${SUB}2`).auth(token, { type: 'bearer' }).send({ approve: true })).status).toBe(404);
  });

  it('is refused when the person who asked no longer holds the power, or has left', async () => {
    const r = (await switchOff()).body.approval.id as string;
    await owner.user.update({ where: { id: id.hr! }, data: { roles: ['STAFF'] } });
    expect((await decide('hr2', r)).body.code).toBe('REQUESTER_CHANGED');
    await owner.user.update({ where: { id: id.hr! }, data: { roles: ['HR_ADMIN'], status: 'INACTIVE' } });
    // Read in the database, whatever this process remembers of them.
    expect((await decide('hr2', r)).body.code).toBe('REQUESTER_CHANGED');
    await forgetSessions(id.hr!);
    expect((await twoPerson()).twoPersonApproval).toBeUndefined();
    // Still open: it can be declined.
    expect((await decide('hr2', r, false)).body.status).toBe('DECLINED');
  });

  it('two answers at once: one counts', async () => {
    const r = (await switchOff()).body.approval.id as string;
    const got = await Promise.all([decide('hr2', r, true), decide('hr2', r, false)]);
    expect(got.map((g) => g.status).sort()).toEqual([200, 409]);
  });
});

describe('every save of the pay settings waits for the others', () => {
  // Two-person approval is being switched on (or off, by an approval) while someone saves something else.
  const during = async (now: boolean, next: boolean, save: () => PromiseLike<request.Response>) => {
    await owner.tenant.update({ where: { id: t.tenant.id }, data: { payrollSettings: { twoPersonApproval: now, bank: { kind: 'x' } } } });
    let saved: PromiseLike<request.Response> | undefined;
    await owner.$transaction(async (x) => {
      await x.$queryRaw`SELECT 1 FROM "Tenant" WHERE id = ${t.tenant.id}::uuid FOR NO KEY UPDATE`;
      saved = Promise.resolve(save());
      for (let i = 0; i < 200; i++) {
        const [w] = await x.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`;
        if (w!.n > 0n) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      await x.$executeRaw`UPDATE "Tenant" SET "payrollSettings" = jsonb_set("payrollSettings", '{twoPersonApproval}', ${String(next)}::jsonb) WHERE id = ${t.tenant.id}::uuid`;
    }, { timeout: 20_000 });
    const r = await saved!;
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    return (await twoPerson()).twoPersonApproval;
  };

  it('so none puts back an older choice about two-person approval', async () => {
    const hr = await as('hr');
    const writers: Array<[string, () => PromiseLike<request.Response>]> = [
      ['pay settings', () => hr.put('/api/payroll/settings', { originatorId: 'CITY1' })],
      ['export layout', () => hr.put('/api/payroll/export-settings', { format: 'generic' })],
      ['provider', () => hr.put('/api/payroll/provider/mode', { mode: 'in_app' })],
      ['bank connection', () => hr.del('/api/payroll/bank-connection')],
    ];
    for (const [name, save] of writers) {
      expect(await during(false, true, save), name).toBe(true);
      expect(await during(true, false, save), name).toBe(false);
    }
  });
});

describe('the second approver an organization names', () => {
  const name = async (who: string, userId: string | null) => (await as(who)).put('/api/second-approvals/approver', { userId });

  it('is named by two people, never by themselves, and then approves alone', async () => {
    await owner.tenant.update({ where: { id: t.tenant.id }, data: { secondApproverId: null } });
    const asked = await name('hr', id.manager!);
    expect(asked.status).toBe(202);
    expect((await decide('manager', asked.body.approval.id)).body.code).toBe('NOT_AN_APPROVER');
    expect((await decide('hr2', asked.body.approval.id)).status).toBe(200);
    const view = (await (await as('hr')).get('/api/second-approvals')).body;
    expect(view.secondApprover).toMatchObject({ id: id.manager, name: 'manager Two', active: true });
    // With the other HR administrator away for good, the named person is the second one.
    await owner.user.update({ where: { id: id.hr2! }, data: { status: 'INACTIVE' } });
    const off = (await switchOff()).body.approval.id as string;
    expect((await (await as('manager')).get('/api/second-approvals')).body.requests[0]).toMatchObject({ id: off, canDecide: true, mine: false, requestedBy: 'hr Two' });
    expect((await decide('manager', off)).body.status).toBe('APPROVED');
    expect((await twoPerson()).twoPersonApproval).toBe(false);
  });

  it('with nobody else, the request waits and says so; the person can’t name an accomplice alone', async () => {
    await owner.user.update({ where: { id: id.hr2! }, data: { status: 'INACTIVE' } });
    const asked = await name('hr', id.manager!);
    expect(asked.status).toBe(202);
    expect((await (await as('hr')).get('/api/second-approvals')).body).toMatchObject({ secondApprover: null, requests: [{ nobody: true, canDecide: false, mine: true, about: 'manager Two' }] });
    expect((await owner.tenant.findUniqueOrThrow({ where: { id: t.tenant.id } })).secondApproverId).toBeNull();
  });

  it('an HR administrator who has no passkey yet doesn’t count as the other person', async () => {
    await owner.passkey.deleteMany({ where: { userId: id.hr2! } });
    try {
      const r = (await switchOff()).body.approval.id as string;
      expect((await (await as('hr')).get('/api/second-approvals')).body.requests[0].nobody).toBe(true);
      expect((await decide('hr2', r)).body.code).toBe('NOT_AN_APPROVER');
    } finally {
      await passkey(id.hr2!);
    }
  });

  it('must work here, not be HR already, have a passkey, and be someone else', async () => {
    expect((await name('hr', id.hr!)).body.code).toBe('APPROVER_IS_YOU');
    expect((await name('hr', id.hr2!)).body.code).toBe('APPROVER_IS_HR');
    expect((await name('hr', null)).body.code).toBe('NOTHING_TO_CHANGE');
    expect((await name('guard', id.manager!)).status).toBe(403);
    await owner.user.update({ where: { id: id.manager! }, data: { status: 'INACTIVE' } });
    expect((await name('hr', id.manager!)).body.code).toBe('APPROVER_NOT_ACTIVE');
    await owner.passkey.deleteMany({ where: { userId: id.guard! } });
    expect((await name('hr', id.guard!)).body.code).toBe('APPROVER_NO_PASSKEY');
    await passkey(id.guard!);
  });
});

describe('FH support as the second person', () => {
  let cookie = '';
  let admin = '';
  const dev = (m: 'get' | 'post', p: string, b?: object) => request(server)[m](`/api/platform/tenants/${t.tenant.id}${p}`).set('x-fh-platform', '1').set('Cookie', cookie).send(b);
  const allow = (hours = 1) => owner.supportGrant.create({ data: { tenantId: t.tenant.id, grantedById: id.hr!, level: 'SETUP', expiresAt: new Date(Date.now() + hours * 3_600_000) } });
  const answer = (request: string, approve = true) => dev('post', `/approvals/${request}`, { approve });
  const alone = () => owner.user.update({ where: { id: id.hr2! }, data: { status: 'INACTIVE' } });

  beforeAll(async () => {
    const email = `two-${randomBytes(3).toString('hex')}@flexcity.dev`;
    admin = (await owner.platformAdmin.create({ data: { email, name: 'Sam Support', passwordHash: await hashPassword('right password!') } })).id;
    const r = await request(server).post('/api/platform/auth/login').set('x-fh-platform', '1').send({ email, password: 'right password!' });
    cookie = String(r.headers['set-cookie']).split(';')[0]!;
  });
  beforeEach(() => owner.supportGrant.deleteMany({ where: { tenantId: t.tenant.id } }));

  it('approves only with the organization’s permission; its log and its HR administrators are told', async () => {
    await alone();
    await owner.tenant.update({ where: { id: t.tenant.id }, data: { features: { emailNotifications: false } } });
    const r = (await switchOff()).body.approval.id as string;
    expect((await (await as('hr')).get('/api/second-approvals')).body.requests[0]).toMatchObject({ nobody: true, support: true });
    expect((await dev('get', '/lifecycle')).body.approvals).toEqual([]);
    expect((await answer(r)).body.code).toBe('NO_CONSENT');
    await owner.supportGrant.create({ data: { tenantId: t.tenant.id, grantedById: id.hr!, level: 'FULL', expiresAt: new Date(Date.now() + 3_600_000), revokedAt: new Date() } });
    await allow(-1);
    expect((await answer(r)).body.code).toBe('NO_CONSENT');
    expect((await twoPerson()).twoPersonApproval).toBeUndefined();

    await allow();
    expect((await dev('get', '/lifecycle')).body.approvals).toMatchObject([{ id: r, kind: 'payroll_two_person_off', requestedBy: 'hr Two' }]);
    expect((await answer(r)).body).toEqual({ id: r, status: 'APPROVED' });
    expect((await twoPerson()).twoPersonApproval).toBe(false);
    expect(await owner.auditLog.findFirst({ where: { tenantId: t.tenant.id, action: 'fh.approval.approved', entityId: r } })).toMatchObject({ actorId: null });
    expect(await owner.platformAudit.findFirst({ where: { tenantId: t.tenant.id, action: 'approval.approved' } })).toMatchObject({ adminId: admin });
    // Even with the organization's email notifications off.
    expect((await owner.emailOutbox.findMany({ where: { tenantId: t.tenant.id } })).map((m) => [m.toEmail, m.template])).toEqual([[`hr@${SUB}.test`, 'approval_by_support']]);
    expect(await told('hr', 'approval_approved')).toBe(1);
    expect((await (await as('hr')).get('/api/second-approvals')).body.requests[0]).toMatchObject({ status: 'APPROVED', decidedBy: 'FlexcityHeadquarters' });
    expect((await answer(r)).body.code).toBe('APPROVAL_CLOSED');
    await owner.tenant.update({ where: { id: t.tenant.id }, data: { features: {} } });
  });

  it('never while someone in the organization could, even before they have a passkey', async () => {
    await allow();
    const r = (await switchOff()).body.approval.id as string;
    expect((await answer(r)).body.code).toBe('CITY_CAN_DECIDE');
    await owner.passkey.deleteMany({ where: { userId: id.hr2! } });
    try {
      expect((await answer(r)).body.code).toBe('CITY_CAN_DECIDE');
      expect((await dev('get', '/lifecycle')).body.approvals).toEqual([]);
      expect((await (await as('hr')).get('/api/second-approvals')).body.requests[0]).toMatchObject({ nobody: true, support: false });
    } finally {
      await passkey(id.hr2!);
    }
    await alone();
    await owner.tenant.update({ where: { id: t.tenant.id }, data: { secondApproverId: id.manager! } });
    expect((await answer(r)).body.code).toBe('CITY_CAN_DECIDE');
    expect((await twoPerson()).twoPersonApproval).toBeUndefined();
  });

  it('lets a lone HR administrator name a second approver; declining changes nothing', async () => {
    await alone();
    await allow();
    const ask = async () => (await (await as('hr')).put('/api/second-approvals/approver', { userId: id.manager })).body.approval.id as string;
    expect((await answer(await ask(), false)).body.status).toBe('DECLINED');
    expect((await owner.tenant.findUniqueOrThrow({ where: { id: t.tenant.id } })).secondApproverId).toBeNull();
    expect(await owner.emailOutbox.count({ where: { tenantId: t.tenant.id, template: 'approval_by_support' } })).toBe(0);
    const r = await ask();
    expect((await dev('get', '/lifecycle')).body.approvals[0]).toMatchObject({ id: r, about: 'manager Two' });
    expect((await answer(r)).body.status).toBe('APPROVED');
    expect((await owner.tenant.findUniqueOrThrow({ where: { id: t.tenant.id } })).secondApproverId).toBe(id.manager);
  });

  it('needs FH’s own recent passkey, and the right organization', async () => {
    await alone();
    await allow();
    const r = (await switchOff()).body.approval.id as string;
    const before = process.env.PLATFORM_MFA;
    process.env.PLATFORM_MFA = 'required';
    try {
      await owner.platformSession.updateMany({ where: { adminId: admin }, data: { mfaAt: new Date(Date.now() - 20 * 60_000) } });
      expect((await answer(r)).body.code).toBe('PASSKEY_STEP_UP');
    } finally {
      process.env.PLATFORM_MFA = before;
    }
    const other = await owner.tenant.findFirstOrThrow({ where: { subdomain: `${SUB}2` } });
    await owner.supportGrant.create({ data: { tenantId: other.id, grantedById: id.hr!, level: 'FULL', expiresAt: new Date(Date.now() + 3_600_000) } });
    expect((await request(server).post(`/api/platform/tenants/${other.id}/approvals/${r}`).set('x-fh-platform', '1').set('Cookie', cookie).send({ approve: true })).status).toBe(404);
    expect((await twoPerson()).twoPersonApproval).toBeUndefined();
  });
});

describe('downloading everything the organization keeps', () => {
  const ask = async (who = 'hr') => (await as(who)).post('/api/data-export/request', {});
  const mine = async (who = 'hr') => (await (await as(who)).get('/api/data-export')).body.approval as { status: string; until: string | null };
  const download = async (who = 'hr', o: Opts = {}) => (await as(who, o)).get('/api/data-export/download').buffer(true).parse((res, done) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => done(null, res.headers['content-type']?.startsWith('application/json') ? JSON.parse(Buffer.concat(chunks).toString()) : null));
  });
  const waiting = async () => (await owner.approvalRequest.findFirstOrThrow({ where: { tenantId: t.tenant.id, kind: 'data_export', status: 'PENDING' } })).id;

  it('is asked for by one person and approved by another; then whoever asked has a day', async () => {
    expect(await mine()).toEqual({ status: 'NONE', until: null });
    const refused = await download();
    expect([refused.status, refused.body.code]).toEqual([403, 'EXPORT_NEEDS_APPROVAL']);
    const r = await ask();
    expect([r.status, r.body.approval.status]).toEqual([202, 'PENDING']);
    expect((await ask()).body.approval.status).toBe('PENDING');
    expect(await owner.approvalRequest.count({ where: { tenantId: t.tenant.id, kind: 'data_export' } })).toBe(1);
    expect((await download()).body.code).toBe('EXPORT_NEEDS_APPROVAL');

    const id1 = await waiting();
    expect((await decide('hr', id1)).body.code).toBe('OWN_APPROVAL');
    expect((await decide('hr2', id1)).body.status).toBe('APPROVED');
    expect(await owner.notification.findFirst({ where: { userId: id.hr!, type: 'approval_approved' } })).toMatchObject({ link: '/export' });
    const ready = await mine();
    expect(ready.status).toBe('READY');
    expect(Date.parse(ready.until!) - Date.now()).toBeLessThanOrEqual(24 * 3_600_000);
    expect((await download()).status).toBe(200);
    // Approving someone else's doesn't open one's own.
    expect(await mine('hr2')).toEqual({ status: 'NONE', until: null });
    expect((await download('hr2')).body.code).toBe('EXPORT_NEEDS_APPROVAL');

    await owner.approvalRequest.update({ where: { id: id1 }, data: { decidedAt: new Date(Date.now() - 24 * 3_600_000 - 1000) } });
    expect(await mine()).toEqual({ status: 'NONE', until: null });
    expect((await download()).body.code).toBe('EXPORT_NEEDS_APPROVAL');
  });

  it('declined, it stays closed; asking needs an administrator with a second factor and a recent sign-in', async () => {
    await ask();
    await decide('hr2', await waiting(), false);
    expect(await mine()).toEqual({ status: 'NONE', until: null });
    expect((await download()).body.code).toBe('EXPORT_NEEDS_APPROVAL');
    expect((await ask('manager')).status).toBe(403);
    expect((await (await as('hr', { aat: epochSeconds() - 3 * 3600 })).post('/api/data-export/request', {})).body.code).toBe('STEP_UP_REQUIRED');
    // Approved, a stale sign-in still has to confirm.
    await approveExport(t.tenant.id, id.hr!);
    expect((await download('hr', { aat: epochSeconds() - 3 * 3600 })).body.code).toBe('STEP_UP_REQUIRED');
  });

  it('a closed organization can still ask, approve, allow FH support and download, and nothing else', async () => {
    await owner.tenant.update({ where: { id: t.tenant.id }, data: { disabledAt: new Date(), offboardedAt: new Date(), exportUntil: new Date(Date.now() + 86_400_000), secondApproverId: id.manager! } });
    forgetTenantLookup();
    forgetFeatures(t.tenant.id);
    try {
      expect((await ask()).status).toBe(202);
      const hr2 = await (await as('hr2')).get('/api/second-approvals');
      // No second approver can be named any more, and the one named can't sign in.
      expect(hr2.body).toMatchObject({ canName: false, requests: [{ kind: 'data_export', canDecide: true }] });
      expect((await (await as('manager')).get('/api/second-approvals')).body.code).toBe('ORG_DISABLED');
      expect((await (await as('hr')).get('/api/users')).body.code).toBe('ORG_DISABLED');
      await owner.user.update({ where: { id: id.hr2! }, data: { status: 'INACTIVE' } });
      expect((await (await as('hr')).get('/api/second-approvals')).body.requests[0]).toMatchObject({ nobody: true, support: true });
      expect((await (await as('hr')).post('/api/support-access', { hours: 1, level: 'SETUP' })).status).toBeLessThan(300);
      await owner.user.update({ where: { id: id.hr2! }, data: { status: 'ACTIVE' } });
      await forgetSessions(id.hr2!);
      expect((await decide('hr2', await waiting())).body.status).toBe('APPROVED');
      expect((await download()).status).toBe(200);
    } finally {
      await owner.supportGrant.deleteMany({ where: { tenantId: t.tenant.id } });
      await owner.tenant.update({ where: { id: t.tenant.id }, data: { disabledAt: null, offboardedAt: null, exportUntil: null } });
      forgetTenantLookup();
      forgetFeatures(t.tenant.id);
    }
  });
});

describe('deleting records sooner', () => {
  const NOW = { notificationsDays: 730, emailLogDays: 90, familiesInactiveDays: 1095, bookingsDays: 730, messagesDays: 730, surveysDays: 730 };
  const save = async (b: Partial<typeof NOW>) => (await as('hr')).put('/api/settings/retention', { ...NOW, ...b });
  const kept = async () => (await (await as('hr')).get('/api/settings/retention')).body as typeof NOW & { waiting: boolean };
  beforeEach(() => owner.tenant.update({ where: { id: t.tenant.id }, data: { retentionSettings: {} } }));

  it('waits for a second person, who sees exactly what would change; keeping longer applies at once', async () => {
    const r = await save({ messagesDays: 180, emailLogDays: 365 });
    expect(r.body).toMatchObject({ messagesDays: 730, emailLogDays: 365, approval: { status: 'PENDING' } });
    expect(await kept()).toMatchObject({ messagesDays: 730, emailLogDays: 365, waiting: true });
    expect((await (await as('hr2')).get('/api/second-approvals')).body.requests[0]).toMatchObject({ kind: 'retention_shorter', detail: [{ key: 'messagesDays', from: 730, to: 180 }] });
    // One request at a time; a longer period still saves meanwhile.
    expect((await save({ messagesDays: 200, emailLogDays: 365 })).body.code).toBe('APPROVAL_PENDING');
    expect((await save({ emailLogDays: 365, surveysDays: 900 })).body).toMatchObject({ surveysDays: 900, approval: null });

    expect((await decide('hr2', r.body.approval.id)).body.status).toBe('APPROVED');
    expect(await kept()).toMatchObject({ messagesDays: 180, emailLogDays: 365, surveysDays: 900, waiting: false });
    expect(await owner.auditLog.findFirst({ where: { tenantId: t.tenant.id, action: 'settings.retention' }, orderBy: { at: 'desc' } })).toMatchObject({ actorId: id.hr, after: { messagesDays: 180, approvalId: r.body.approval.id } });
  });

  it('a period left out stays as it is, and one changed since isn’t overwritten', async () => {
    await save({ messagesDays: 1000 });
    const partial = await (await as('hr')).put('/api/settings/retention', { notificationsDays: 730, emailLogDays: 90 });
    expect(partial.body).toMatchObject({ messagesDays: 1000, approval: null });
    const r = await save({ messagesDays: 180 });
    await owner.tenant.update({ where: { id: t.tenant.id }, data: { retentionSettings: { ...NOW, messagesDays: 1500 } } });
    expect((await decide('hr2', r.body.approval.id)).body.code).toBe('CHANGED_SINCE');
    expect((await kept()).messagesDays).toBe(1500);
    expect((await decide('hr2', r.body.approval.id, false)).body.status).toBe('DECLINED');
  });
});
