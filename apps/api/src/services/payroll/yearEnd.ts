/**
 * Payroll documents built from approved and paid statements:
 * - the monthly source-deduction remittance (what goes to CRA with a PD7A),
 * - the monthly Quebec remittance to Revenu Québec (QPP, QPIP, Quebec tax),
 * - T4 slips and the T4 Summary for the year, and RL-1 slips for Quebec staff,
 * - Record of Employment figures (insurable earnings and hours by pay period).
 */
import type { Tx } from '../../lib/db.js';
import { readSettings } from './payRuns.js';
import { statementHours, workedHours } from './statementHours.js';
import { type Deductions, hsfRate } from './tax.js';
import { loadTaxTables } from './taxTables.js';

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const PAID = { status: { in: ['APPROVED', 'PAID'] as Array<'APPROVED' | 'PAID'> } };

/** Source deductions withheld in a month, due to CRA by the 15th of the next month (regular remitters). */
export async function remittance(tx: Tx, month: string) {
  const start = new Date(`${month}-01T00:00:00Z`);
  const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
  const rows = await tx.payStatement.findMany({ where: { payDate: { gte: start, lt: end }, payRun: PAID } });
  const t = { grossPayroll: 0, cppEmployee: 0, cppEmployer: 0, eiEmployee: 0, eiEmployer: 0, incomeTax: 0, total: 0 };
  // Quebec staff: QPP, QPIP and Quebec tax go to Revenu Québec, not CRA.
  const qc = { grossPayroll: 0, qppEmployee: 0, qppEmployer: 0, qpipEmployee: 0, qpipEmployer: 0, quebecTax: 0, total: 0 };
  // Amounts owed to each benefit provider (pension plan, insurer, union) for the month.
  const plans = new Map<string, { planId: string; name: string; kind: string; employee: number; employer: number }>();
  for (const s of rows) {
    const d = s.deductions as unknown as Deductions;
    t.grossPayroll += Number(s.gross);
    t.eiEmployee += d.ei;
    t.eiEmployer += Number(s.employerEi);
    if (d.plan === 'QPP') {
      qc.grossPayroll += Number(s.gross);
      qc.qppEmployee += d.cpp + d.cpp2;
      qc.qppEmployer += Number(s.employerCpp);
      qc.qpipEmployee += d.qpip ?? 0;
      qc.qpipEmployer += d.employerQpip ?? 0;
      qc.quebecTax += d.provincialTax;
      t.incomeTax += d.federalTax + (d.extraTax ?? 0);
    } else {
      t.cppEmployee += d.cpp + d.cpp2;
      t.cppEmployer += Number(s.employerCpp);
      t.incomeTax += d.federalTax + d.provincialTax + (d.extraTax ?? 0);
    }
    for (const b of (d as unknown as { benefits?: Array<{ planId: string; name: string; kind: string; employee: number; employer: number }> }).benefits ?? []) {
      const row = plans.get(b.planId) ?? { planId: b.planId, name: b.name, kind: b.kind, employee: 0, employer: 0 };
      row.employee = r2(row.employee + b.employee);
      row.employer = r2(row.employer + b.employer);
      plans.set(b.planId, row);
    }
  }
  t.total = t.cppEmployee + t.cppEmployer + t.eiEmployee + t.eiEmployer + t.incomeTax;
  for (const k of Object.keys(t) as Array<keyof typeof t>) t[k] = r2(t[k]);
  qc.total = qc.qppEmployee + qc.qppEmployer + qc.qpipEmployee + qc.qpipEmployer + qc.quebecTax;
  for (const k of Object.keys(qc) as Array<keyof typeof qc>) qc[k] = r2(qc[k]);
  const lastPay = rows.reduce<Date | null>((m, s) => (!m || s.payDate > m ? s.payDate : m), null);
  const employeesLastPay = lastPay ? new Set(rows.filter((s) => s.payDate.getTime() === lastPay.getTime()).map((s) => s.userId)).size : 0;
  const due = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 15)).toISOString().slice(0, 10);
  return {
    month,
    due,
    statements: rows.length,
    employeesLastPay,
    ...t,
    benefitsByPlan: [...plans.values()],
    revenuQuebec: qc.grossPayroll ? { ...qc, ...(await healthServicesFund(tx, start, qc.grossPayroll)), due } : null,
  };
}

