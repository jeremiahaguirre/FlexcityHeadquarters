import { randomBytes, randomUUID } from 'node:crypto';
import { strFromU8, unzipSync } from 'fflate';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { hashPassword, signAccessToken } from '../../src/auth/tokens.js';
import { forgetTenantLookup } from '../../src/routes/context.js';
import { forgetFeatures } from '../../src/services/platform/features.js';
import { ExportClosed, oneExportAtATime, writeCityExport } from '../../src/services/platform/cityExport.js';
import { pacedDownload } from '../../src/routes/dataExport.js';
import { EventEmitter } from 'node:events';
import { app as appDb, approveExport, owner, seedTenant } from './fixtures.js';

process.env.LOCAL_KEK_BASE64 ||= randomBytes(32).toString('base64');

const server = createApp();
const SUB = 'exportcity';
let t: Awaited<ReturnType<typeof seedTenant>>;
let hrId = '';
const tok = { hr: '', staff: '' };
const call = (token: string) => ({
  get: (p: string) => request(server).get(p).set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }),
  post: (p: string, b: object = {}) => request(server).post(p).set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }).send(b),
  put: (p: string, b: object = {}) => request(server).put(p).set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' }).send(b),
});
const binary = (r: request.Request) =>
  r.buffer(true).parse((res, cb) => {
    const parts: Buffer[] = [];
    res.on('data', (c: Buffer) => parts.push(c));
    res.on('end', () => cb(null, Buffer.concat(parts)));
  });
const PDF = Buffer.from('%PDF-1.4\n% medical note for the test\n%%EOF\n');

beforeAll(async () => {
  t = await seedTenant(SUB, 2);
  const now = Math.floor(Date.now() / 1000);
  const hr = await owner.user.create({ data: { tenantId: t.tenant.id, roles: ['HR_ADMIN'], employmentStatus: 'FULL_TIME', firstName: 'Hana', lastName: 'Admin', email: `hr@${SUB}.test`, passwordHash: await hashPassword('hr password 12') } });
  hrId = hr.id;
  await owner.user.update({ where: { id: t.users[0]!.id }, data: { passwordHash: await hashPassword('staff password 1'), kioskPinHash: await hashPassword('kiosk:4826'), calendarTokenHash: 'a'.repeat(64) } });
  tok.hr = await signAccessToken({ sub: hr.id, tid: t.tenant.id, roles: ['HR_ADMIN'], aat: now, mfa: true });
  tok.staff = await signAccessToken({ sub: t.users[0]!.id, tid: t.tenant.id, roles: ['STAFF'], aat: now });
  // Sealed things the export has to open: a SIN, a bank account, a document.
  expect((await call(tok.hr).put(`/api/users/${t.users[0]!.id}/pay-profile`, { sin: '130 692 544' })).status).toBeLessThan(300);
  expect((await call(tok.hr).post(`/api/users/${t.users[0]!.id}/documents`, { kind: 'MEDICAL_NOTE', title: 'Doctor’s note', fileName: 'note.pdf', data: `data:application/pdf;base64,${PDF.toString('base64')}` })).status).toBe(201);
  // An online sign-up, with the hash that recognizes it when it is sent again.
  const tenantId = t.tenant.id;
  const set = await owner.lessonClass.create({ data: { tenantId, facilityId: t.facility.id, positionId: t.position.id, name: 'Preschool 2', dayOfWeek: 6, daysOfWeek: [6], startMinute: 600, endMinute: 630, startsOn: new Date(), endsOn: new Date(), maxSwimmers: 6 } });
  await owner.lessonEnrollment.create({ data: { tenantId, classId: set.id, swimmerName: 'Léa Roy', source: 'ONLINE', signupKey: 'b'.repeat(64) } });
});
afterAll(async () => {
  await appDb.$disconnect();
  await owner.$disconnect();
});

