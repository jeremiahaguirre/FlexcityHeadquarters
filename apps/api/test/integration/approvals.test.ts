/** Two people for changes to the whole organization (the owner's decision 3; SECURITY.md 2.1). */
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { resetLimits } from '../../src/auth/rateLimit.js';
import { epochSeconds, signAccessToken } from '../../src/auth/tokens.js';
import { forgetSessions } from '../../src/services/people/customRoles.js';
import { app as appDb, owner, seedTenant } from './fixtures.js';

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