const qcEarnings = (s: { gross: unknown; deductions: unknown }) => Number(s.gross) + ((s.deductions as { taxableBenefit?: number }).taxableBenefit ?? 0);

/**
 * The Health Services Fund for a month's Quebec payroll, remitted with the source deductions.
 * The rate depends on the year's total payroll (public bodies pay the top rate); during the year it's
 * estimated from the payroll so far, annualized, and settled on the RLZ-1.S.
 */
async function healthServicesFund(tx: Tx, monthStart: Date, monthPayroll: number) {
  const year = monthStart.getUTCFullYear();
  const table = (await loadTaxTables(tx, year)).quebec?.data.employer;
  if (!table) return { hsf: null };
  const sector = readSettings((await tx.tenant.findFirstOrThrow({ select: { payrollSettings: true } })).payrollSettings).quebecSector ?? 'public';
  const end = new Date(Date.UTC(year, monthStart.getUTCMonth() + 1, 1));
  const ytd = (await tx.payStatement.findMany({ where: { year, payDate: { lt: end }, payRun: PAID } })).filter((s) => (s.deductions as unknown as Deductions).plan === 'QPP');
  const annualized = (ytd.reduce((a, s) => a + qcEarnings(s), 0) / (monthStart.getUTCMonth() + 1)) * 12;
  const rate = hsfRate(table.hsf, annualized, sector);
  return { hsf: { rate: Math.round(rate * 1e6) / 1e6, sector, estimatedAnnualPayroll: r2(annualized), amount: r2(monthPayroll * rate) } };
}

export interface T4Slip {
  userId: string;
  name: string;
  employeeNumber: string | null;
  sin: string | null;
  province: string;
  box14EmploymentIncome: number;
  box16Cpp: number;
  box16aCpp2: number;
  /** Quebec: QPP instead of CPP (boxes 17 / 17A), QPIP (55, 56). */
  box17Qpp: number;
  box17aQpp2: number;
  box55Ppip: number;
  box56PpipInsurable: number;
  box18Ei: number;
  box22IncomeTax: number;
  box24EiInsurable: number;
  box26CppPensionable: number;
  box20Rpp: number;
  box40TaxableBenefits: number;
  box44UnionDues: number;
}