describe('the organization’s full data export', () => {
  it('is for administrators only', async () => {
    expect((await call(tok.staff).get('/api/data-export')).status).toBe(403);
    const s = await call(tok.hr).get('/api/data-export');
    expect(s.status).toBe(200);
    expect(s.body.tables.find((x: { table: string }) => x.table === 'User').rows).toBe(3);
    expect(s.body.files).toBe(1);
  });

  it('contains every record, opened and readable, without sign-in secrets or the union hub', async () => {
    await approveExport(t.tenant.id, hrId);
    const r = await binary(call(tok.hr).get('/api/data-export/download'));
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('application/zip');
    expect(r.headers['cache-control']).toBe('no-store');
    const zip = unzipSync(new Uint8Array(r.body as Buffer));
    const names = Object.keys(zip);
    const text = (n: string) => strFromU8(zip[`flexcity-export/${n}`]!);
    const readme = JSON.parse(text('README.json'));
    expect(readme.organization).toBe(`City of ${SUB}`);
    expect(readme.requestedBy).toBe('Hana Admin');
    expect(readme.problems).toEqual([]);
    // Staff records, as spreadsheets and JSON.
    const users = text('csv/User.csv');
    // A byte-order mark, so Excel reads accents correctly (the text decoder strips it).
    expect([...zip['flexcity-export/csv/User.csv']!.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(users).toContain(`guard0@${SUB}.test`);
    expect(users).not.toContain('passwordHash');
    expect(users).not.toContain('scrypt$');
    // Sealed values opened: the full SIN and the original document, byte for byte.
    const profile = text('json/PayProfile.jsonl').trim().split('\n').map((l) => JSON.parse(l))[0];
    expect(profile.sin).toBe('130692544');
    expect(profile.sinCiphertext).toBeUndefined();
    const doc = text('json/EmployeeDocument.jsonl').trim().split('\n').map((l) => JSON.parse(l))[0];
    expect(doc.ciphertext).toBeUndefined();
    expect(Buffer.from(zip[`flexcity-export/${doc.file}`]!).equals(PDF)).toBe(true);
    // Never included.
    for (const secret of ['RefreshToken', 'AuthToken', 'Passkey', 'PlatformAudit', 'SupportSession']) expect(names.some((n) => n.includes(`/${secret}.`))).toBe(false);
    expect(names.some((n) => /union/i.test(n))).toBe(false);
    // The registration is there, not the hash of the address, name and birth date typed: a guess could be tested against it.
    const signUps = text('json/LessonEnrollment.jsonl').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(signUps.map((x) => x.swimmerName)).toEqual(['Léa Roy']);
    expect(signUps[0]).not.toHaveProperty('signupKey');
    for (const n of names) expect(strFromU8(zip[n]!), n).not.toMatch(/signupKey|b{64}/);
    // No column named like a secret or its hash, in any table (a PIN hash can be cracked offline).
    expect(users).not.toContain('kioskPinHash');
    expect(users).not.toContain('calendarTokenHash');
    for (const n of names.filter((x) => x.endsWith('.jsonl'))) {
      for (const line of text(n.replace('flexcity-export/', '')).trim().split('\n').filter(Boolean)) {
        for (const k of Object.keys(JSON.parse(line))) expect(k, `${n}: ${k}`).not.toMatch(/(Hash|Token|Secret)$/i);
      }
    }
    for (const n of names.filter((x) => x.endsWith('.csv'))) {
      const header = text(n.replace('flexcity-export/', '')).split(/\r?\n/)[0]!;
      for (const k of header.split(',')) expect(k, `${n}: ${k}`).not.toMatch(/(Hash|Token|Secret)"?$/i);
    }
    expect(await owner.auditLog.count({ where: { tenantId: t.tenant.id, action: 'data.export', actorId: hrId } })).toBe(1);
  });

  it('a stale sign-in is asked to confirm first', async () => {
    const old = await signAccessToken({ sub: hrId, tid: t.tenant.id, roles: ['HR_ADMIN'], aat: Math.floor(Date.now() / 1000) - 3 * 3600, mfa: true });
    expect((await call(old).get('/api/data-export/download')).body.code).toBe('STEP_UP_REQUIRED');
  });
});

describe('the export can’t take an API process down (SEC-18)', () => {
  it('runs one at a time per organization: a second download meanwhile is told to wait', async () => {
    // Another process is part-way through this organization's export (it holds the lock).
    await owner.$transaction(async (x) => {
      await x.$queryRaw`SELECT 1 AS held FROM pg_advisory_xact_lock(hashtext('city-export'), hashtext(${t.tenant.id}))`;
      const busy = await call(tok.hr).get('/api/data-export/download');
      expect([busy.status, busy.body.code]).toEqual([409, 'EXPORT_RUNNING']);
    }, { timeout: 20_000 });
    // Once it ends, the next one goes ahead.
    expect((await binary(call(tok.hr).get('/api/data-export/download'))).status).toBe(200);
  });

  it('reads documents a page at a time, and every one still arrives whole', async () => {
    for (let i = 0; i < 25; i++) {
      const r = await call(tok.hr).post(`/api/users/${t.users[1]!.id}/documents`, { kind: 'OTHER', title: `Page test ${i}`, fileName: `p${i}.pdf`, data: `data:application/pdf;base64,${PDF.toString('base64')}` });
      expect(r.status).toBe(201);
    }
    const r = await binary(call(tok.hr).get('/api/data-export/download'));
    expect(r.status).toBe(200);
    const zip = unzipSync(new Uint8Array(r.body as Buffer));
    const docs = Object.keys(zip).filter((k) => k.startsWith('flexcity-export/files/documents/'));
    expect(docs.length).toBe(26);
    for (const d of docs) expect(Buffer.from(zip[d]!).equals(PDF)).toBe(true);
    expect(JSON.parse(strFromU8(zip['flexcity-export/README.json']!)).problems).toEqual([]);
  });

  // Review of #150.
  it('holds the lock on a connection that is idle, not idle in a transaction (which Postgres ends after 3 minutes)', async () => {
    const states = await oneExportAtATime(t.tenant.id, async () =>
      owner.$queryRaw<Array<{ state: string }>>`
        SELECT a.state FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
         WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 2
           AND l.classid::bigint = (hashtext('city-export')::bigint & 4294967295)
           AND l.objid::bigint = (hashtext(${t.tenant.id})::bigint & 4294967295)`,
    );
    expect(states.map((x) => x.state)).toEqual(['idle']);
    // Released afterwards: another process can take it.
    const [free] = await owner.$queryRaw<Array<{ ok: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext('city-export'), hashtext(${t.tenant.id})) AS ok`;
    expect(free?.ok).toBe(true);
  });

  it('a reader that stops reading is cut off, and its export slot is free again', async () => {
    const stuck = () => Object.assign(new EventEmitter(), { destroyed: false, writableNeedDrain: true, writableFinished: false, destroy(this: { destroyed: boolean; emit: (e: string) => void }) { this.destroyed = true; this.emit('close'); } });
    const a = stuck();
    const b = stuck();
    // Both of this process's slots are taken by downloads that never read.
    const runs = [a, b].map((res, i) =>
      oneExportAtATime(i ? t.tenant.id : randomUUID(), () => pacedDownload(res as never, { stallMs: 200, maxMs: 60_000 }).drained()),
    );
    // Both settle (one handler each, at once: the second can reject before the first is looked at).
    const settled = await Promise.allSettled(runs);
    expect(settled.map((x) => (x.status === 'rejected' ? (x.reason as Error).constructor : x.status))).toEqual([ExportClosed, ExportClosed]);
    expect([a.destroyed, b.destroyed]).toEqual([true, true]);
    expect(await oneExportAtATime(t.tenant.id, async () => 'next')).toBe('next');
  });

  it('a closed download stops inside the documents, not after reading every one of them', async () => {
    let closed = false;
    let after = 0;
    const write = (chunk: Uint8Array) => {
      if (Buffer.from(chunk).includes('files/documents/')) closed = true;
    };
    const drained = async () => {
      if (!closed) return;
      after++;
      throw new ExportClosed();
    };
    await expect(writeCityExport(t.tenant.id, { userId: hrId, name: 'HR' }, write, drained)).rejects.toBeInstanceOf(ExportClosed);
    expect(after).toBe(1);
  });
});

describe('after offboarding', () => {
  const closeWith = async (exportUntil: Date | null) => {
    await owner.tenant.update({ where: { id: t.tenant.id }, data: { disabledAt: new Date(), disabledReason: 'Contract ended', offboardedAt: new Date(), deleteAfter: new Date(Date.now() + 30 * 86_400_000), exportUntil } });
    forgetTenantLookup();
    forgetFeatures(t.tenant.id);
  };
  const login = (email: string, password: string) => request(server).post('/api/auth/login').set('x-tenant-subdomain', SUB).send({ email, password });

  it('administrators can sign in only to download the data; everyone else is shut out', async () => {
    await closeWith(new Date(Date.now() + 30 * 86_400_000));
    const pub = await request(server).get('/api/public/tenant').set('x-tenant-subdomain', SUB);
    expect(pub.body.closed.exportUntil).toBeTruthy();
    expect((await login(`guard0@${SUB}.test`, 'staff password 1')).body.code).toBe('ORG_DISABLED');
    const hr = await login(`hr@${SUB}.test`, 'hr password 12');
    expect(hr.status).toBe(200);
    const token = hr.body.accessToken as string;
    const me = await call(token).get('/api/me');
    expect(me.body.closed.exportUntil).toBeTruthy();
    expect((await call(token).get('/api/data-export')).status).toBe(200);
    expect((await call(token).get('/api/shifts?from=2026-01-01&to=2026-01-08')).body.code).toBe('ORG_DISABLED');
    expect((await call(token).get('/api/users')).body.code).toBe('ORG_DISABLED');
    // A staff session from before the closing stops at once.
    expect((await call(tok.staff).get('/api/me')).body.code).toBe('ORG_DISABLED');
  });

  it('once the export window ends, nothing opens', async () => {
    await closeWith(new Date(Date.now() - 1000));
    expect((await login(`hr@${SUB}.test`, 'hr password 12')).body.code).toBe('ORG_DISABLED');
    expect((await call(tok.hr).get('/api/data-export')).body.code).toBe('ORG_DISABLED');
  });
});
