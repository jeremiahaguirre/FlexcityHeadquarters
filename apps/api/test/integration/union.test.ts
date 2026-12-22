import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { signAccessToken } from '../../src/auth/tokens.js';
import { closeUnionHub } from '../../src/routes/union.js';
import type { Tx } from '../../src/lib/db.js';
import { setUserCustomRoles } from '../../src/services/people/customRoles.js';
import { forgetFeatures } from '../../src/services/platform/features.js';
import { UnionHub } from '../../src/services/union/unionHub.js';
import type { KeyProvider } from '../../src/services/crypto/envelope.js';
import { createUnionApp } from '../../src/unionApp.js';
import { app as appDb, owner, seedTenant } from './fixtures.js';

process.env.LOCAL_KEK_BASE64 ||= randomBytes(32).toString('base64');
// Always the test database's union role (a local .env may point elsewhere).
process.env.UNION_DATABASE_URL = process.env.APP_DATABASE_URL!.replace('flexcity_app', 'flexcity_union');
const server = createApp();
const SUB = 'xi';
let t: Awaited<ReturnType<typeof seedTenant>>;
let other: Awaited<ReturnType<typeof seedTenant>>;
let localId: string;
let steward: string;
let member: string;
let hr: string;
const call = (token: string, sub = SUB) => ({
  get: (p: string) => request(server).get(p).set('x-tenant-subdomain', sub).auth(token, { type: 'bearer' }),
  post: (p: string, b: object) => request(server).post(p).set('x-tenant-subdomain', sub).auth(token, { type: 'bearer' }).send(b),
  del: (p: string) => request(server).delete(p).set('x-tenant-subdomain', sub).auth(token, { type: 'bearer' }),
});

beforeAll(async () => {
  t = await seedTenant(SUB, 2);
  await owner.tenant.update({ where: { id: t.tenant.id }, data: { features: { union: true } } });
  other = await seedTenant('omicron', 1);
  await owner.tenant.update({ where: { id: other.tenant.id }, data: { features: { union: true } } });
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  localId = (await db.query("INSERT INTO union_hub.local (tenant_id, name, kek_id) VALUES ($1, 'CUPE Local 338', 'local:cupe338') RETURNING id", [t.tenant.id])).rows[0].id;
  await db.query('INSERT INTO union_hub.member_access (local_id, user_id, is_steward) VALUES ($1, $2, true)', [localId, t.users[0]!.id]);
  await db.end();
  const h = await owner.user.create({ data: { tenantId: t.tenant.id, roles: ['HR_ADMIN'], employmentStatus: 'FULL_TIME', firstName: 'H', lastName: 'R', email: 'hr@xi.test' } });
  steward = await signAccessToken({ sub: t.users[0]!.id, tid: t.tenant.id, roles: ['STAFF', 'UNION_STEWARD'] });
  member = await signAccessToken({ sub: t.users[1]!.id, tid: t.tenant.id, roles: ['STAFF'] });
  hr = await signAccessToken({ sub: h.id, tid: t.tenant.id, roles: ['HR_ADMIN'] });
});
afterAll(async () => {
  await closeUnionHub();
  await appDb.$disconnect();
  await owner.$disconnect();
});

describe('union hub', () => {
  let threadId: string;

  it('a steward sees their local, starts a thread and adds a member', async () => {
    expect((await call(steward).get('/api/union/locals')).body).toEqual([{ id: localId, name: 'CUPE Local 338', isSteward: true }]);
    const th = await call(steward).post(`/api/union/locals/${localId}/threads`, { title: 'Summer schedule concerns', body: 'Post concerns about split shifts here.' });
    expect(th.status).toBe(201);
    threadId = th.body.id;
    expect((await call(member).get(`/api/union/locals/${localId}/threads`)).status).toBe(403);
    // HR marks union members on the staff record; that flag is what gives them the Union menu.
    await owner.user.update({ where: { id: t.users[1]!.id }, data: { unionMember: true } });
    expect((await call(steward).post(`/api/union/locals/${localId}/members`, { userId: t.users[1]!.id })).status).toBe(204);
  });

  it('members read and reply; messages are stored encrypted', async () => {
    expect((await call(member).post(`/api/union/locals/${localId}/threads/${threadId}/messages`, { body: 'Agreed, the 6–10 / 4–8 split is hard.' })).status).toBe(201);
    const thread = await call(member).get(`/api/union/locals/${localId}/threads/${threadId}`);
    expect(thread.body.map((m: { body: string }) => m.body)).toEqual(['Post concerns about split shifts here.', 'Agreed, the 6–10 / 4–8 split is hard.']);
    expect(thread.body.map((m: { authorName: string }) => m.authorName)).toEqual(['Guard0 xi', 'Guard1 xi']);
    const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    const raw = await db.query('SELECT ciphertext FROM union_hub.message');
    await db.end();
    expect(raw.rows.some((r) => Buffer.from(r.ciphertext).toString('utf8').includes('split'))).toBe(false);
  });

  it('employer roles without membership are refused, and other organizations never see the local', async () => {
    expect((await call(hr).get(`/api/union/locals/${localId}/threads`)).status).toBe(403);
    expect((await call(hr).get('/api/union/locals')).body).toEqual([]);
    const outsider = await signAccessToken({ sub: other.users[0]!.id, tid: other.tenant.id, roles: ['STAFF'] });
    expect((await call(outsider, 'omicron').get(`/api/union/locals/${localId}/threads`)).status).toBe(403);
  });

  it('only stewards add members, and only from their own organization', async () => {
    expect((await call(member).post(`/api/union/locals/${localId}/members`, { userId: t.users[1]!.id })).status).toBe(403);
    expect((await call(steward).post(`/api/union/locals/${localId}/members`, { userId: other.users[0]!.id })).status).toBe(403);
  });

  it('gives stewards, and only stewards, their organization’s staff to pick from', async () => {
    const dir = await call(steward).get(`/api/union/locals/${localId}/directory`);
    expect(dir.body.find((p: { id: string }) => p.id === t.users[1]!.id)).toMatchObject({ member: true, isSteward: false });
    expect(dir.body.some((p: { id: string }) => p.id === other.users[0]!.id)).toBe(false);
    expect((await call(member).get(`/api/union/locals/${localId}/directory`)).status).toBe(403);
  });

  it('lists and adds only staff HR marked as union members, so every member gets the Union menu', async () => {
    const newcomer = await owner.user.create({ data: { tenantId: t.tenant.id, roles: ['STAFF'], employmentStatus: 'PART_TIME', firstName: 'Newcomer', lastName: 'xi', email: 'newcomer@xi.test' } });
    const listed = async () => (await call(steward).get(`/api/union/locals/${localId}/directory`)).body.some((p: { id: string }) => p.id === newcomer.id);
    expect(await listed()).toBe(false);
    const refused = await call(steward).post(`/api/union/locals/${localId}/members`, { userId: newcomer.id });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('NOT_UNION_MEMBER');
    const tok = await signAccessToken({ sub: newcomer.id, tid: t.tenant.id, roles: ['STAFF'] });
    expect((await call(tok).get('/api/union/locals')).body).toEqual([]);
    // HR sets the flag: listed, added, and the menu permission follows.
    await owner.user.update({ where: { id: newcomer.id }, data: { unionMember: true } });
    expect(await listed()).toBe(true);
    expect((await call(steward).post(`/api/union/locals/${localId}/members`, { userId: newcomer.id })).status).toBe(204);
    expect((await call(tok).get('/api/me')).body.permissions).toContain('union.hub');
    // People already in the hub stay listed, so a steward still sees everyone with access.
    await owner.user.update({ where: { id: newcomer.id }, data: { unionMember: false } });
    expect(await listed()).toBe(true);
    // …and a current member can still be made a steward: the flag rule is for adding people.
    expect((await call(steward).post(`/api/union/locals/${localId}/members`, { userId: newcomer.id, isSteward: true })).status).toBe(204);
    const dir = (await call(steward).get(`/api/union/locals/${localId}/directory`)).body as Array<{ id: string; isSteward: boolean }>;
    expect(dir.find((p) => p.id === newcomer.id)?.isSteward).toBe(true);
  });

  it('shows the seniority roster to members', async () => {
    await owner.user.update({ where: { id: t.users[1]!.id }, data: { unionMember: true, seniorityDate: new Date('2019-05-01') } });
    const r = await call(member).get(`/api/union/locals/${localId}/seniority`);
    expect(r.body.map((x: { first_name: string }) => x.first_name)).toEqual(['Guard1']);
  });
});