/** T4 slips for everyone paid in the year, and the T4 Summary totals. */
export async function t4s(tx: Tx, year: number) {
  const rows = await tx.payStatement.findMany({ where: { year, payRun: PAID }, orderBy: { payDate: 'asc' } });
  const users = await tx.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.userId))] } }, select: { id: true, firstName: true, lastName: true, employeeNumber: true, payProfile: { select: { sinLast3: true } } } });
  const slips = new Map<string, T4Slip>();
  let employerCpp = 0;
  let employerEi = 0;
  for (const s of rows) {
    const u = users.find((x) => x.id === s.userId)!;
    const d = s.deductions as unknown as Deductions;
    const slip =
      slips.get(s.userId) ??
      ({
        userId: s.userId,
        name: `${u.lastName}, ${u.firstName}`,
        employeeNumber: u.employeeNumber,
        sin: u.payProfile?.sinLast3 ? `•••-•••-${u.payProfile.sinLast3}` : null,
        province: s.province,
        box14EmploymentIncome: 0,
        box16Cpp: 0,
        box16aCpp2: 0,
        box17Qpp: 0,
        box17aQpp2: 0,
        box55Ppip: 0,
        box56PpipInsurable: 0,
        box18Ei: 0,
        box22IncomeTax: 0,
        box24EiInsurable: 0,
        box26CppPensionable: 0,
        box20Rpp: 0,
        box40TaxableBenefits: 0,
        box44UnionDues: 0,
      } satisfies T4Slip);
    slip.province = s.province; // province of employment at year end
    const b = d as unknown as { rpp?: number; unionDues?: number; taxableBenefit?: number };
    // Box 14 includes taxable benefits (box 40) as well as cash pay.
    slip.box14EmploymentIncome += Number(s.gross) + (b.taxableBenefit ?? 0);
    slip.box20Rpp += b.rpp ?? 0;
    slip.box40TaxableBenefits += b.taxableBenefit ?? 0;
    slip.box44UnionDues += b.unionDues ?? 0;
    if (d.plan === 'QPP') {
      slip.box17Qpp += d.cpp;
      slip.box17aQpp2 += d.cpp2;
      slip.box55Ppip += d.qpip ?? 0;
      slip.box56PpipInsurable += d.qpipInsurable ?? 0;
      // Box 22 is federal tax only; Quebec tax goes on the RL-1.
      slip.box22IncomeTax += d.federalTax + (d.extraTax ?? 0);
    } else {
      slip.box16Cpp += d.cpp;
      slip.box16aCpp2 += d.cpp2;
      slip.box22IncomeTax += d.federalTax + d.provincialTax + (d.extraTax ?? 0);
    }
    slip.box18Ei += d.ei;
    slip.box24EiInsurable += d.insurable ?? 0;
    slip.box26CppPensionable += d.pensionable ?? 0;
    slips.set(s.userId, slip);
    employerCpp += Number(s.employerCpp);
    employerEi += Number(s.employerEi);
  }
  const list = [...slips.values()].map((s) => ({
    ...s,
    box14EmploymentIncome: r2(s.box14EmploymentIncome),
    box16Cpp: r2(s.box16Cpp),
    box16aCpp2: r2(s.box16aCpp2),
    box17Qpp: r2(s.box17Qpp),
    box17aQpp2: r2(s.box17aQpp2),
    box55Ppip: r2(s.box55Ppip),
    box56PpipInsurable: r2(s.box56PpipInsurable),
    box18Ei: r2(s.box18Ei),
    box22IncomeTax: r2(s.box22IncomeTax),
    box24EiInsurable: r2(s.box24EiInsurable),
    box26CppPensionable: r2(s.box26CppPensionable),
    box20Rpp: r2(s.box20Rpp),
    box40TaxableBenefits: r2(s.box40TaxableBenefits),
    box44UnionDues: r2(s.box44UnionDues),
  }));
  const sum = (k: keyof T4Slip) => r2(list.reduce((a, s) => a + (s[k] as number), 0));
  return {
    year,
    slips: list.sort((a, b) => a.name.localeCompare(b.name)),
    summary: {
      slips: list.length,
      box14: sum('box14EmploymentIncome'),
      box16: sum('box16Cpp'),
      box16a: sum('box16aCpp2'),
      box17: sum('box17Qpp'),
      box17a: sum('box17aQpp2'),
      box55: sum('box55Ppip'),
      box18: sum('box18Ei'),
      box19EmployerEi: r2(employerEi),
      box22: sum('box22IncomeTax'),
      box27EmployerCpp: r2(employerCpp),
      box20: sum('box20Rpp'),
      box44: sum('box44UnionDues'),
      missingSin: list.filter((s) => !s.sin).map((s) => s.name),
    },
  };
}

export interface Rl1Slip {
  userId: string;
  name: string;
  employeeNumber: string | null;
  sin: string | null;
  /** A: employment income (cash pay and taxable benefits). */
  boxA: number;
  /** B.A: QPP base and first additional contributions; B.B: second additional (QPP2). */
  boxBA: number;
  boxBB: number;
  /** C: EI premiums. */
  boxC: number;
  /** D: registered pension plan contributions. */
  boxD: number;
  /** E: Quebec income tax withheld. */
  boxE: number;
  /** F: union dues. */
  boxF: number;
  /** G: pensionable salary under the QPP. */
  boxG: number;
  /** H: QPIP premiums. I: salary insurable under the QPIP. */
  boxH: number;
  boxI: number;
  /** L: taxable benefits included in A. */
  boxL: number;
}

