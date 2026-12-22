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
type Figures = { periods: Array<{ periodStart: string; periodEnd: string; insurableEarnings: number; hours: number }>; totalInsurableHours: number; totalInsurableEarnings: number; firstDay: string; lastPaidDay: string; problem: string | null; lengthChanged: boolean; earlierUnknown: boolean };
const plus = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);
const amounts = (xml: string) => [...xml.matchAll(/<PP nbr="(\d+)"><AMT>([\d.]+)<\/AMT><\/PP>/g)].map((m) => [Number(m[1]), Number(m[2])]);
const tag = (xml: string, name: string) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1];

/** Why the file is refused; null when it's made. */
async function code(body: object = {}): Promise<string | null> {
  const r = await as().file(body);
  return r.status === 200 ? null : (JSON.parse(r.body as string) as { code: string }).code;
}

/** An approved run; `pay` is what the person got in it (null: the run didn't pay them). */
async function run(periodStart: string, weeks: number, pay: { hours: number; insurable: number } | null, { code = 'REGULAR', paidIn, ...more }: { paidIn?: string; kind?: string; departmentId?: string; status?: 'DRAFT' | 'APPROVED'; code?: string } = {}) {
  const payDate = new Date(plus(periodStart, weeks * 7 + 5));
  const r = await owner.payRun.create({ data: { tenantId: t.tenant.id, periodStart: new Date(periodStart), periodEnd: new Date(plus(periodStart, weeks * 7 - 1)), payDate, periodsPerYear: 26, status: 'APPROVED', preparedById: t.users[1]!.id, ...more } });
  if (!pay) return;
  const zero = { totalDeductions: 0, net: pay.insurable, employerCpp: 0, employerEi: 0, ytd: {} };
  await owner.payStatement.create({ data: { tenantId: t.tenant.id, payRunId: r.id, userId: person, departmentId: paidIn, province: 'BC', year: payDate.getUTCFullYear(), payDate, hours: pay.hours, gross: pay.insurable, earnings: pay.hours ? [{ code, hours: pay.hours, rate: 25, amount: pay.insurable }] : [], deductions: { insurable: pay.insurable }, ...zero } });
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

  it('follow one another: one without pay is listed as 0.00, whether or not a run was made for it', async () => {
    await run('2024-01-01', 2, { hours: 40, insurable: 1000 });
    await run('2024-01-15', 2, null);
    // Nobody was paid for January 29 to February 25: no run was made.
    await run('2024-02-26', 2, { hours: 30, insurable: 750 });
    const f = await as().figures();
    expect(f.periods.map((p) => [p.periodStart, p.insurableEarnings, p.hours])).toEqual([['2024-02-26', 750, 30], ['2024-02-12', 0, 0], ['2024-01-29', 0, 0], ['2024-01-15', 0, 0], ['2024-01-01', 1000, 40]]);
    expect(amounts((await as().file()).body)).toEqual([[1, 750], [2, 0], [3, 0], [4, 0], [5, 1000]]);
  });

  it('before the first paid one: from the hire date, and only where their own payroll was run', async () => {
    const [aquatics, roads] = await Promise.all(['Aquatics', 'Roads'].map((name) => owner.department.create({ data: { tenantId: t.tenant.id, name } })));
    await run('2023-12-18', 2, null, { departmentId: aquatics!.id });
    await run('2024-01-01', 2, null, { departmentId: roads!.id });
    await run('2024-01-15', 2, null, { departmentId: aquatics!.id });
    await run('2024-01-29', 2, null, { departmentId: aquatics!.id });
    await run('2024-02-12', 2, { hours: 20, insurable: 500 }, { departmentId: aquatics!.id });
    const starts = async () => (await as().figures()).periods.map((p) => p.periodStart);
    expect(await starts()).toEqual(['2024-02-12', '2024-01-29', '2024-01-15']);
    await owner.user.update({ where: { id: person }, data: { hireDate: new Date('2024-02-01') } });
    expect(await starts()).toEqual(['2024-02-12', '2024-01-29']);
    // Without a hire date, nothing from before the first pay, and block 10 is that period's first day.
    await owner.user.update({ where: { id: person }, data: { hireDate: null } });
    expect(await starts()).toEqual(['2024-02-12']);
    expect(tag((await as().file()).body, 'B10')).toBe('2024-02-12');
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
    await run('2024-05-20', 1, { hours: 0, insurable: 900 }, { kind: 'OFF_CYCLE' }); // a bonus for the summer's work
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

  it('count from a return to work: an old departure is dropped, with or without a new hire date', async () => {
    await run('2023-07-03', 2, { hours: 40, insurable: 900 });
    await run('2024-06-03', 2, { hours: 40, insurable: 1000 });
    await run('2024-06-17', 2, { hours: 40, insurable: 1000 });
    const off = await owner.offboarding.create({ data: { tenantId: t.tenant.id, userId: person, lastDay: new Date('2023-07-14'), reason: 'END_OF_SEASON', checklist: [], createdById: t.users[1]!.id } });
    for (const completedAt of [null, new Date('2023-08-01')]) {
      await owner.offboarding.update({ where: { id: off.id }, data: { completedAt } });
      const f = await as().figures();
      expect([f.lastPaidDay, f.totalInsurableHours]).toEqual(['2024-06-30', 120]);
      expect(tag((await as().file()).body, 'B11')).toBe('2024-06-30');
    }
  });

  it('of an earlier job can still be filed after a new hire date, before or after new pay', async () => {
    await run('2023-06-05', 2, { hours: 40, insurable: 900 });
    await run('2023-06-19', 2, { hours: 30, insurable: 700 });
    await owner.user.update({ where: { id: person }, data: { hireDate: new Date('2024-06-03') } });
    const old = async () => {
      const file = (await as().file({ lastDay: '2023-06-28' })).body as string;
      return [amounts(file), tag(file, 'B10'), tag(file, 'B12')];
    };
    const expected = [[[1, 700], [2, 900]], '2023-06-05', '2023-07-02'];
    expect(await old()).toEqual(expected);
    await run('2024-06-03', 2, { hours: 40, insurable: 1000 });
    expect(await old()).toEqual(expected);
  });

  it('aren’t filed while some of their pay waits for approval, on the screen or in the file', async () => {
    const [a, b] = await Promise.all(['Arenas', 'Pools'].map((name) => owner.department.create({ data: { tenantId: t.tenant.id, name } })));
    await run('2024-01-01', 2, { hours: 40, insurable: 1000 }, { departmentId: a!.id });
    await run('2024-01-15', 2, null, { departmentId: a!.id });
    await run('2024-01-15', 2, { hours: 35, insurable: 875 }, { departmentId: b!.id, status: 'DRAFT' });
    const refused = await as().file({ lastDay: '2024-01-26' });
    expect([refused.status, JSON.parse(refused.body as string).code]).toEqual([400, 'ROE_PAY_WAITING']);
    expect((await as().figures()).problem).toBe('ROE_PAY_WAITING');
    // A voided run doesn't count, and pay waiting after the last day isn't this record's.
    await owner.payRun.updateMany({ where: { tenantId: t.tenant.id, status: 'DRAFT' }, data: { status: 'VOID' } });
    await run('2024-01-29', 2, { hours: 10, insurable: 250 }, { status: 'DRAFT' });
    expect(amounts((await as().file({ lastDay: '2024-01-26' })).body)).toEqual([[1, 0], [2, 1000]]);
  });

  it('are of one length: after a change from two weeks to one, the record starts at the change', async () => {
    await run('2024-01-01', 2, { hours: 40, insurable: 1000 });
    await run('2024-01-15', 2, { hours: 40, insurable: 1000 });
    await run('2024-01-29', 1, { hours: 20, insurable: 500 });
    await run('2024-02-05', 1, { hours: 20, insurable: 510 });
    expect((await as().figures()).lengthChanged).toBe(true);
    const file = (await as().file()).body as string;
    expect([amounts(file), tag(file, 'B6'), tag(file, 'B10')]).toEqual([[[1, 510], [2, 500]], 'W', '2024-01-29']);
    // The record up to the change.
    const before = (await as().file({ lastDay: '2024-01-28' })).body as string;
    expect([amounts(before), tag(before, 'B6'), tag(before, 'B10')]).toEqual([[[1, 1000], [2, 1000]], 'B', '2020-01-06']);
  });

  it.each([
    ['of two lengths at once', '2024-01-08', 1],
    ['two weeks apart by one', '2024-01-08', 2],
  ])('that overlap (%s) are left to a person', async (_, start, weeks) => {
    await run('2024-01-01', 2, { hours: 40, insurable: 1000 });
    await run(start, weeks, { hours: 8, insurable: 200 });
    const refused = await as().file();
    expect([refused.status, JSON.parse(refused.body as string).code]).toEqual([400, 'ROE_PERIODS_IRREGULAR']);
  });

  it.each([['blank', {}], ['typed', { lastDay: '2024-01-26' }]])('leave approved after someone left isn’t a return, and isn’t dropped: made by hand (last day %s)', async (_, body) => {
    await run('2024-01-01', 2, { hours: 40, insurable: 1000 });
    await run('2024-01-15', 2, { hours: 40, insurable: 1000 });
    await owner.offboarding.create({ data: { tenantId: t.tenant.id, userId: person, lastDay: new Date('2024-01-26'), reason: 'END_OF_SEASON', checklist: [], createdById: t.users[1]!.id, completedAt: new Date('2024-01-27') } });
    await owner.user.update({ where: { id: person }, data: { status: 'TERMINATED' } });
    try {
      expect(tag((await as().file(body)).body, 'B11')).toBe('2024-01-26');
      await run('2024-01-29', 2, { hours: 8, insurable: 212 }, { code: 'LEAVE_PAY' });
      expect(await as().figures()).toMatchObject({ lastPaidDay: '2024-01-28', problem: 'ROE_PAY_UNMATCHED' });
      expect(await code(body)).toBe('ROE_PAY_UNMATCHED');
    } finally {
      await owner.user.update({ where: { id: person }, data: { status: 'ACTIVE' } });
    }
  });

  it('a completed departure is dropped once the person is active again, before any new pay', async () => {
    await run('2024-01-01', 2, { hours: 40, insurable: 1000 });
    await run('2024-01-15', 2, { hours: 40, insurable: 1000 });
    const off = await owner.offboarding.create({ data: { tenantId: t.tenant.id, userId: person, lastDay: new Date('2024-01-12'), reason: 'END_OF_SEASON', checklist: [], createdById: t.users[1]!.id } });
    await owner.payStatement.deleteMany({ where: { tenantId: t.tenant.id, payRun: { periodStart: new Date('2024-01-15') } } });
    expect(tag((await as().file()).body, 'B11')).toBe('2024-01-12');
    await owner.offboarding.update({ where: { id: off.id }, data: { completedAt: new Date('2024-01-13') } });
    expect(tag((await as().file()).body, 'B11')).toBe('2024-01-14');
  });

  it.each([['no hire date', null], ['a hire date', '2024-01-01']])('go back to a first payment made off-cycle, before the first regular run that paid them (%s)', async (_, hireDate) => {
    await owner.user.update({ where: { id: person }, data: { hireDate: hireDate && new Date(hireDate) } });
    await run('2024-01-01', 2, { hours: 32, insurable: 800 }, { kind: 'OFF_CYCLE' });
    await run('2024-01-29', 2, { hours: 40, insurable: 1000 });
    const file = await as().file();
    expect([amounts(file.body), tag(file.body, 'B10'), tag(file.body, 'B15A')]).toEqual([[[1, 1000], [2, 0], [3, 800]], '2024-01-01', '72']);
  });

  it('aren’t filed while the oldest of them waits, or a payout after the last day does', async () => {
    const first = { hours: 40, insurable: 1000 };
    await run('2024-01-01', 2, first, { status: 'DRAFT' });
    await run('2024-01-15', 2, first);
    await run('2024-01-29', 2, first);
    expect([await code(), await code({ lastDay: '2024-02-09' })]).toEqual(['ROE_PAY_WAITING', 'ROE_PAY_WAITING']);
    await owner.payRun.updateMany({ where: { tenantId: t.tenant.id, status: 'DRAFT' }, data: { status: 'APPROVED' } });
    expect(await code({ lastDay: '2024-02-09' })).toBeNull();
    await run('2024-02-12', 2, { hours: 0, insurable: 600 }, { kind: 'OFF_CYCLE', status: 'DRAFT' });
    expect(await code({ lastDay: '2024-02-09' })).toBe('ROE_PAY_WAITING');
    await owner.payRun.updateMany({ where: { tenantId: t.tenant.id, status: 'DRAFT' }, data: { status: 'APPROVED' } });
    expect(amounts((await as().file({ lastDay: '2024-02-09' })).body)).toEqual([[1, 1600], [2, 1000], [3, 1000]]);
  });

  it('a return whose first run still waits, or a later hire date, ends what counts as a payout', async () => {
    await run('2024-01-01', 2, { hours: 40, insurable: 1000 });
    await run('2024-06-03', 2, { hours: 40, insurable: 1000 }, { status: 'DRAFT' });
    await run('2024-06-17', 2, { hours: 0, insurable: 900 }, { kind: 'OFF_CYCLE' });
    expect(amounts((await as().file({ lastDay: '2024-01-12' })).body)).toEqual([[1, 1000]]);
    await owner.payRun.updateMany({ where: { tenantId: t.tenant.id, status: 'DRAFT' }, data: { status: 'VOID' } });
    expect(amounts((await as().file({ lastDay: '2024-01-12' })).body)).toEqual([[1, 1900]]);
    await owner.user.update({ where: { id: person }, data: { hireDate: new Date('2024-06-03') } });
    expect(amounts((await as().file({ lastDay: '2024-01-12' })).body)).toEqual([[1, 1000]]);
  });

  it('after a change of length: the empty ones of the new length are listed, block 10 is the oldest listed, and pay in between is never lost', async () => {
    await run('2024-01-01', 2, { hours: 40, insurable: 1000 });
    for (const d of ['2024-01-15', '2024-01-22']) await run(d, 1, null);
    await run('2024-01-29', 1, { hours: 20, insurable: 500 });
    let file = (await as().file()).body as string;
    expect([amounts(file), tag(file, 'B10')]).toEqual([[[1, 500], [2, 0], [3, 0]], '2024-01-15']);
    // Paid off-cycle in between: in this record, and never without a word in the one before it.
    await run('2024-01-22', 1, { hours: 0, insurable: 111 }, { kind: 'OFF_CYCLE' });
    file = (await as().file()).body as string;
    expect(amounts(file)).toEqual([[1, 500], [2, 111], [3, 0]]);
    expect(await code({ lastDay: '2024-01-12' })).toBe('ROE_PAY_UNMATCHED');
    // No run of the new length until much later: the app can't say when the change was, so the record starts with the pay.
    await owner.payStatement.deleteMany({ where: { tenantId: t.tenant.id, payRun: { periodStart: { gt: new Date('2024-01-14') } } } });
    await run('2024-05-06', 1, { hours: 20, insurable: 520 });
    file = (await as().file()).body as string;
    expect([amounts(file), tag(file, 'B10')]).toEqual([[[1, 520]], '2024-05-06']);
  });

  it('that overlap are refused also when the last day is before the second one starts, and so are three weeks', async () => {
    await run('2024-01-01', 2, { hours: 40, insurable: 1000 });
    await run('2024-01-08', 2, { hours: 30, insurable: 700 });
    expect(await code({ lastDay: '2024-01-06' })).toBe('ROE_PERIODS_IRREGULAR');
    await owner.payRun.deleteMany({ where: { tenantId: t.tenant.id } });
    await run('2024-01-01', 3, { hours: 40, insurable: 1000 });
    expect(await code()).toBe('ROE_PERIODS_IRREGULAR');
  });

  it('and leave out pay from before the hire date only when a departure is recorded in between', async () => {
    for (const d of ['2024-01-01', '2024-01-15', '2024-01-29', '2024-02-12']) await run(d, 2, { hours: 40, insurable: 1000 });
    await owner.user.update({ where: { id: person }, data: { hireDate: new Date('2024-01-29') } });
    expect([await code(), await code({ lastDay: '2024-02-23' }), (await as().figures()).problem]).toEqual(['ROE_HIRE_DATE', 'ROE_HIRE_DATE', 'ROE_HIRE_DATE']);
    const off = await owner.offboarding.create({ data: { tenantId: t.tenant.id, userId: person, lastDay: new Date('2024-01-12'), reason: 'END_OF_SEASON', checklist: [], createdById: t.users[1]!.id, completedAt: new Date('2024-01-13') } });
    expect(await code()).toBe('ROE_HIRE_DATE'); // paid for work after that departure
    await owner.offboarding.update({ where: { id: off.id }, data: { lastDay: new Date('2024-01-26') } });
    expect(amounts((await as().file()).body)).toEqual([[1, 1000], [2, 1000]]);
  });

  it('don’t take an old departure for the reason when they were on the payroll long after it', async () => {
    const leftOn = (d: string) => owner.offboarding.create({ data: { tenantId: t.tenant.id, userId: person, lastDay: new Date(d), reason: 'END_OF_SEASON', checklist: [], createdById: t.users[1]!.id, completedAt: new Date(d) } });
    await leftOn('2019-08-30');
    for (let i = 0; i < 5; i++) await run(plus('2024-01-01', i * 14), 2, { hours: 40, insurable: 1000 }, { code: 'LEAVE_PAY' });
    await run('2024-03-11', 2, { hours: 40, insurable: 1000 });
    await owner.user.update({ where: { id: person }, data: { hireDate: new Date('2024-03-11') } });
    expect(await code()).toBe('ROE_HIRE_DATE');
    // Leave paid in the regular runs just after someone left is still the earlier job's.
    await leftOn('2024-02-02');
    expect(amounts((await as().file()).body)).toEqual([[1, 1000]]);
  });

  it('take a departure for the reason when only retro pay went through a regular run long after it', async () => {
    await run('2023-08-21', 2, { hours: 40, insurable: 900 });
    await run('2023-12-18', 2, { hours: 0, insurable: 300 });
    await run('2024-05-06', 2, { hours: 40, insurable: 1000 });
    await owner.user.update({ where: { id: person }, data: { hireDate: new Date('2024-05-06') } });
    expect(await code()).toBe('ROE_HIRE_DATE');
    await owner.offboarding.create({ data: { tenantId: t.tenant.id, userId: person, lastDay: new Date('2023-09-01'), reason: 'END_OF_SEASON', checklist: [], createdById: t.users[1]!.id, completedAt: new Date('2023-09-02') } });
    expect(amounts((await as().file()).body)).toEqual([[1, 1000]]);
  });

  it('put a payment dated across a new hire date on one record only', async () => {
    await owner.offboarding.create({ data: { tenantId: t.tenant.id, userId: person, lastDay: new Date('2024-01-12'), reason: 'END_OF_SEASON', checklist: [], createdById: t.users[1]!.id, completedAt: new Date('2024-01-13') } });
    await owner.user.update({ where: { id: person }, data: { hireDate: new Date('2024-06-03') } });
    await run('2024-01-01', 2, { hours: 40, insurable: 1000 });
    await run('2024-05-30', 1, { hours: 0, insurable: 100 }, { kind: 'OFF_CYCLE' });
    await run('2024-06-03', 2, { hours: 40, insurable: 1000 });
    expect(amounts((await as().file()).body)).toEqual([[1, 1100]]);
    expect(amounts((await as().file({ lastDay: '2024-01-12' })).body)).toEqual([[1, 1000]]);
    // The same in a regular run that holds only a payout, before their first shift.
    await owner.payRun.deleteMany({ where: { tenantId: t.tenant.id, periodStart: { gte: new Date('2024-05-30') } } });
    await owner.user.update({ where: { id: person }, data: { hireDate: new Date('2024-06-14') } });
    await run('2024-06-03', 2, { hours: 0, insurable: 100 });
    await run('2024-06-17', 2, { hours: 40, insurable: 1000 });
    expect(amounts((await as().file()).body)).toEqual([[1, 1000], [2, 100]]);
    expect(amounts((await as().file({ lastDay: '2024-01-12' })).body)).toEqual([[1, 1000]]);
  });

  it('put a payout made just before a rehire on the earlier job’s record, though the first new pay period had begun', async () => {
    await owner.offboarding.create({ data: { tenantId: t.tenant.id, userId: person, lastDay: new Date('2024-01-12'), reason: 'END_OF_SEASON', checklist: [], createdById: t.users[1]!.id, completedAt: new Date('2024-01-13') } });
    await owner.user.update({ where: { id: person }, data: { hireDate: new Date('2024-02-08') } });
    await run('2024-01-01', 2, { hours: 40, insurable: 1000 });
    await run('2024-01-29', 1, { hours: 0, insurable: 100 }, { kind: 'OFF_CYCLE' });
    await run('2024-01-29', 2, { hours: 10, insurable: 500 });
    await run('2024-02-12', 2, { hours: 40, insurable: 900 });
    expect(amounts((await as().file({ lastDay: '2024-01-12' })).body)).toEqual([[1, 1100]]);
    expect(amounts((await as().file()).body)).toEqual([[1, 900], [2, 500]]);
  });

  it('don’t leave out hours paid between the last day and a rehire, unless another departure explains them', async () => {
    const leftOn = (d: string) => owner.offboarding.create({ data: { tenantId: t.tenant.id, userId: person, lastDay: new Date(d), reason: 'END_OF_SEASON', checklist: [], createdById: t.users[1]!.id, completedAt: new Date(d) } });
    await leftOn('2024-01-12');
    await owner.user.update({ where: { id: person }, data: { hireDate: new Date('2024-06-03') } });
    await run('2024-01-01', 2, { hours: 40, insurable: 1000 });
    await run('2024-01-15', 2, { hours: 5, insurable: 125 }); // approved late
    await run('2024-01-29', 1, { hours: 0, insurable: 100 }, { kind: 'OFF_CYCLE' });
    await run('2024-06-03', 2, { hours: 40, insurable: 1000 });
    expect(await code({ lastDay: '2024-01-12' })).toBe('ROE_HIRE_DATE');
    // They came back for those two weeks and left again: that pay has its own record.
    await leftOn('2024-01-26');
    expect(amounts((await as().file({ lastDay: '2024-01-12' })).body)).toEqual([[1, 1000]]);
    expect(amounts((await as().file({ lastDay: '2024-01-26' })).body)[0]).toEqual([1, 225]);
    // The later departure alone doesn’t: they may never have left on January 12.
    await owner.offboarding.deleteMany({ where: { tenantId: t.tenant.id, lastDay: new Date('2024-01-12') } });
    expect(await code({ lastDay: '2024-01-12' })).toBe('ROE_HIRE_DATE');
    // Nor does a departure from another job, months after that pay.
    await owner.offboarding.deleteMany({ where: { tenantId: t.tenant.id } });
    await leftOn('2024-01-12');
    await run('2024-04-08', 2, { hours: 40, insurable: 900 });
    await run('2024-04-22', 2, { hours: 40, insurable: 900 });
    await leftOn('2024-05-03');
    expect(await code({ lastDay: '2024-01-12' })).toBe('ROE_HIRE_DATE');
  });

  it('don’t take the current job’s departure for one that explains hours paid before it began', async () => {
    const leftOn = (d: string) => owner.offboarding.create({ data: { tenantId: t.tenant.id, userId: person, lastDay: new Date(d), reason: 'END_OF_SEASON', checklist: [], createdById: t.users[1]!.id, completedAt: new Date(d) } });
    await owner.user.update({ where: { id: person }, data: { hireDate: new Date('2024-01-29') } });
    await run('2024-01-01', 2, { hours: 40, insurable: 1000 });
    await run('2024-01-15', 2, { hours: 5, insurable: 125 }); // approved late
    await run('2024-01-29', 2, { hours: 40, insurable: 900 });
    await run('2024-02-12', 2, { hours: 40, insurable: 900 });
    await leftOn('2024-01-12');
    await leftOn('2024-02-23');
    expect(await code({ lastDay: '2024-01-12' })).toBe('ROE_HIRE_DATE');
  });

  it('are made for each season of someone who comes back, with a period off or a departure recorded a little later', async () => {
    const leftOn = (d: string) => owner.offboarding.create({ data: { tenantId: t.tenant.id, userId: person, lastDay: new Date(d), reason: 'END_OF_SEASON', checklist: [], createdById: t.users[1]!.id, completedAt: new Date(d) } });
    await owner.user.update({ where: { id: person }, data: { hireDate: new Date('2025-06-02') } });
    await run('2023-07-03', 2, { hours: 40, insurable: 1000 });
    await leftOn('2023-07-14');
    await run('2024-05-06', 2, { hours: 40, insurable: 900 });
    await run('2024-06-03', 2, { hours: 40, insurable: 900 }); // nothing from May 20
    await leftOn('2024-06-21'); // the period after the last one worked
    expect(amounts((await as().file({ lastDay: '2023-07-14' })).body)).toEqual([[1, 1000]]);
    // The same when the second job began soon after the first, before the current one.
    await run('2023-07-31', 2, { hours: 40, insurable: 800 });
    await run('2023-08-28', 2, { hours: 40, insurable: 800 }); // nothing from August 14
    expect(await code({ lastDay: '2023-07-14' })).toBe('ROE_HIRE_DATE');
    await leftOn('2023-09-15');
    expect(amounts((await as().file({ lastDay: '2023-07-14' })).body)).toEqual([[1, 1000]]);
  });

  it('don’t leave out hours paid after leave that followed the departure', async () => {
    await owner.offboarding.create({ data: { tenantId: t.tenant.id, userId: person, lastDay: new Date('2024-01-12'), reason: 'END_OF_SEASON', checklist: [], createdById: t.users[1]!.id, completedAt: new Date('2024-01-13') } });
    await run('2024-01-01', 2, { hours: 40, insurable: 1000 });
    await run('2024-01-15', 2, { hours: 30, insurable: 750 });
    await run('2024-01-29', 2, { hours: 5, insurable: 125 }); // approved late
    expect(await code({ lastDay: '2024-01-26' })).toBe('ROE_HIRE_DATE');
  });

  it('don’t leave out hours paid after a departure when the hire date doesn’t say they came back', async () => {
    await run('2024-01-01', 2, { hours: 40, insurable: 1000 });
    await run('2024-01-15', 2, { hours: 5, insurable: 125 });
    // No departure on file: a break, and the work after it is after it.
    expect(amounts((await as().file({ lastDay: '2024-01-12' })).body)).toEqual([[1, 1000]]);
    await owner.offboarding.create({ data: { tenantId: t.tenant.id, userId: person, lastDay: new Date('2024-01-12'), reason: 'END_OF_SEASON', checklist: [], createdById: t.users[1]!.id, completedAt: new Date('2024-01-13') } });
    expect(await code({ lastDay: '2024-01-12' })).toBe('ROE_HIRE_DATE');
    await owner.user.update({ where: { id: person }, data: { hireDate: new Date('2024-01-15') } });
    expect(amounts((await as().file({ lastDay: '2024-01-12' })).body)).toEqual([[1, 1000]]);
  });

  it('take a recorded departure into account when only a payout made after it is still inside the 53 weeks', async () => {
    const leftOn = (d: string) => owner.offboarding.create({ data: { tenantId: t.tenant.id, userId: person, lastDay: new Date(d), reason: 'END_OF_SEASON', checklist: [], createdById: t.users[1]!.id, completedAt: new Date(d) } });
    await owner.user.update({ where: { id: person }, data: { hireDate: new Date('2024-05-20') } });
    await run('2023-08-14', 2, { hours: 40, insurable: 900 });
    await run('2023-08-28', 2, { hours: 0, insurable: 300 }, { kind: 'OFF_CYCLE' });
    for (let i = 0; i < 8; i++) await run(plus('2024-05-20', i * 14), 2, { hours: 40, insurable: 1000 });
    const thisSeason = Array.from({ length: 8 }, (_, i) => [i + 1, 1000]);
    expect(await code()).toBe('ROE_HIRE_DATE');
    await leftOn('2023-08-11');
    expect(await code()).toBe('ROE_HIRE_DATE'); // paid for work after that departure
    await leftOn('2023-08-25');
    expect(amounts((await as().file()).body)).toEqual(thisSeason);
    // The app holds the payout but not the work before it: any departure before the hire date will do.
    await owner.payRun.deleteMany({ where: { tenantId: t.tenant.id, periodStart: new Date('2023-08-14') } });
    expect(amounts((await as().file()).body)).toEqual(thisSeason);
    // With no departure, a run that paid nothing insurable (an expense claim) has nothing to lose.
    await owner.offboarding.deleteMany({ where: { tenantId: t.tenant.id } });
    expect(await code()).toBe('ROE_HIRE_DATE');
    await owner.payStatement.updateMany({ where: { tenantId: t.tenant.id, payRun: { periodStart: new Date('2023-08-28') } }, data: { gross: 0, deductions: { insurable: 0 } } });
    expect(amounts((await as().file()).body)).toEqual(thisSeason);
  });

  it('count an off-cycle payment dated across the hire date in the period that holds it', async () => {
    await owner.user.update({ where: { id: person }, data: { hireDate: new Date('2024-01-15') } });
    await run('2024-01-11', 1, { hours: 5, insurable: 100 }, { kind: 'OFF_CYCLE' });
    await run('2024-01-15', 2, { hours: 40, insurable: 1000 });
    const file = (await as().file()).body as string;
    expect([amounts(file), tag(file, 'B10')]).toEqual([[[1, 1100]], '2024-01-15']);
  });

  it('that no approval can fix say so: a department’s period across a change of length, or a last day in a run of another length', async () => {
    await run('2024-01-01', 4, { hours: 30, insurable: 777 });
    await run('2024-01-08', 1, { hours: 20, insurable: 500 });
    await run('2024-01-15', 2, { hours: 40, insurable: 1000 });
    expect(await code()).toBe('ROE_PERIODS_IRREGULAR');
    await owner.payRun.deleteMany({ where: { tenantId: t.tenant.id } });
    await run('2024-01-01', 2, { hours: 40, insurable: 1000 });
    await run('2024-01-15', 1, null);
    expect(await code({ lastDay: '2024-01-17' })).toBe('ROE_PERIODS_IRREGULAR');
  });

  it('that a draft on the person’s own calendar can fix say so, whatever another department’s runs cover', async () => {
    const [a, b] = await Promise.all(['North pools', 'South pools'].map(async (name) => (await owner.department.create({ data: { tenantId: t.tenant.id, name } })).id));
    await run('2023-12-18', 1, { hours: 20, insurable: 500 }, { departmentId: b! });
    for (const d of ['2023-12-25', '2024-01-08']) await run(d, 2, { hours: 40, insurable: 1000 }, { departmentId: a! });
    await run('2024-01-22', 2, { hours: 30, insurable: 750 }, { departmentId: a!, status: 'DRAFT' });
    await run('2024-01-29', 1, null, { departmentId: b! });
    expect(await code({ lastDay: '2024-01-30' })).toBe('ROE_FINAL_PAY_MISSING');
    await owner.payRun.updateMany({ where: { tenantId: t.tenant.id }, data: { status: 'APPROVED' } });
    expect(amounts((await as().file({ lastDay: '2024-01-30' })).body)).toEqual([[1, 750], [2, 1000], [3, 1000]]);
  });

  it('need their own department’s run for the last day: another department’s doesn’t show what they were paid', async () => {
    const [a, b] = await Promise.all(['Upper pools', 'Lower pools'].map(async (name) => (await owner.department.create({ data: { tenantId: t.tenant.id, name } })).id));
    await run('2024-01-01', 2, { hours: 40, insurable: 1000 }, { departmentId: b! });
    await run('2024-01-15', 2, { hours: 40, insurable: 900 }, { departmentId: a! });
    await run('2024-01-29', 2, null, { departmentId: b! });
    expect(await code({ lastDay: '2024-02-08' })).toBe('ROE_FINAL_PAY_MISSING');
    await run('2024-01-29', 2, null, { departmentId: a! });
    expect(amounts((await as().file({ lastDay: '2024-02-08' })).body)).toEqual([[1, 0], [2, 900], [3, 1000]]);
    // Last paid in a run for everyone: the statement says which department they were in.
    await owner.payRun.deleteMany({ where: { tenantId: t.tenant.id, periodStart: new Date('2024-01-15') } });
    await run('2024-01-15', 2, { hours: 40, insurable: 900 }, { paidIn: a! });
    expect(amounts((await as().file({ lastDay: '2024-02-08' })).body)).toEqual([[1, 0], [2, 900], [3, 1000]]);
    // Without one there (a one-time payment larger than their wages), the department that paid them before is no proof:
    // they may have left it since.
    await owner.payStatement.updateMany({ where: { tenantId: t.tenant.id, departmentId: a! }, data: { departmentId: null } });
    expect(await code({ lastDay: '2024-02-08' })).toBe('ROE_FINAL_PAY_MISSING');
  });

  it('wait for a draft across a change of length to be approved or voided', async () => {
    const [a, b] = await Promise.all(['East pools', 'West pools'].map(async (name) => (await owner.department.create({ data: { tenantId: t.tenant.id, name } })).id));
    await run('2024-01-24', 4, { hours: 30, insurable: 777 }, { departmentId: a!, status: 'DRAFT' });
    await run('2024-01-31', 2, { hours: 40, insurable: 1000 }, { departmentId: b! });
    for (const d of ['2024-02-14', '2024-02-21']) await run(d, 1, { hours: 20, insurable: 500 }, { departmentId: b! });
    expect(await code()).toBe('ROE_PAY_WAITING');
    const draft = { tenantId: t.tenant.id, departmentId: a! };
    await owner.payRun.updateMany({ where: draft, data: { status: 'APPROVED' } });
    expect(await code()).toBe('ROE_PERIODS_IRREGULAR');
    await owner.payRun.updateMany({ where: draft, data: { status: 'VOID' } });
    expect(amounts((await as().file()).body)).toEqual([[1, 500], [2, 500]]);
  });

  it('the screen says when no run covers the time since the hire date', async () => {
    await run('2024-01-15', 2, { hours: 40, insurable: 1000 });
    expect((await as().figures()).earlierUnknown).toBe(true);
    await owner.user.update({ where: { id: person }, data: { hireDate: new Date('2024-01-15') } });
    expect((await as().figures()).earlierUnknown).toBe(false);
  });

  it('and someone never paid has none', async () => {
    const refused = await as().file();
    expect([refused.status, JSON.parse(refused.body as string).code]).toEqual([400, 'ROE_NO_PAY']);
  });
});