describe('stewards remove members (SEC-23)', () => {
  let local2: string;
  let person: string;
  let personTok: string;
  const members = (l: string) => `/api/union/locals/${l}/members`;

  beforeAll(async () => {
    const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    local2 = (await db.query("INSERT INTO union_hub.local (tenant_id, name, kek_id) VALUES ($1, 'CUPE Local 500', 'local:cupe500') RETURNING id", [t.tenant.id])).rows[0].id;
    await db.query('INSERT INTO union_hub.member_access (local_id, user_id, is_steward) VALUES ($1, $2, true)', [local2, t.users[0]!.id]);
    await db.end();
    person = (await owner.user.create({ data: { tenantId: t.tenant.id, roles: ['STAFF'], employmentStatus: 'FULL_TIME', firstName: 'Promoted', lastName: 'xi', email: 'promoted@xi.test', unionMember: true } })).id;
    personTok = await signAccessToken({ sub: person, tid: t.tenant.id, roles: ['STAFF'] });
    expect((await call(steward).post(members(local2), { userId: person })).status).toBe(204);
    // A second ordinary member, to show that members can't remove anyone.
    expect((await call(steward).post(members(local2), { userId: t.users[1]!.id })).status).toBe(204);
  });

  it('a steward removes a member: access ends at once, and the removal is logged', async () => {
    expect((await call(personTok).get(`/api/union/locals/${local2}/threads`)).status).toBe(200);
    expect((await call(member).del(`${members(local2)}/${person}`)).status).toBe(403);
    expect((await call(steward).del(`${members(local2)}/${person}`)).status).toBe(204);
    expect((await call(personTok).get(`/api/union/locals/${local2}/threads`)).status).toBe(403);
    expect((await call(personTok).get('/api/union/locals')).body.some((l: { id: string }) => l.id === local2)).toBe(false);
    expect((await call(steward).del(`${members(local2)}/${person}`)).status).toBe(404);
    const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    const log = await db.query("SELECT 1 FROM union_hub.access_log WHERE local_id = $1 AND user_id = $2 AND action = 'removedFromLocal'", [local2, person]);
    await db.end();
    expect(log.rowCount).toBe(1);
  });

  it('the local always keeps a steward', async () => {
    const last = await call(steward).del(`${members(local2)}/${t.users[0]!.id}`);
    expect([last.status, last.body.code]).toEqual([409, 'LAST_STEWARD']);
    const demoted = await call(steward).post(members(local2), { userId: t.users[0]!.id, isSteward: false });
    expect([demoted.status, demoted.body.code]).toEqual([409, 'LAST_STEWARD']);
  });

  it('shows stewards which members now hold a supervisor or HR role', async () => {
    expect((await call(steward).post(members(local2), { userId: person })).status).toBe(204);
    const flag = async () => (await call(steward).get(`/api/union/locals/${local2}/directory`)).body.find((p: { id: string }) => p.id === person)?.managesStaff;
    expect(await flag()).toBe(false);
    await owner.user.update({ where: { id: person }, data: { roles: ['AQUATIC_SUPERVISOR'] } });
    expect(await flag()).toBe(true);
  });

  it('refuses a member who is no longer on the staff, whatever reaches the hub', async () => {
    const hub = UnionHub.fromUrl(process.env.UNION_DATABASE_URL!, {} as KeyProvider);
    try {
      // The test above made them a supervisor, which suspends them: back to staff, and reinstated.
      await owner.user.update({ where: { id: person }, data: { roles: ['STAFF'] } });
      expect((await call(steward).post(`${members(local2)}/${person}/reinstate`, {})).status).toBe(204);
      await expect(hub.listThreads(t.tenant.id, local2, person)).resolves.toEqual([]);
      await owner.user.update({ where: { id: person }, data: { status: 'TERMINATED' } });
      await expect(hub.listThreads(t.tenant.id, local2, person)).rejects.toMatchObject({ status: 403 });
    } finally {
      await hub.close();
    }
  });
});