/** RL-1 slips for everyone paid as a Quebec employee in the year, and RLZ-1.S summary totals. */
export async function rl1s(tx: Tx, year: number) {
  const rows = (await tx.payStatement.findMany({ where: { year, province: 'QC', payRun: PAID }, orderBy: { payDate: 'asc' } })).filter((s) => (s.deductions as unknown as Deductions).plan === 'QPP');
  const users = await tx.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.userId))] } }, select: { id: true, firstName: true, lastName: true, employeeNumber: true, payProfile: { select: { sinLast3: true } } } });
  const slips = new Map<string, Rl1Slip>();
  let employerQpp = 0;
  let employerQpip = 0;
  for (const s of rows) {
    const u = users.find((x) => x.id === s.userId)!;
    const d = s.deductions as unknown as Deductions & { rpp?: number; unionDues?: number; taxableBenefit?: number };
    const slip =
      slips.get(s.userId) ??
      ({ userId: s.userId, name: `${u.lastName}, ${u.firstName}`, employeeNumber: u.employeeNumber, sin: u.payProfile?.sinLast3 ? `•••-•••-${u.payProfile.sinLast3}` : null, boxA: 0, boxBA: 0, boxBB: 0, boxC: 0, boxD: 0, boxE: 0, boxF: 0, boxG: 0, boxH: 0, boxI: 0, boxL: 0 } satisfies Rl1Slip);
    slip.boxA += Number(s.gross) + (d.taxableBenefit ?? 0);
    slip.boxBA += d.cpp;
    slip.boxBB += d.cpp2;
    slip.boxC += d.ei;
    slip.boxD += d.rpp ?? 0;
    slip.boxE += d.provincialTax;
    slip.boxF += d.unionDues ?? 0;
    slip.boxG += d.pensionable ?? 0;
    slip.boxH += d.qpip ?? 0;
    slip.boxI += d.qpipInsurable ?? 0;
    slip.boxL += d.taxableBenefit ?? 0;
    slips.set(s.userId, slip);
    employerQpp += Number(s.employerCpp);
    employerQpip += d.employerQpip ?? 0;
  }
  const keys = ['boxA', 'boxBA', 'boxBB', 'boxC', 'boxD', 'boxE', 'boxF', 'boxG', 'boxH', 'boxI', 'boxL'] as const;
  const list = [...slips.values()].map((s) => ({ ...s, ...Object.fromEntries(keys.map((k) => [k, r2(s[k])])) }) as Rl1Slip);
  const sum = (k: (typeof keys)[number]) => r2(list.reduce((a, s) => a + s[k], 0));
  return {
    year,
    slips: list.sort((a, b) => a.name.localeCompare(b.name)),
    summary: {
      slips: list.length,
      ...Object.fromEntries(keys.map((k) => [k, sum(k)])),
      employerQpp: r2(employerQpp),
      employerQpip: r2(employerQpip),
      ...(await employerContributions(tx, year, rows)),
      missingSin: list.filter((s) => !s.sin).map((s) => s.name),
    },
  };
}

