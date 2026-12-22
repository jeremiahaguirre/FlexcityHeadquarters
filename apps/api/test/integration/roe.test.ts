import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { signAccessToken } from '../../src/auth/tokens.js';
import { app as appDb, owner, seedTenant } from './fixtures.js';

process.env.LOCAL_KEK_BASE64 ||= randomBytes(32).toString('base64');

/**
 * Which pay periods a Record of Employment lists. The runs are written straight to the database, on
 * fixed dates in the past: the figures don't depend on the day the record is made.
 */
const server = createApp();
const SUB = 'roecity';
let t: Awaited<ReturnType<typeof seedTenant>>;
let hr = '';
let person = '';
const as = () => ({
  figures: () => request(server).get(`/api/payroll/roe/${person}`).set('x-tenant-subdomain', SUB).auth(hr, { type: 'bearer' }).then((r) => r.body as Figures),
  file: (b: object = {}) => request(server).post(`/api/payroll/roe/${person}/xml`).set('x-tenant-subdomain', SUB).auth(hr, { type: 'bearer' }).send({ reason: 'A', recall: 'U', ...b }).buffer(true).parse((res, cb) => {
    let s = '';
    res.on('data', (c: Buffer) => (s += c.toString()));
    res.on('end', () => cb(null, s));
  }),
});
type Figures = { periods: Array<{ periodStart: string; periodEnd: string; insurableEarnings: number; hours: number }>; totalInsurableHours: number; totalInsurableEarnings: number; firstDay: string; lastPaidDay: string };
const plus = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);
const amounts = (xml: string) => [...xml.matchAll(/<PP nbr="(\d+)"><AMT>([\d.]+)<\/AMT><\/PP>/g)].map((m) => [Number(m[1]), Number(m[2])]);
const tag = (xml: string, name: string) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1];

/** An approved run; `pay` is what the person got in it (null: the run didn't pay them). */
async function run(periodStart: string, weeks: number, pay: { hours: number; insurable: number } | null, more: { kind?: string; departmentId?: string; status?: 'DRAFT' | 'APPROVED' } = {}) {
  const payDate = new Date(plus(periodStart, weeks * 7 + 5));
  const r = await owner.payRun.create({ data: { tenantId: t.tenant.id, periodStart: new Date(periodStart), periodEnd: new Date(plus(periodStart, weeks * 7 - 1)), payDate, periodsPerYear: 26, status: 'APPROVED', preparedById: t.users[1]!.id, ...more } });
  if (!pay) return;
  const zero = { totalDeductions: 0, net: pay.insurable, employerCpp: 0, employerEi: 0, ytd: {} };
  await owner.payStatement.create({ data: { tenantId: t.tenant.id, payRunId: r.id, userId: person, province: 'BC', year: payDate.getUTCFullYear(), payDate, hours: pay.hours, gross: pay.insurable, earnings: pay.hours ? [{ code: 'REGULAR', hours: pay.hours, rate: 25, amount: pay.insurable }] : [], deductions: { insurable: pay.insurable }, ...zero } });
}

beforeAll(async () => {
  t = await seedTenant(SUB, 2);
  person = t.users[0]!.id;
  const id = (await owner.user.create({ data: { tenantId: t.tenant.id, roles: ['HR_ADMIN'], employmentStatus: 'FULL_TIME', firstName: 'hr', lastName: 'X', email: `hr@${SUB}.test` } })).id;
  hr = await signAccessToken({ sub: id, tid: t.tenant.id, roles: ['HR_ADMIN'], aat: Math.floor(Date.now() / 1000), mfa: true });
  const put = (p: string, b: object) => request(server).put(p).set('x-tenant-subdomain', SUB).auth(hr, { type: 'bearer' }).send(b);
  const address = { line1: '1 Civic Plaza', city: 'Kelowna', province: 'BC', postalCode: 'V1Y 2B2' };
  expect((await put('/api/payroll/settings', { businessNumber: '123456789RP0001', filingContact: { name: 'Pat Payroll', phone: '(250) 555-0100', email: 'pay@roecity.test' }, employerMailing: address })).status).toBe(200);
  expect((await put(`/api/users/${person}/pay-profile`, { sin: '130 692 544', mailingAddress: address })).status).toBeLessThan(300);
});
beforeEach(async () => {
  await owner.payStatement.deleteMany({ where: { tenantId: t.tenant.id } });
  await owner.payRun.deleteMany({ where: { tenantId: t.tenant.id } });
  await owner.offboarding.deleteMany({ where: { tenantId: t.tenant.id } });
  await owner.user.update({ where: { id: person }, data: { hireDate: new Date('2020-01-06') } });
});
afterAll(async () => {
  await appDb.$disconnect();
  await owner.$disconnect();
});