describe('stewards: who counts, taking turns, who is flagged (SEC-23, review of #159)', () => {
  const members = (l: string) => `/api/union/locals/${l}/members`;
  const newLocal = async (name: string, stewards: string[]) => {
    const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    const id = (await db.query('INSERT INTO union_hub.local (tenant_id, name, kek_id) VALUES ($1, $2, $3) RETURNING id', [t.tenant.id, name, `local:${name}`])).rows[0].id as string;
    for (const s of stewards) await db.query('INSERT INTO union_hub.member_access (local_id, user_id, is_steward) VALUES ($1, $2, true)', [id, s]);
    await db.end();
    return id;
  };
  const stewardsOf = async (l: string) => {
    const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    const r = await db.query('SELECT user_id FROM union_hub.member_access WHERE local_id = $1 AND is_steward', [l]);
    await db.end();
    return r.rows.map((x) => x.user_id as string);
  };
  const staffer = (first: string, extra: object = {}) => owner.user.create({ data: { tenantId: t.tenant.id, roles: ['STAFF'], employmentStatus: 'FULL_TIME', firstName: first, lastName: 'xi', email: `${first.toLowerCase()}@xi.test`, unionMember: true, ...extra } });

  it('a co-steward who has left the staff doesn’t count: the last working steward stays', async () => {
    const gone = await staffer('Former');
    const l = await newLocal('Local 600', [t.users[0]!.id, gone.id]);
    await owner.user.update({ where: { id: gone.id }, data: { status: 'TERMINATED' } });
    const self = await call(steward).del(`${members(l)}/${t.users[0]!.id}`);
    expect([self.status, self.body.code]).toEqual([409, 'LAST_STEWARD']);
    const demoted = await call(steward).post(members(l), { userId: t.users[0]!.id, isSteward: false });
    expect([demoted.status, demoted.body.code]).toEqual([409, 'LAST_STEWARD']);
  });

  it('two stewards removing each other at once: one goes, never both, and nobody gets a server error', async () => {
    const other = await staffer('Costeward');
    const otherTok = await signAccessToken({ sub: other.id, tid: t.tenant.id, roles: ['STAFF', 'UNION_STEWARD'] });
    const l = await newLocal('Local 700', [t.users[0]!.id, other.id]);
    for (let round = 0; round < 6; round++) {
      const [a, b] = await Promise.all([call(steward).del(`${members(l)}/${other.id}`), call(otherTok).del(`${members(l)}/${t.users[0]!.id}`)]);
      expect([a.status, b.status].filter((x) => x === 204)).toHaveLength(1);
      expect([a.status, b.status].every((x) => [204, 403, 409].includes(x))).toBe(true);
      expect(await stewardsOf(l)).toHaveLength(1);
      const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await db.connect();
      await db.query('INSERT INTO union_hub.member_access (local_id, user_id, is_steward) VALUES ($1, $2, true), ($1, $3, true) ON CONFLICT (local_id, user_id) DO UPDATE SET is_steward = true', [l, t.users[0]!.id, other.id]);
      await db.end();
    }
  });

  it('a steward removed while their own removal of someone was waiting can’t then remove them (review of #159)', async () => {
    const b = await staffer('Waitingb');
    const c = await staffer('Waitingc');
    const bTok = await signAccessToken({ sub: b.id, tid: t.tenant.id, roles: ['STAFF', 'UNION_STEWARD'] });
    const l = await newLocal('Local 750', [t.users[0]!.id, b.id, c.id]);
    // Another change to this local is under way: both removals wait for it.
    const holder = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM pg_advisory_xact_lock(hashtext($1))', [`union-stewards:${l}`]);
    const first = call(steward).del(`${members(l)}/${b.id}`).then((r) => r.status);
    await new Promise((r) => setTimeout(r, 300));
    const second = call(bTok).del(`${members(l)}/${t.users[0]!.id}`).then((r) => r.status);
    await new Promise((r) => setTimeout(r, 300));
    await holder.query('COMMIT');
    await holder.end();
    // Whichever ran second found its caller already removed.
    expect([await first, await second].sort()).toEqual([204, 403]);
    expect(await stewardsOf(l)).toHaveLength(2);
  });

  it('a steward can make a co-steward an ordinary member again', async () => {
    const co = await staffer('Demoted');
    const l = await newLocal('Local 760', [t.users[0]!.id, co.id]);
    expect((await call(steward).post(members(l), { userId: co.id, isSteward: false })).status).toBe(204);
    const dir = (await call(steward).get(`/api/union/locals/${l}/directory`)).body as Array<{ id: string; member: boolean; isSteward: boolean }>;
    expect(dir.find((p) => p.id === co.id)).toMatchObject({ member: true, isSteward: false });
    expect(await stewardsOf(l)).toEqual([t.users[0]!.id]);
  });

  it('flags department managers and people whose custom role acts on others, not other custom roles', async () => {
    const l = await newLocal('Local 800', [t.users[0]!.id]);
    const manager = await staffer('Deptmgr');
    const lead = await staffer('Customlead');
    const plain = await staffer('Customplain');
    for (const p of [manager, lead, plain]) expect((await call(steward).post(members(l), { userId: p.id })).status).toBe(204);
    const dept = await owner.department.create({ data: { tenantId: t.tenant.id, name: 'Arenas' } });
    await owner.departmentManager.create({ data: { tenantId: t.tenant.id, departmentId: dept.id, userId: manager.id } });
    const leadRole = await owner.customRole.create({ data: { tenantId: t.tenant.id, name: 'Shift lead', permissions: ['schedule.read', 'schedule.write'] } });
    const plainRole = await owner.customRole.create({ data: { tenantId: t.tenant.id, name: 'Lifeguard plus', permissions: ['schedule.read', 'lessons.teach'] } });
    await owner.userCustomRole.create({ data: { tenantId: t.tenant.id, userId: lead.id, customRoleId: leadRole.id } });
    await owner.userCustomRole.create({ data: { tenantId: t.tenant.id, userId: plain.id, customRoleId: plainRole.id } });
    const dir = (await call(steward).get(`/api/union/locals/${l}/directory`)).body as Array<{ id: string; managesStaff: boolean }>;
    const flag = (id: string) => dir.find((p) => p.id === id)?.managesStaff;
    expect([flag(manager.id), flag(lead.id), flag(plain.id)]).toEqual([true, true, false]);
  });
});