/** The year's employer-only Quebec contributions for the RLZ-1.S: Health Services Fund, labour standards (CNT), workforce skills (WSDRF). */
async function employerContributions(tx: Tx, year: number, rows: Array<{ userId: string; gross: unknown; deductions: unknown }>) {
  const q = (await loadTaxTables(tx, year)).quebec?.data;
  if (!q?.employer) return { contributions: null };
  const sector = readSettings((await tx.tenant.findFirstOrThrow({ select: { payrollSettings: true } })).payrollSettings).quebecSector ?? 'public';
  const payroll = rows.reduce((a, s) => a + qcEarnings(s), 0);
  const perPerson = new Map<string, number>();
  for (const s of rows) perPerson.set(s.userId, (perPerson.get(s.userId) ?? 0) + qcEarnings(s));
  const cntBase = [...perPerson.values()].reduce((a, v) => a + Math.min(v, q.qpip.maxInsurable), 0);
  const rate = hsfRate(q.employer.hsf, payroll, sector);
  return {
    contributions: {
      sector,
      payroll: r2(payroll),
      hsfRate: Math.round(rate * 1e6) / 1e6,
      hsf: r2(payroll * rate),
      cnt: r2(cntBase * q.employer.cntRate),
      ...(await workforceSkills(tx, year, payroll, q.employer.wsdrf)),
    },
  };
}

/**
 * Workforce skills (WSDRF): an employer whose payroll is over the threshold must spend the rate
 * (1%) on eligible training, or pay the difference to the fund on the RLZ-1.S (Form LE-39.0.2).
 * The spending comes from the training log (`TrainingSpend`).
 */
export async function workforceSkills(tx: Tx, year: number, payroll: number, wsdrf: { rate: number; threshold: number }) {
  const subject = payroll > wsdrf.threshold;
  const required = subject ? r2(payroll * wsdrf.rate) : 0;
  const spent = r2(((await tx.trainingSpend.aggregate({ where: { year }, _sum: { amountCents: true } }))._sum.amountCents ?? 0) / 100);
  return {
    wsdrfSubject: subject,
    wsdrfThreshold: wsdrf.threshold,
    wsdrfBeforeTraining: required,
    trainingSpent: spent,
    /** What's left to pay the fund: the 1% less eligible training, never below zero. */
    wsdrfOwed: r2(Math.max(0, required - spent)),
    /** Spending beyond the 1% can be carried to later years. */
    trainingSurplus: subject ? r2(Math.max(0, spent - required)) : 0,
  };
}

/** Why no Record of Employment file can be made from the figures yet (error codes, `errors.<code>` in the app). */
export type RoeProblem = 'ROE_NO_PAY' | 'ROE_FINAL_PAY_MISSING' | 'ROE_PERIODS_IRREGULAR' | 'ROE_PAY_WAITING' | 'ROE_PAY_UNMATCHED' | 'ROE_HIRE_DATE';

/**
 * The last day of the person's latest departure, if it still stands: not when it was completed and they're
 * active again (as `leavingPeople` in payRuns.ts), nor when a regular run has paid them for work since.
 * Leave approved late is paid after someone left: that isn't a return.
 */
export async function lastDayOf(tx: Tx, userId: string): Promise<string | null> {
  const last = await tx.offboarding.findFirst({ where: { userId }, orderBy: [{ lastDay: 'desc' }, { createdAt: 'desc' }], select: { lastDay: true, completedAt: true } });
  if (!last) return null;
  if (last.completedAt && (await tx.user.findUnique({ where: { id: userId }, select: { status: true } }))?.status !== 'TERMINATED') return null;
  const since = await tx.payStatement.findMany({ where: { userId, payRun: { ...PAID, kind: { not: 'OFF_CYCLE' }, periodStart: { gt: last.lastDay } } }, select: { earnings: true, hours: true } });
  return since.some((s) => workedHours(s.earnings, Number(s.hours)) > 0) ? null : last.lastDay.toISOString().slice(0, 10);
}