describe('the pay periods on a Record of Employment', () => {
  it('go back 53 weeks from the final one, however late the record is made: 27 of two weeks', async () => {
    // 30 periods from January 2, 2023; the last one ends on February 25, 2024.
    for (let i = 0; i < 30; i++) await run(plus('2023-01-02', i * 14), 2, { hours: 10, insurable: 100 + i });
    const f = await as().figures();
    expect(f.periods).toHaveLength(27);
    expect([f.lastPaidDay, f.firstDay]).toEqual(['2024-02-25', '2023-02-13']);
    expect(f.totalInsurableHours).toBe(270);
    const file = await as().file();
    expect(file.status).toBe(200);
    expect(amounts(file.body)).toEqual(Array.from({ length: 27 }, (_, i) => [i + 1, 129 - i]));
    expect([tag(file.body, 'B6'), tag(file.body, 'B11'), tag(file.body, 'B12')]).toEqual(['B', '2024-02-25', '2024-02-25']);
  });

  it('are 53 for weekly pay', async () => {
    for (let i = 0; i < 55; i++) await run(plus('2023-01-02', i * 7), 1, { hours: 10, insurable: 100 });
    expect((await as().figures()).periods).toHaveLength(53);
  });

  it('include, as 0.00, those their payroll was run for without them, but never one no run covers', async () => {
    await run('2024-01-01', 2, { hours: 40, insurable: 1000 });
    await run('2024-01-15', 2, null);
    // Nothing was run for January 29 to February 11, and February 12's run is still a draft.
    await run('2024-02-12', 2, null, { status: 'DRAFT' });
    await run('2024-02-26', 2, { hours: 30, insurable: 750 });
    const f = await as().figures();
    expect(f.periods.map((p) => [p.periodStart, p.insurableEarnings, p.hours])).toEqual([['2024-02-26', 750, 30], ['2024-01-15', 0, 0], ['2024-01-01', 1000, 40]]);
    expect(amounts((await as().file()).body)).toEqual([[1, 750], [2, 0], [3, 1000]]);
  });

  it('leave out another department’s runs', async () => {
    const [aquatics, roads] = await Promise.all(['Aquatics', 'Roads'].map((name) => owner.department.create({ data: { tenantId: t.tenant.id, name } })));
    await run('2024-01-01', 2, { hours: 40, insurable: 1000 }, { departmentId: aquatics!.id });
    await run('2024-01-15', 2, null, { departmentId: aquatics!.id });
    await run('2024-01-29', 2, null, { departmentId: roads!.id });
    await run('2024-02-12', 2, { hours: 20, insurable: 500 }, { departmentId: aquatics!.id });
    expect((await as().figures()).periods.map((p) => p.periodStart)).toEqual(['2024-02-12', '2024-01-15', '2024-01-01']);
  });

  it('are each listed once, with every run that paid the person for them', async () => {
    await run('2024-01-01', 2, { hours: 40, insurable: 1000 });
    await run('2024-01-15', 2, { hours: 40, insurable: 1000 });
    await run('2024-01-15', 2, { hours: 8, insurable: 200 });
    await run('2024-01-22', 1, { hours: 0, insurable: 300 }, { kind: 'OFF_CYCLE' });
    const f = await as().figures();
    expect(f.periods.map((p) => [p.periodStart, p.insurableEarnings, p.hours])).toEqual([['2024-01-15', 1500, 48], ['2024-01-01', 1000, 40]]);
    expect([f.totalInsurableEarnings, f.totalInsurableHours]).toEqual([2500, 88]);
  });

  it('end with the one that holds the last day paid; a payout after it counts there, pay for work after a return doesn’t', async () => {
    await run('2024-01-01', 2, { hours: 40, insurable: 1000 });
    await run('2024-01-15', 2, { hours: 30, insurable: 750 });
    await run('2024-01-29', 2, { hours: 0, insurable: 400 }); // vacation pay
    await run('2024-05-06', 2, { hours: 60, insurable: 1500 }); // back for the summer
    const file = await as().file({ lastDay: '2024-01-24' });
    expect(amounts(file.body)).toEqual([[1, 1150], [2, 1000]]);
    expect([tag(file.body, 'B11'), tag(file.body, 'B12'), tag(file.body, 'B15A')]).toEqual(['2024-01-24', '2024-01-28', '70']);
  });

  it('leave out pay from before the hire date, and a departure from before it', async () => {
    await run('2023-06-05', 2, { hours: 40, insurable: 900 });
    await run('2024-06-03', 2, { hours: 40, insurable: 1000 });
    await owner.offboarding.create({ data: { tenantId: t.tenant.id, userId: person, lastDay: new Date('2023-06-16'), reason: 'END_OF_SEASON', checklist: [], createdById: t.users[1]!.id } });
    await owner.user.update({ where: { id: person }, data: { hireDate: new Date('2024-06-03') } });
    const file = await as().file();
    expect(amounts(file.body)).toEqual([[1, 1000]]);
    expect(tag(file.body, 'B11')).toBe('2024-06-16');
  });

  it('must hold the last day: no file until that pay run is approved', async () => {
    await run('2024-01-01', 2, { hours: 40, insurable: 1000 });
    const refused = await as().file({ lastDay: '2024-01-17' });
    expect([refused.status, JSON.parse(refused.body as string).code]).toEqual([400, 'ROE_FINAL_PAY_MISSING']);
    // Their last run may be one that doesn't pay them.
    await run('2024-01-15', 2, null);
    expect(amounts((await as().file({ lastDay: '2024-01-17' })).body)).toEqual([[1, 0], [2, 1000]]);
  });
});
