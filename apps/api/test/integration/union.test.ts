import { randomBytes } from 'node:crypto';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { signAccessToken } from '../../src/auth/tokens.js';
import { closeUnionHub } from '../../src/routes/union.js';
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

describe('Union Hub as its own service', () => {
  const unionServer = createUnionApp();
  const viaService = (token: string) => request(unionServer).get(`/api/union/locals/${localId}/threads`).set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' });

  it('answers the hub with the same sign-in, and nothing else', async () => {
    const r = await viaService(steward);
    expect(r.status).toBe(200);
    expect(r.body.length).toBeGreaterThan(0);
    expect((await request(unionServer).get('/api/union/locals').set('x-tenant-subdomain', SUB).auth(steward, { type: 'bearer' })).body[0]).toMatchObject({ id: localId, isSteward: true });
    // Membership still decides, here too.
    expect((await viaService(hr)).status).toBe(403);
    expect((await request(unionServer).get(`/api/union/locals/${localId}/threads`).set('x-tenant-subdomain', SUB)).status).toBe(401);
    // Not a second door into the main API.
    expect((await request(unionServer).get('/api/me').set('x-tenant-subdomain', SUB).auth(steward, { type: 'bearer' })).status).toBe(404);
    expect((await request(unionServer).get('/healthz')).body).toMatchObject({ service: 'union-hub' });
  });

  it('the main API stops answering for the hub once it runs separately', async () => {
    process.env.UNION_HUB_MODE = 'separate';
    try {
      const r = await call(steward).get('/api/union/locals');
      expect(r.status).toBe(404);
      expect(r.body.code).toBe('UNION_ELSEWHERE');
    } finally {
      delete process.env.UNION_HUB_MODE;
    }
    expect((await call(steward).get('/api/union/locals')).status).toBe(200);
  });
});