/**
 * Figures for a Record of Employment, newest pay period first (Service Canada's guide, blocks 6, 10, 12, 15A and
 * 15C): up to 53 weeks of consecutive pay periods, back from the final one, whenever the record is made. The final
 * period is the one that holds `lastDay` (without it, the latest one the person was paid for).
 *
 * - Each period is listed once, with everything paid for it. An off-cycle payment counts in the period it starts in.
 * - A period between two paid ones with no pay is listed with nothing. So is one before the first paid one, from the
 *   hire date on, when their payroll was run for it; without a run, what was paid then isn't known here
 *   (`earlierUnknown`).
 * - Pay without hours from after the final period (a vacation payout) counts in the final one, up to the person's
 *   next period of work.
 * - A record holds one type of pay period, so the list stops where the length changed.
 * - Pay from before the hire date is an earlier job's when a departure is recorded in between, or when the last day
 *   is before the hire date too. Without a departure, the hire date may be wrong: that's a problem.
 *
 * Every payment since the oldest period the record can hold is in a period, is another record's, or is a `problem`,
 * which says why the figures can't be filed as they are. Some cases can't be told apart: with a last day typed, work
 * paid after it is taken for a return, not for hours approved late, when no departure is on file before that work, when
 * it starts more than 60 days later, or when a second departure is recorded for it.
 */