describe('members who come to manage staff are suspended (SEC-23, the owner’s decision)', () => {
  const members = (l: string) => `/api/union/locals/${l}/members`;
  const q = async (sql: string, params: unknown[] = []) => {
    const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    try {
      return (await db.query(sql, params)).rows;
    } finally {
      await db.end();
    }
  };
  const newLocal = async (name: string) => {
    const [l] = await q('INSERT INTO union_hub.local (tenant_id, name, kek_id) VALUES ($1, $2, $3) RETURNING id', [t.tenant.id, name, `local:${name}`]);
    await q('INSERT INTO union_hub.member_access (local_id, user_id, is_steward) VALUES ($1, $2, true)', [l.id, t.users[0]!.id]);
    return l.id as string;
  };
  const staffer = async (first: string, roles: string[] = ['STAFF']) => {
    const u = await owner.user.create({ data: { tenantId: t.tenant.id, roles: roles as never, employmentStatus: 'FULL_TIME', firstName: first, lastName: 'xi', email: `${first.toLowerCase()}@xi.test`, unionMember: true } });
    return { id: u.id, tok: await signAccessToken({ sub: u.id, tid: t.tenant.id, roles: roles as never }) };
  };
  const suspendedAt = async (l: string, u: string) => (await q('SELECT suspended_at FROM union_hub.member_access WHERE local_id = $1 AND user_id = $2', [l, u]))[0]?.suspended_at ?? null;
  const logged = async (l: string, u: string, action: string) => (await q('SELECT 1 FROM union_hub.access_log WHERE local_id = $1 AND user_id = $2 AND action = $3', [l, u, action])).length;
  let local = '';
  let promoted: { id: string; tok: string };

  it('at the moment the role changes: suspended, logged, and refused on the next request', async () => {
    local = await newLocal('Local 900');
    promoted = await staffer('Promotedmgr');
    expect((await call(steward).post(members(local), { userId: promoted.id })).status).toBe(204);
    expect((await call(promoted.tok).get(`/api/union/locals/${local}/threads`)).status).toBe(200);
    // Any path that changes the role: the database itself suspends the membership in that transaction.
    await owner.user.update({ where: { id: promoted.id }, data: { roles: ['AQUATIC_SUPERVISOR'] } });
    expect(await suspendedAt(local, promoted.id)).not.toBeNull();
    expect(await logged(local, promoted.id, 'suspendedManagesStaff')).toBe(1);
    const r = await call(promoted.tok).get(`/api/union/locals/${local}/threads`);
    expect([r.status, r.body.code]).toEqual([403, 'UNION_SUSPENDED']);
    expect((await call(promoted.tok).get('/api/union/locals')).body.some((x: { id: string }) => x.id === local)).toBe(false);
  });

  it('becoming a department manager, or a custom role gaining a supervisory permission, suspends too', async () => {
    const mgr = await staffer('Deptmgrsusp');
    const lead = await staffer('Leadsusp');
    for (const p of [mgr, lead]) expect((await call(steward).post(members(local), { userId: p.id })).status).toBe(204);
    const dept = await owner.department.create({ data: { tenantId: t.tenant.id, name: 'Parks' } });
    await owner.departmentManager.create({ data: { tenantId: t.tenant.id, departmentId: dept.id, userId: mgr.id } });
    const role = await owner.customRole.create({ data: { tenantId: t.tenant.id, name: 'Guard plus', permissions: ['schedule.read'] } });
    await owner.userCustomRole.create({ data: { tenantId: t.tenant.id, userId: lead.id, customRoleId: role.id } });
    expect(await suspendedAt(local, mgr.id)).not.toBeNull();
    expect(await suspendedAt(local, lead.id)).toBeNull();
    await owner.customRole.update({ where: { id: role.id }, data: { permissions: ['schedule.read', 'schedule.write'] } });
    expect(await suspendedAt(local, lead.id)).not.toBeNull();
  });

  it('someone who already managed staff is caught on their next request', async () => {
    const holder = await staffer('Oldholder', ['AQUATIC_SUPERVISOR']);
    // In the local from before the rule (the role came first, so no trigger saw it).
    await q('INSERT INTO union_hub.member_access (local_id, user_id, is_steward) VALUES ($1, $2, false)', [local, holder.id]);
    const r = await call(holder.tok).get(`/api/union/locals/${local}/threads`);
    expect([r.status, r.body.code]).toEqual([403, 'UNION_SUSPENDED']);
    expect(await suspendedAt(local, holder.id)).not.toBeNull();
    expect(await logged(local, holder.id, 'suspendedManagesStaff')).toBe(1);
  });

  it('stewards see it, and reinstate only once the person no longer manages staff', async () => {
    const dir = (await call(steward).get(`/api/union/locals/${local}/directory`)).body as Array<{ id: string; suspended: boolean; managesStaff: boolean }>;
    expect(dir.find((p) => p.id === promoted.id)).toMatchObject({ suspended: true, managesStaff: true });
    const early = await call(steward).post(`${members(local)}/${promoted.id}/reinstate`, {});
    expect([early.status, early.body.code]).toEqual([409, 'STILL_MANAGES_STAFF']);
    // Changing the role back doesn't lift it by itself.
    await owner.user.update({ where: { id: promoted.id }, data: { roles: ['STAFF'] } });
    expect((await call(promoted.tok).get(`/api/union/locals/${local}/threads`)).body.code).toBe('UNION_SUSPENDED');
    expect((await call(member).post(`${members(local)}/${promoted.id}/reinstate`, {})).status).toBe(403);
    expect((await call(steward).post(`${members(local)}/${promoted.id}/reinstate`, {})).status).toBe(204);
    expect((await call(promoted.tok).get(`/api/union/locals/${local}/threads`)).status).toBe(200);
    expect(await logged(local, promoted.id, 'reinstated')).toBe(1);
  });

  it('a suspended steward doesn’t count as the other steward: the last working one stays (review of #170)', async () => {
    const l = await newLocal('Local 910');
    const b = await staffer('Suspstewardb');
    await q('INSERT INTO union_hub.member_access (local_id, user_id, is_steward) VALUES ($1, $2, true)', [l, b.id]);
    // The employer makes B a supervisor for a moment, then changes it back: B stays suspended.
    await owner.user.update({ where: { id: b.id }, data: { roles: ['AQUATIC_SUPERVISOR'] } });
    await owner.user.update({ where: { id: b.id }, data: { roles: ['STAFF'] } });
    expect(await suspendedAt(l, b.id)).not.toBeNull();
    const self = await call(steward).del(`${members(l)}/${t.users[0]!.id}`);
    expect([self.status, self.body.code]).toEqual([409, 'LAST_STEWARD']);
    const demoted = await call(steward).post(members(l), { userId: t.users[0]!.id, isSteward: false });
    expect([demoted.status, demoted.body.code]).toEqual([409, 'LAST_STEWARD']);
  });

  it('a co-steward who manages staff but isn’t suspended yet doesn’t count as the other steward (review of #170)', async () => {
    const l = await newLocal('Local 911');
    // A steward from before the rule: the role came first, so no trigger saw it, and they haven't been back since.
    const b = await staffer('Managingsteward', ['AQUATIC_SUPERVISOR']);
    await q('INSERT INTO union_hub.member_access (local_id, user_id, is_steward) VALUES ($1, $2, true)', [l, b.id]);
    expect(await suspendedAt(l, b.id)).toBeNull();
    const self = await call(steward).del(`${members(l)}/${t.users[0]!.id}`);
    expect([self.status, self.body.code]).toEqual([409, 'LAST_STEWARD']);
    const demoted = await call(steward).post(members(l), { userId: t.users[0]!.id, isSteward: false });
    expect([demoted.status, demoted.body.code]).toEqual([409, 'LAST_STEWARD']);
  });

  // The operator script, run as the operator does. Resolves to what it said, or to why it refused.
  const operator = (...args: string[]) =>
    new Promise<string>((resolve) => {
      execFile(process.execPath, ['scripts/union-admin.mjs', ...args], { env: process.env }, (e, out, err) => resolve(e ? `refused: ${/^(?:\w*Error|error): (.*)/m.exec(err)?.[1] ?? err}` : out));
    });
  /** Starts something and returns once it is done, or once this many connections wait for a lock (it is held up). */
  const untilWaiting = async <T>(start: () => Promise<T>, waits = 1) => {
    const state = { done: false, result: start() };
    void state.result.finally(() => (state.done = true)).catch(() => undefined);
    const waiting = async () => (await q(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).length;
    while (!state.done && (await waiting()) < waits) await new Promise((r) => setTimeout(r, 50));
    return state;
  };
  /** A member who came to manage staff, and no longer does: suspended until a steward or the operator reinstates them. */
  const suspended = async (first: string, l: string) => {
    const p = await staffer(first);
    expect((await call(steward).post(members(l), { userId: p.id })).status).toBe(204);
    for (const role of ['AQUATIC_SUPERVISOR', 'STAFF'] as const) await owner.user.update({ where: { id: p.id }, data: { roles: [role] } });
    expect(await suspendedAt(l, p.id)).not.toBeNull();
    return p;
  };

  it('add-steward refuses someone who manages staff; once they don’t, it reinstates them as a steward and logs it (review of #170)', async () => {
    const l = await newLocal('Local 921');
    const p = await staffer('Operatorpick');
    expect((await call(steward).post(members(l), { userId: p.id })).status).toBe(204);
    await owner.user.update({ where: { id: p.id }, data: { roles: ['AQUATIC_SUPERVISOR'] } });
    expect(await operator('add-steward', l, 'operatorpick@xi.test')).toMatch(/^refused: .*manages staff/);
    expect(await suspendedAt(l, p.id)).not.toBeNull();
    // Nor someone new to the local.
    await staffer('Operatornew', ['AQUATIC_SUPERVISOR']);
    expect(await operator('add-steward', l, 'operatornew@xi.test')).toMatch(/^refused: .*manages staff/);
    expect(await q('SELECT user_id FROM union_hub.member_access WHERE local_id = $1 AND is_steward', [l])).toEqual([{ user_id: t.users[0]!.id }]);
    expect(await logged(l, p.id, 'reinstatedByOperator')).toBe(0);
    await owner.user.update({ where: { id: p.id }, data: { roles: ['STAFF'] } });
    expect(await operator('add-steward', l, 'operatorpick@xi.test')).toContain('is now a steward');
    expect((await call(p.tok).get('/api/union/locals')).body).toContainEqual({ id: l, name: 'Local 921', isSteward: true });
    expect(await logged(l, p.id, 'reinstatedByOperator')).toBe(1);
    // Again, with nothing to lift: nothing more is logged.
    expect(await operator('add-steward', l, 'operatorpick@xi.test')).toContain('is now a steward');
    expect(await logged(l, p.id, 'reinstatedByOperator')).toBe(1);
  });

  it('the operator’s change and its log row are saved together or not at all (review of #170)', async () => {
    const l = await newLocal('Local 922');
    const p = await staffer('Operatoratomic');
    expect((await call(steward).post(members(l), { userId: p.id })).status).toBe(204);
    await owner.user.update({ where: { id: p.id }, data: { roles: ['AQUATIC_SUPERVISOR'] } });
    await owner.user.update({ where: { id: p.id }, data: { roles: ['STAFF'] } });
    await q(`CREATE FUNCTION public.test_no_log() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'log unavailable'; END $$`);
    await q(`CREATE TRIGGER test_no_log BEFORE INSERT ON union_hub.access_log FOR EACH ROW WHEN (NEW.action LIKE '%ByOperator') EXECUTE FUNCTION public.test_no_log()`);
    try {
      for (const cmd of ['reinstate', 'add-steward', 'remove-member']) {
        expect([cmd, await operator(cmd, l, 'operatoratomic@xi.test')]).toEqual([cmd, 'refused: log unavailable']);
        const [row] = await q('SELECT is_steward, suspended_at IS NOT NULL AS suspended FROM union_hub.member_access WHERE local_id = $1 AND user_id = $2', [l, p.id]);
        expect([cmd, row]).toEqual([cmd, { is_steward: false, suspended: true }]);
      }
    } finally {
      await q('DROP FUNCTION public.test_no_log() CASCADE');
    }
  });

  it('the operator’s reinstatement waits for a role change being saved, and refuses if it makes them a manager (review of #170)', async () => {
    const l = await newLocal('Local 923');
    const p = await staffer('Operatorrace');
    expect((await call(steward).post(members(l), { userId: p.id })).status).toBe(204);
    await owner.user.update({ where: { id: p.id }, data: { roles: ['AQUATIC_SUPERVISOR'] } });
    await owner.user.update({ where: { id: p.id }, data: { roles: ['STAFF'] } });
    for (const cmd of ['reinstate', 'add-steward']) {
      const employer = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await employer.connect();
      try {
        await employer.query('BEGIN');
        await employer.query(`UPDATE "User" SET roles = '{AQUATIC_SUPERVISOR}' WHERE id = $1`, [p.id]);
        let done = false;
        const said = operator(cmd, l, 'operatorrace@xi.test').finally(() => (done = true));
        // Until the script waits for that change (or has gone ahead without waiting).
        const waiting = async () => (await q(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).length > 0;
        while (!done && !(await waiting())) await new Promise((r) => setTimeout(r, 50));
        await employer.query('COMMIT');
        expect([cmd, await said]).toEqual([cmd, expect.stringMatching(/^refused: .*manages staff/)]);
      } finally {
        await employer.end();
      }
      expect(await suspendedAt(l, p.id)).not.toBeNull();
      await owner.user.update({ where: { id: p.id }, data: { roles: ['STAFF'] } });
    }
  });

  it('and for a Dev console setting, a custom role’s permissions or a custom role being given, saved at that moment (review of #170)', async () => {
    const l = await newLocal('Local 924');
    const p = await staffer('Settingrace', ['FRONT_DESK']);
    const role = (name: string, permissions: string[]) => owner.customRole.create({ data: { tenantId: t.tenant.id, name, permissions } });
    const [held, given] = [await role('Race held', ['logbook.write']), await role('Race given', ['schedule.write'])];
    await owner.userCustomRole.create({ data: { tenantId: t.tenant.id, userId: p.id, customRoleId: held.id } });
    expect((await call(steward).post(members(l), { userId: p.id })).status).toBe(204);
    await owner.user.update({ where: { id: p.id }, data: { roles: ['AQUATIC_SUPERVISOR'] } });
    await owner.user.update({ where: { id: p.id }, data: { roles: ['FRONT_DESK'] } });
    const changes: Array<[string, (tx: Tx) => Promise<unknown>, () => Promise<unknown>]> = [
      ['setting', (tx) => tx.tenant.update({ where: { id: t.tenant.id }, data: { roleOverrides: { FRONT_DESK: { grant: ['schedule.write'], revoke: [], hideMenu: [] } } } }), () => setOverrides({})],
      ['permissions', (tx) => tx.customRole.update({ where: { id: held.id }, data: { permissions: ['schedule.write'] } }), () => owner.customRole.update({ where: { id: held.id }, data: { permissions: ['logbook.write'] } })],
      ['given', (tx) => setUserCustomRoles(tx, t.tenant.id, p.id, [held.id, given.id]), () => owner.userCustomRole.deleteMany({ where: { customRoleId: given.id } })],
    ];
    for (const [what, save, undo] of changes) {
      for (const cmd of ['reinstate', 'add-steward']) {
        let said: Promise<string> | undefined;
        try {
          await owner.$transaction(async (tx) => {
            await save(tx);
            said = (await untilWaiting(() => operator(cmd, l, 'settingrace@xi.test'))).result;
          }, { timeout: 15_000 });
          expect([what, cmd, await said]).toEqual([what, cmd, expect.stringMatching(/^refused: .*manages staff/)]);
          expect(await suspendedAt(l, p.id)).not.toBeNull();
        } finally {
          await undo();
        }
      }
    }
    // Once none of it stands, the way back in is open.
    expect(await operator('reinstate', l, 'settingrace@xi.test')).toContain('is reinstated');
  });

  it('a custom role created and given while the operator’s reinstatement is being saved waits for it, then suspends them again (review of #194)', async () => {
    const l = await newLocal('Local 925');
    const p = await suspended('Newrole', l);
    const boss = await signAccessToken({ sub: (await owner.user.findFirstOrThrow({ where: { email: 'hr@xi.test' } })).id, tid: t.tenant.id, roles: ['HR_ADMIN'], aat: Math.floor(Date.now() / 1000), mfa: true, pk: true });
    const give = async () => {
      const role = await owner.customRole.create({ data: { tenantId: t.tenant.id, name: 'Made just now', permissions: ['schedule.write'] } });
      return request(server).put(`/api/users/${p.id}/roles`).set('x-tenant-subdomain', SUB).auth(boss, { type: 'bearer' }).send({ customRoleIds: [role.id] });
    };
    let said: Promise<string> | undefined;
    let given: ReturnType<typeof give> | undefined;
    // The membership held here stops the script at its write, after it has locked the person.
    await owner.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM union_hub.member_access WHERE user_id = ${p.id}::uuid FOR UPDATE`;
      said = (await untilWaiting(() => operator('reinstate', l, 'newrole@xi.test'))).result;
      const second = await untilWaiting(give, 2);
      expect(second.done).toBe(false);
      given = second.result;
    }, { timeout: 15_000 });
    expect(await said).toContain('is reinstated');
    expect((await given!).status).toBe(200);
    expect(await suspendedAt(l, p.id)).not.toBeNull();
  });

  it('a staff import giving out roles in any order isn’t stopped by the operator script (review of #194)', async () => {
    const l = await newLocal('Local 926');
    const p = await suspended('Importrace', l);
    const roles = [];
    for (const name of ['Import one', 'Import two']) roles.push(await owner.customRole.create({ data: { tenantId: t.tenant.id, name, permissions: ['logbook.write'] } }));
    const [low, high] = roles.map((r) => r.id).sort() as [string, string];
    await owner.userCustomRole.createMany({ data: [low, high].map((customRoleId) => ({ tenantId: t.tenant.id, userId: p.id, customRoleId })) });
    const [one, two] = [await staffer('Importedone'), await staffer('Importedtwo')];
    for (const cmd of ['reinstate', 'add-steward']) {
      // As the import gives them: person by person, in one transaction, in the file's order.
      await owner.$transaction(async (tx) => {
        await setUserCustomRoles(tx, t.tenant.id, one.id, [high]);
        const script = await untilWaiting(() => operator(cmd, l, 'importrace@xi.test'));
        await setUserCustomRoles(tx, t.tenant.id, two.id, [low]);
        expect([cmd, script.done, await script.result]).toEqual([cmd, true, expect.stringMatching(/is reinstated|is now a steward/)]);
      }, { timeout: 15_000 });
    }
    expect(await owner.userCustomRole.count({ where: { userId: { in: [one.id, two.id] } } })).toBe(2);
  });

  it('removing a member doesn’t wait for the organization’s settings, the person’s record or roles (review of #194)', async () => {
    const l = await newLocal('Local 927');
    const p = await suspended('Removerace', l);
    const role = await owner.customRole.create({ data: { tenantId: t.tenant.id, name: 'Remove race', permissions: ['logbook.write'] } });
    await owner.$transaction(async (tx) => {
      await tx.tenant.update({ where: { id: t.tenant.id }, data: { name: t.tenant.name } });
      await tx.user.update({ where: { id: p.id }, data: { firstName: 'Changing' } });
      await setUserCustomRoles(tx, t.tenant.id, p.id, [role.id]);
      const script = await untilWaiting(() => operator('remove-member', l, 'removerace@xi.test'));
      expect(script.done).toBe(true);
      expect(await script.result).toContain('is no longer a member');
    }, { timeout: 15_000 });
  });

  it('the operator can reinstate a suspended steward who no longer manages staff, and it is logged', async () => {
    const [l] = await q('INSERT INTO union_hub.local (tenant_id, name, kek_id) VALUES ($1, $2, $3) RETURNING id', [t.tenant.id, 'Local 920', 'local:920']);
    const only = await staffer('Onlysteward');
    await q('INSERT INTO union_hub.member_access (local_id, user_id, is_steward) VALUES ($1, $2, true)', [l.id, only.id]);
    await owner.user.update({ where: { id: only.id }, data: { roles: ['AQUATIC_SUPERVISOR'] } });
    const admin = (...args: string[]) => execFileSync(process.execPath, ['scripts/union-admin.mjs', ...args], { env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL }, stdio: 'pipe' }).toString();
    // While they still manage staff, the script refuses.
    expect(() => admin('reinstate', l.id, `onlysteward@xi.test`)).toThrow();
    await owner.user.update({ where: { id: only.id }, data: { roles: ['STAFF'] } });
    expect((await call(only.tok).get(`/api/union/locals/${l.id}/threads`)).body.code).toBe('UNION_SUSPENDED');
    expect(admin('reinstate', l.id, `onlysteward@xi.test`)).toContain('reinstated');
    expect((await call(only.tok).get(`/api/union/locals/${l.id}/threads`)).status).toBe(200);
    expect(await logged(l.id, only.id, 'reinstatedByOperator')).toBe(1);
  });

  // The owner's decision on #170: head lifeguards, and Dev console role settings that add a
  // supervisory permission, count as managing staff too.
  const flagOf = async (l: string, id: string) =>
    ((await call(steward).get(`/api/union/locals/${l}/directory`)).body as Array<{ id: string; managesStaff: boolean }>).find((p) => p.id === id)?.managesStaff;
  const setOverrides = (o: object) => owner.tenant.update({ where: { id: t.tenant.id }, data: { roleOverrides: o } });

  it('becoming a head lifeguard suspends at that moment; stewards see it and reinstate only once it is gone', async () => {
    const local = await newLocal('Local 940');
    const hl = await staffer('Headguardsusp');
    expect((await call(steward).post(members(local), { userId: hl.id })).status).toBe(204);
    await owner.user.update({ where: { id: hl.id }, data: { roles: ['HEAD_LIFEGUARD'] } });
    expect(await suspendedAt(local, hl.id)).not.toBeNull();
    expect(await logged(local, hl.id, 'suspendedManagesStaff')).toBe(1);
    expect((await call(hl.tok).get(`/api/union/locals/${local}/threads`)).body.code).toBe('UNION_SUSPENDED');
    expect(await flagOf(local, hl.id)).toBe(true);
    const early = await call(steward).post(`${members(local)}/${hl.id}/reinstate`, {});
    expect([early.status, early.body.code]).toEqual([409, 'STILL_MANAGES_STAFF']);
    await owner.user.update({ where: { id: hl.id }, data: { roles: ['STAFF'] } });
    expect((await call(steward).post(`${members(local)}/${hl.id}/reinstate`, {})).status).toBe(204);
    expect((await call(hl.tok).get(`/api/union/locals/${local}/threads`)).status).toBe(200);
  });

  it('a Dev console setting that gives a role a supervisory permission suspends that role’s members at that moment', async () => {
    const local = await newLocal('Local 950');
    const fd = await staffer('Frontdesksusp', ['FRONT_DESK']);
    const guard = await staffer('Staffnotfd');
    for (const p of [fd, guard]) expect((await call(steward).post(members(local), { userId: p.id })).status).toBe(204);
    try {
      // A permission that acts on nobody else changes nothing.
      await setOverrides({ FRONT_DESK: { grant: ['lessons.teach'], revoke: [], hideMenu: [] } });
      expect(await suspendedAt(local, fd.id)).toBeNull();
      await setOverrides({ FRONT_DESK: { grant: ['lessons.teach', 'schedule.write'], revoke: [], hideMenu: [] } });
      expect(await suspendedAt(local, fd.id)).not.toBeNull();
      expect(await logged(local, fd.id, 'suspendedManagesStaff')).toBe(1);
      // Only the role the setting changed.
      expect(await suspendedAt(local, guard.id)).toBeNull();
      expect((await call(fd.tok).get(`/api/union/locals/${local}/threads`)).body.code).toBe('UNION_SUSPENDED');
      expect(await flagOf(local, fd.id)).toBe(true);
      const early = await call(steward).post(`${members(local)}/${fd.id}/reinstate`, {});
      expect([early.status, early.body.code]).toEqual([409, 'STILL_MANAGES_STAFF']);
      await setOverrides({});
      expect(await flagOf(local, fd.id)).toBe(false);
      expect((await call(steward).post(`${members(local)}/${fd.id}/reinstate`, {})).status).toBe(204);
      expect((await call(fd.tok).get(`/api/union/locals/${local}/threads`)).status).toBe(200);
    } finally {
      await setOverrides({});
    }
  });

  it('a head lifeguard or a Dev console supervisory setting from before the rule is caught on the next request', async () => {
    const l = await newLocal('Local 930');
    const hl = await staffer('Oldheadguard', ['HEAD_LIFEGUARD']);
    const fd = await staffer('Oldfrontdesk', ['FRONT_DESK']);
    try {
      await setOverrides({ FRONT_DESK: { grant: ['timeoff.approve'], revoke: [], hideMenu: [] } });
      // In the local from before the rule (the role and the setting came first, so no trigger saw them).
      for (const p of [hl, fd]) await q('INSERT INTO union_hub.member_access (local_id, user_id, is_steward) VALUES ($1, $2, false)', [l, p.id]);
      for (const p of [hl, fd]) {
        const r = await call(p.tok).get(`/api/union/locals/${l}/threads`);
        expect([r.status, r.body.code]).toEqual([403, 'UNION_SUSPENDED']);
        expect(await logged(l, p.id, 'suspendedManagesStaff')).toBe(1);
      }
    } finally {
      await setOverrides({});
    }
  });

  it('the hub role can’t ask whether someone in another organization manages staff', async () => {
    await owner.user.update({ where: { id: other.users[0]!.id }, data: { roles: ['AQUATIC_SUPERVISOR'] } });
    const hub = new pg.Client({ connectionString: process.env.UNION_DATABASE_URL });
    await hub.connect();
    try {
      const ask = async () => (await hub.query('SELECT union_hub.manages_staff($1) AS m', [other.users[0]!.id])).rows[0].m;
      expect(await ask()).toBe(false);
      await hub.query(`SELECT set_config('app.tenant_id', $1, false)`, [t.tenant.id]);
      expect(await ask()).toBe(false);
      await hub.query(`SELECT set_config('app.tenant_id', $1, false)`, [other.tenant.id]);
      expect(await ask()).toBe(true);
    } finally {
      await hub.end();
      await owner.user.update({ where: { id: other.users[0]!.id }, data: { roles: ['STAFF'] } });
    }
  });

  it('someone who manages staff isn’t added', async () => {
    const sup = await staffer('Supnotadded', ['AQUATIC_SUPERVISOR']);
    const r = await call(steward).post(members(local), { userId: sup.id });
    expect([r.status, r.body.code]).toEqual([409, 'MANAGES_STAFF']);
  });
});

describe('Union Hub as its own service', () => {
  // The main API, listening, in separate mode: the hub checks every sign-in there (lib/unionAccess.ts).
  let api: Server;
  let apiUrl = '';
  const checks: string[] = [];
  let unionServer: ReturnType<typeof createUnionApp>;
  const viaService = (token: string) => request(unionServer).get(`/api/union/locals/${localId}/threads`).set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' });

  beforeAll(async () => {
    const main = createApp();
    const counted = express();
    counted.use((req, _res, next) => {
      if (req.header('x-fh-union-check')) checks.push(`${req.method} ${req.originalUrl}`);
      next();
    });
    counted.use(main);
    api = counted.listen(0);
    apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    unionServer = createUnionApp({ apiUrl });
    process.env.UNION_HUB_MODE = 'separate';
  });
  afterAll(() => {
    delete process.env.UNION_HUB_MODE;
    api.close();
  });

  it('answers the hub with the same sign-in, checked by the main API, and nothing else', async () => {
    checks.length = 0;
    const r = await viaService(steward);
    expect(r.status).toBe(200);
    expect(r.body.length).toBeGreaterThan(0);
    // The API was asked, with the request's own method and path (review of #75).
    expect(checks).toEqual([`GET /api/union/locals/${localId}/threads`]);
    expect((await request(unionServer).get('/api/union/locals').set('x-tenant-subdomain', SUB).auth(steward, { type: 'bearer' })).body[0]).toMatchObject({ id: localId, isSteward: true });
    // Membership still decides, here too.
    expect((await viaService(hr)).status).toBe(403);
    const anon = await request(unionServer).get(`/api/union/locals/${localId}/threads`).set('x-tenant-subdomain', SUB);
    expect(anon.status).toBe(401);
    expect(anon.body.code).toBe('UNAUTHENTICATED');
    // Not a second door into the main API.
    expect((await request(unionServer).get('/api/me').set('x-tenant-subdomain', SUB).auth(steward, { type: 'bearer' })).status).toBe(404);
    expect((await request(unionServer).get('/healthz')).body).toMatchObject({ service: 'union-hub' });
  });

  it('the main API’s checks apply: a deactivated person, another organization’s token, the feature off', async () => {
    const gone = await owner.user.create({ data: { tenantId: t.tenant.id, roles: ['STAFF'], employmentStatus: 'FULL_TIME', status: 'TERMINATED', firstName: 'Gone', lastName: 'Away', email: `gone-${randomBytes(3).toString('hex')}@xi.test` } });
    const goneToken = await signAccessToken({ sub: gone.id, tid: t.tenant.id, roles: ['STAFF'] });
    const r = await viaService(goneToken);
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('ACCOUNT_INACTIVE');
    // A token from another organization, on this organization's host.
    const elsewhere = await signAccessToken({ sub: other.users[0]!.id, tid: other.tenant.id, roles: ['STAFF'] });
    expect((await viaService(elsewhere)).status).toBe(403);
    // The union feature switched off for the organization.
    await owner.tenant.update({ where: { id: other.tenant.id }, data: { features: { union: false } } });
    await forgetFeatures(other.tenant.id);
    try {
      const off = await request(unionServer).get('/api/union/locals').set('x-tenant-subdomain', 'omicron').auth(elsewhere, { type: 'bearer' });
      expect(off.status).toBe(404);
      expect(off.body.code).toBe('FEATURE_OFF');
    } finally {
      await owner.tenant.update({ where: { id: other.tenant.id }, data: { features: { union: true } } });
      await forgetFeatures(other.tenant.id);
    }
  });

  it('without the main API the hub refuses, rather than deciding on its own', async () => {
    const down = createUnionApp({ apiUrl: 'http://127.0.0.1:9', timeoutMs: 1000 });
    const r = await request(down).get(`/api/union/locals/${localId}/threads`).set('x-tenant-subdomain', SUB).auth(steward, { type: 'bearer' });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('BUSY');
  });

  it('the main API stops answering for the hub once it runs separately, except the hub’s check', async () => {
    const r = await call(steward).get('/api/union/locals');
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('UNION_ELSEWHERE');
    // The check answers who and which organization, nothing more.
    const c = await call(steward).get('/api/union/locals').set('x-fh-union-check', '1');
    expect(c.status).toBe(200);
    expect(Object.keys(c.body).sort()).toEqual(['authenticatedAt', 'mfa', 'permissions', 'roles', 'tenantId', 'userId']);
    expect(c.body).toMatchObject({ userId: t.users[0]!.id, tenantId: t.tenant.id });
    delete process.env.UNION_HUB_MODE;
    try {
      expect((await call(steward).get('/api/union/locals')).status).toBe(200);
    } finally {
      process.env.UNION_HUB_MODE = 'separate';
    }
  });
});