export async function roeFigures(tx: Tx, userId: string, opts: { lastDay?: string | null } = {}) {
  const lastDay = opts.lastDay ?? null;
  const DAY = 86_400_000;
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const plus = (d: string, n: number) => iso(new Date(Date.parse(d) + n * DAY));
  const between = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);
  const hireDate = (await tx.user.findUnique({ where: { id: userId }, select: { hireDate: true } }))?.hireDate;
  const statements = (
    await tx.payStatement.findMany({ where: { userId, payRun: { status: { not: 'VOID' } } }, select: { gross: true, hours: true, earnings: true, deductions: true, departmentId: true, payRun: { select: { status: true, kind: true, departmentId: true, periodStart: true, periodEnd: true } } } })
  ).map((s) => ({
    start: iso(s.payRun.periodStart),
    end: iso(s.payRun.periodEnd),
    days: between(iso(s.payRun.periodStart), iso(s.payRun.periodEnd)) + 1,
    waiting: s.payRun.status === 'DRAFT',
    regular: s.payRun.kind !== 'OFF_CYCLE',
    departmentId: s.payRun.departmentId,
    paidIn: s.payRun.departmentId ?? s.departmentId,
    earnings: (s.deductions as unknown as Deductions).insurable ?? Number(s.gross),
    hours: statementHours(s.earnings, Number(s.hours)),
    worked: workedHours(s.earnings, Number(s.hours)) > 0,
  }));
  const hired = hireDate && (lastDay ? lastDay >= iso(hireDate) : statements.some((s) => !s.waiting && s.end >= iso(hireDate))) ? iso(hireDate) : null;
  // An off-cycle payment dated across the hire date counts from it, not in a period before the job.
  const mine = statements.filter((s) => !hired || s.end >= hired).map((s) => ({ ...s, at: hired && s.start < hired ? hired : s.start }));
  const paid = mine.filter((s) => !s.waiting);
  // Someone only ever paid off-cycle has no regular periods: theirs are the runs' own.
  const regular = paid.some((s) => s.regular);
  const own = (regular ? paid.filter((s) => s.regular) : paid).sort((a, b) => b.start.localeCompare(a.start));
  const none = { userId, periods: [], totalInsurableEarnings: 0, totalInsurableHours: 0, firstDay: null, lastPaidDay: null, employedFrom: null, lengthChanged: false, earlierUnknown: false, problem: (mine.length ? 'ROE_PAY_WAITING' : 'ROE_NO_PAY') as RoeProblem | null };
  if (!own.length) return none;
  let problem: RoeProblem | null = null;

  // The final period, on the calendar of the latest one that paid them up to the last day.
  const latest = (lastDay ? own.find((s) => s.start <= lastDay) : undefined) ?? own[0]!;
  const days = latest.days;
  // Their payroll: runs for everyone, or for a department that has paid them.
  const departments = [...new Set(own.flatMap((s) => s.departmentId ?? []))];
  const wasRun = async (start: string, by: Array<string | null> = departments) =>
    (await tx.payRun.count({ where: { ...PAID, kind: { not: 'OFF_CYCLE' }, periodStart: new Date(start), periodEnd: new Date(plus(start, days - 1)), OR: [{ departmentId: null }, ...by.map((departmentId) => ({ departmentId }))] } })) > 0;
  let finalStart = latest.start;
  if (lastDay && lastDay < latest.start) problem = 'ROE_FINAL_PAY_MISSING';
  else if (lastDay && lastDay > latest.end) {
    const start = plus(latest.start, Math.floor(between(latest.start, lastDay) / days) * days);
    // A run of the same payroll, on other dates or of another length, covers that day: approving one wouldn't help.
    const other = { ...PAID, kind: { not: 'OFF_CYCLE' as const }, periodStart: { lte: new Date(lastDay) }, periodEnd: { gte: new Date(lastDay) }, OR: [{ departmentId: null }, { departmentId: latest.paidIn }] };
    // Only their latest department's run (or one for everyone) shows what they were paid for the last days.
    if (await wasRun(start, [latest.paidIn])) finalStart = start;
    else problem = (await tx.payRun.count({ where: other })) ? 'ROE_PERIODS_IRREGULAR' : 'ROE_FINAL_PAY_MISSING';
  }
  const finalEnd = plus(finalStart, days - 1);
  // The file's types of pay period (block 6) are one, two or four weeks.
  if (![7, 14, 28].includes(days)) problem ??= 'ROE_PERIODS_IRREGULAR';

  // How far back: 53 weeks, a change of the periods' length, or the first period known.
  let oldest = plus(finalStart, -(Math.ceil((53 * 7) / days) - 1) * days);
  if (hired) {
    // The departure comes after the last work of the earlier job, which may be from before the 53 weeks.
    const earlier = statements.filter((s) => s.end < hired);
    // It can't be long before their last regular pay with hours either: that's leave taken in the job. Pay without
    // hours (a payout, retro pay) can come any time after someone left.
    const last = (of: typeof earlier) => of.map((s) => s.start).sort().at(-1);
    const lastRegular = last(earlier.filter((s) => s.regular && s.hours));
    const since = [last(earlier.filter((s) => s.worked)), lastRegular && plus(lastRegular, -60)].filter((d) => d != null).sort().at(-1);
    const left = { ...(since && { gte: new Date(since) }), lt: new Date(hired) };
    if (earlier.some((s) => s.start >= oldest && (s.earnings || s.hours)) && !(await tx.offboarding.count({ where: { userId, lastDay: left } }))) problem ??= 'ROE_HIRE_DATE';
  }
  let lengthChanged = false;
  let first = finalStart;
  for (const s of own.filter((x) => x.start <= finalEnd && x.end >= oldest)) {
    if (s.days === days && s.start <= finalStart && between(s.start, finalStart) % days === 0) first = s.start;
    else if (regular && s.days !== days && s.end < first) {
      lengthChanged = true;
      oldest = plus(s.end, 1);
      break;
    } else {
      // Two calendars at once (departments paid on different weeks), or one that shifted.
      problem ??= 'ROE_PERIODS_IRREGULAR';
      break;
    }
  }
  // A department's period that runs across the change would be in neither record.
  const across = mine.filter((s) => s.regular === regular && s.start < oldest && s.end >= oldest);
  if (across.length) problem ??= across.every((s) => s.waiting) ? 'ROE_PAY_WAITING' : 'ROE_PERIODS_IRREGULAR';
  // An off-cycle payment from before the first regular one: back to the period it starts in.
  for (const s of paid.filter((x) => x.at >= oldest && x.at < first)) {
    const start = plus(finalStart, -Math.ceil(between(s.at, finalStart) / days) * days);
    if (start >= oldest && start < first) first = start;
  }
  if (hired || lengthChanged) {
    for (let start = plus(first, -days); start >= oldest && (!hired || plus(start, days - 1) >= hired) && (await wasRun(start)); start = plus(start, -days)) first = start;
  }
  const listed = Array.from({ length: between(first, finalStart) / days + 1 }, (_, i) => {
    const start = plus(finalStart, -i * days);
    return { start, end: plus(start, days - 1), earnings: 0, hours: 0 };
  });

  // Back at work after the last day: pay from then on is for another record.
  const later = lastDay ? mine.filter((s) => s.start > finalEnd && s.regular && s.worked).sort((a, b) => a.start.localeCompare(b.start)) : [];
  const next = later[0];
  const rehired = lastDay && hireDate && iso(hireDate) > finalEnd ? iso(hireDate) : null;
  // Work paid in regular periods after the last day belongs to another job only if the departures say so. When it
  // starts within 60 days, it may be hours of this job approved late, which would be left out: they must have left this
  // job before it, and left again by about the end of that work (one unpaid period doesn't end it). Later than that it
  // is a return, and any departure before the hire date explains it. The hire date must say they came back, too.
  // Without a departure from this job on file, the record is for a break (a layoff, a leave) and that work follows it.
  if (next && (!rehired || next.end < rehired)) {
    const soon = next.start <= plus(finalEnd, 60);
    let through = next.end;
    for (const s of later) if (s.start <= plus(through, days + 1) && s.end > through) through = s.end;
    // The current job's departure, on or after the hire date, explains nothing here.
    const upTo = [soon ? plus(through, days) : null, rehired && plus(rehired, -1)].filter((d) => d != null).sort()[0];
    const from = [plus(finalStart, -60), hired].filter((d) => d != null).sort().at(-1)!;
    const departures = (await tx.offboarding.findMany({ where: { userId, lastDay: { gte: new Date(from), ...(upTo && { lte: new Date(upTo) }) } }, select: { lastDay: true } })).map((o) => iso(o.lastDay));
    const left = departures.some((d) => d < next.start);
    const leftAgain = departures.some((d) => d >= next.start);
    const cameBack = hireDate && lastDay && iso(hireDate) > lastDay;
    if (rehired ? !leftAgain || (soon && !left) : soon && left && !cameBack) problem ??= 'ROE_HIRE_DATE';
  }
  // When the hire date is inside that next period, the earlier job's record goes up to the hire date.
  const until = rehired && (!next || next.end >= rehired) ? rehired : next?.start;
  // A payment dated across that hire date is on the next record, which counts it from the hire date.
  const nextRecords = (x: (typeof mine)[number]) => rehired != null && x.start < rehired && x.end >= rehired;
  const covered = mine.filter((x) => x.at >= oldest && !nextRecords(x) && (x.start <= finalEnd || !until || x.start < until));
  if (covered.some((s) => s.waiting)) problem ??= 'ROE_PAY_WAITING';
  for (const s of covered.filter((x) => !x.waiting)) {
    // A payout has no hours. With hours (leave approved late), it belongs to days this can't tell; and when the
    // periods' length changes next, a payment in between can be either record's.
    const payout = s.start > finalEnd && s.hours === 0 && (!next || next.days === days);
    const into = payout ? listed[0] : listed.find((p) => p.start <= s.at && p.end >= s.at);
    if (!into) problem ??= 'ROE_PAY_UNMATCHED';
    else {
      into.earnings += s.earnings;
      into.hours += s.hours;
    }
  }
  return {
    userId,
    periods: listed.map((p) => ({ periodStart: p.start, periodEnd: p.end, insurableEarnings: r2(p.earnings), hours: r2(p.hours) })),
    totalInsurableEarnings: r2(listed.reduce((a, p) => a + p.earnings, 0)),
    totalInsurableHours: r2(listed.reduce((a, p) => a + p.hours, 0)),
    firstDay: first as string | null,
    lastPaidDay: finalEnd as string | null,
    /** Block 10: the hire date, or the first period of the new length after a change. */
    employedFrom: (lengthChanged ? first : (hired ?? first)) as string | null,
    lengthChanged,
    /** Periods the record should hold, from the hire date on, that no pay run here covers. */
    earlierUnknown: !lengthChanged && first > oldest && !!hired && hired < first,
    problem,
  };
}
