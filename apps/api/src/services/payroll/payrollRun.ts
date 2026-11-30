/**
 * Loads approved punches for a period, runs calculatePay per employee per
 * facility (province + timezone come from the facility), and builds the CSV.
 */
import type { PayCodeKey } from '../../generated/prisma/client.js';
import type { Tx } from '../../lib/db.js';
import { badRequest } from '../../lib/errors.js';
import { Decimal, ZERO, cents, dec } from '../../lib/money.js';
import { addDays, localDate, payWeekStart, startOfLocalDay, wholeYearsBetween } from '../../lib/time.js';
import { resolveRules, vacationPercent } from '../compliance/provincialRules.js';
import { type ExportEmployee, type ExportOptions, buildPayrollCsv } from './export.js';
import { type PaidLeaveDay, paidLeaveDays } from './leavePay.js';
import { type DailyEarnings, statutoryHolidayPay } from './holidayPay.js';
import { holidaysTouching, isPaidHoliday, offDayRule, personalDay, premiumDays, statutoryDay, usuallyWorks } from './holidayRules.js';
import { type PayResult, calculatePay } from './payCalc.js';
import { IssueSet, issue } from './issues.js';
import { type PayResultWithExtras, addEarning, workRuleExtras, workRuleIntervals } from './workRulePay.js';
import { parseWorkRules } from '../scheduling/workRules.js';

/** `onlyUsers`: a department supervisor's people; null = everyone (HR). */
/** `positionIds`: one department's positions; null = every position. */
export async function runPayroll(
  tx: Tx,
  tenantId: string,
  periodStart: string,
  weeks: number,
  onlyUsers: Set<string> | null = null,
  positionIds: string[] | null = null,
  exportOptions: ExportOptions = {},
  /** Provider exports: approved expense claims paid back as REIMBURSEMENT (not taxed), one line a person. */
  reimbursements: Array<{ userId: string; amount: number }> = [],
) {
  const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, include: { ruleOverrides: true, payCodeMappings: true } });
  const facilities = await tx.facility.findMany();
  const periodEnd = addDays(periodStart, weeks * 7);
  const overrides = tenant.ruleOverrides.map((o) => ({
    province: o.province,
    ruleKey: o.ruleKey,
    value: o.value,
    effectiveFrom: o.effectiveFrom.toISOString().slice(0, 10),
    effectiveTo: o.effectiveTo?.toISOString().slice(0, 10) ?? null,
  }));

  const unapproved = await tx.timePunch.count({
    where: { status: 'PENDING', clockIn: { lt: new Date(startOfLocalDay(periodEnd, 'UTC').getTime() + 86_400_000) }, clockOut: { gt: new Date(startOfLocalDay(periodStart, 'UTC').getTime() - 86_400_000) } },
  });
  const openPunches = await tx.timePunch.count({ where: { clockOut: null } });

  const employees: ExportEmployee[] = [];
  const results: Array<{ userId: string; facilityId: string; result: PayResult }> = [];
  const warnings = new IssueSet();
  if (unapproved) warnings.add(issue('PUNCHES_PENDING', { count: unapproved }));
  if (openPunches) warnings.add(issue('PUNCHES_OPEN', { count: openPunches }));

  // Paid leave of the organization's own types: paid in this period below, and wages in holiday pay's look-back.
  const leaveDays = await paidLeaveDays(tx, { from: addDays(periodStart, -80), to: periodEnd, onlyUsers, positionIds });

  // One calculation per person per province, across every facility and position they worked there:
  // daily and weekly overtime count all their hours, not each pool's separately.
  const byProvince = new Map<string, typeof facilities>();
  for (const f of facilities) byProvince.set(f.province, [...(byProvince.get(f.province) ?? []), f]);
  for (const group of byProvince.values()) {
    const f = group[0]!;
    // Holidays whose own date, statutory day or observed weekday is in the period (observed dates in holidayRules.ts).
    // Paid ones only: a city closure day is a day off without holiday pay or the premium.
    const holidays = (await holidaysTouching(tx, f.province, periodStart, periodEnd)).filter(isPaidHoliday);
    const inPeriod = (d: string) => d >= periodStart && d < periodEnd;
    const statDates = [...new Set(holidays.map(statutoryDay).filter(inPeriod))];
    const mode = tenant.holidayObservance;
    const rules = resolveRules(f.province, periodStart, overrides);
    const formula = rules.statutoryHoliday.holidayPayFormula;
    if (statDates.length && formula === null) {
      warnings.add(issue('STAT_PAY_DATES', { province: f.province, dates: statDates.join(', ') }));
    }

    // Holiday-pay formulas look back 30 days (4 weeks), and whether a holiday is someone's usual
    // working day looks at the 9 weeks before it, so load enough history.
    const lookbackStart = holidays.length ? payWeekStart(addDays(periodStart, -70), tenant.payWeekStartDay) : periodStart;
    // A day's edges by the earliest and latest time zone in the province, so no punch is missed.
    const from = new Date(Math.min(...group.map((g) => startOfLocalDay(lookbackStart, g.timezone).getTime())));
    const to = new Date(Math.max(...group.map((g) => startOfLocalDay(periodEnd, g.timezone).getTime())));
    const punches = await tx.timePunch.findMany({
      where: { facilityId: { in: group.map((g) => g.id) }, status: 'APPROVED', clockOut: { not: null, gt: from }, clockIn: { lt: to }, ...(onlyUsers ? { userId: { in: [...onlyUsers] } } : {}), ...(positionIds ? { positionId: { in: positionIds } } : {}) },
      include: { shift: { include: { position: { select: { unpaidBreakMinutes: true } } } }, user: { include: { payRates: true } } },
    });
    const workRules = parseWorkRules(tenant.workRules);
    const deptOfPosition = new Map((await tx.position.findMany({ select: { id: true, departmentId: true } })).map((p) => [p.id, p.departmentId]));
    if (punches.length === 0) continue;

    const byUser = new Map<string, typeof punches>();
    for (const p of punches) byUser.set(p.userId, [...(byUser.get(p.userId) ?? []), p]);

    for (const [userId, ps] of byUser) {
      const user = ps[0]!.user;
      // Their main facility (most hours) gives the time zone for days and the cost centre for the export.
      const hoursAt = new Map<string, number>();
      for (const p of ps) hoursAt.set(p.facilityId, (hoursAt.get(p.facilityId) ?? 0) + (p.clockOut!.getTime() - p.clockIn.getTime()));
      const mainId = [...hoursAt.entries()].sort((a, b) => b[1] - a[1])[0]![0];
      const main = group.find((g) => g.id === mainId) ?? f;
      const rateFor = (positionId: string, localDate: string): Decimal => {
        const r = user.payRates
          .filter((pr) => pr.positionId === positionId && pr.effectiveFrom.toISOString().slice(0, 10) <= localDate && (!pr.effectiveTo || pr.effectiveTo.toISOString().slice(0, 10) >= localDate))
          .sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime())[0];
        if (!r) throw badRequest(`${user.firstName} ${user.lastName} has no pay rate for position ${positionId} on ${localDate}.`);
        return dec(r.hourlyRate);
      };
      // Punches with the shift's unpaid meal break taken out (when it wasn't punched), rule premiums,
      // and the call-in / call-back minimums: workRulePay.ts.
      const wr = workRuleIntervals(ps, { rules, workRules, deptOfPosition, timezone: main.timezone });
      const intervals = wr.intervals;
      // The days they worked, for their own pattern of work (is a holiday their usual working day?).
      const worked = new Set(ps.flatMap((p) => [localDate(p.clockIn, main.timezone), localDate(new Date(p.clockOut!.getTime() - 1), main.timezone)]));
      const works = (day: string) => usuallyWorks(worked, day);
      // Their premium days: the holiday as the law fixes it for them, plus the organization's observed weekday.
      const statSet = premiumDays(holidays, mode, works);
      const common = {
        intervals,
        timezone: main.timezone,
        payWeekStartDay: tenant.payWeekStartDay,
        rules,
        rateFor,
        statHolidays: statSet,
        completedYearsOfService: user.hireDate ? wholeYearsBetween(user.hireDate.toISOString().slice(0, 10), periodStart) : 0,
        vacationPayMode: tenant.vacationPayMode,
        rulePremiums: wr.rulePremiums(statSet),
      };
      // calculatePay clips to the period, so history punches don't leak into this period's pay.
      const result: PayResultWithExtras = calculatePay({ ...common, periodStart, weeks });
      result.warnings.forEach((w) => warnings.add(w));
      // Minimum call-in (reporting) pay and call-back minimums for shifts in this period.
      for (const t of wr.topUps(periodStart, periodEnd)) addEarning(result, { code: t.code, positionId: t.positionId, hours: new Decimal(t.hours), rate: rateFor(t.positionId, t.localDate), multiplier: new Decimal(t.multiplier) }, tenant.vacationPayMode);

      // Statutory holiday pay for each holiday in the period.
      if (holidays.length && formula) {
        const history = calculatePay({ ...common, periodStart: lookbackStart, weeks: Math.round((Date.parse(periodEnd) - Date.parse(lookbackStart)) / (7 * 86_400_000)) });
        const byDay = new Map([...history.dailyWages].map(([localDate, wages]) => [localDate, { localDate, wages, hoursWorked: history.dailyHours.get(localDate) ?? ZERO }]));
        // Paid leave of the organization's own types counts as wages for those days, as in the statutes' "wages earned".
        for (const d of leaveDays.filter((x) => x.userId === userId && x.rate && x.day >= lookbackStart && x.day < periodEnd)) {
          const e = byDay.get(d.day) ?? { localDate: d.day, wages: ZERO, hoursWorked: ZERO };
          byDay.set(d.day, { localDate: d.day, wages: e.wages.plus(cents(d.hours.mul(d.rate!))), hoursWorked: e.hoursWorked.plus(d.hours) });
        }
        const days: DailyEarnings[] = [...byDay.values()].sort((a, b) => a.localDate.localeCompare(b.localDate));
        const name = `${user.firstName} ${user.lastName}`;
        let missingHire = false;
        for (const h of holidays) {
          // Their holiday: the statutory day for them (the Fête nationale on a Sunday stays June 24 if they work Sundays).
          const day = personalDay(h, works);
          if (!inPeriod(day)) continue;
          // A day they worked or usually work: holiday pay as usual. Otherwise it's their day off,
          // and the province's rule (or the organization's choice where the law allows one) says what's owed.
          if (!worked.has(day) && !works(day)) {
            const { rule } = offDayRule(f.province, h.key, tenant.holidayOffDayRule);
            if (rule === 'NONE') continue;
            // A substitute day off is owed, unless the organization's observed weekday already gave them one.
            const weekdayOff = mode === 'NEXT_WEEKDAY' && !!h.weekdayOn && h.weekdayOn !== day && works(h.weekdayOn) && !worked.has(h.weekdayOn);
            if (rule === 'SUBSTITUTE' && !weekdayOff) warnings.add(issue('STAT_SUBSTITUTE_DAY', { name, holiday: h.name, holidayFr: h.nameFr ?? h.name, date: day, province: f.province }));
          }
          if (!user.hireDate) missingHire = true;
          const hp = statutoryHolidayPay(formula, day, user.hireDate?.toISOString().slice(0, 10) ?? '1900-01-01', days);
          if (hp.eligible && hp.amount.gt(0)) {
            result.lines.push({ code: 'STAT_HOLIDAY_PAY', positionId: null, hours: ZERO, rate: ZERO, multiplier: ZERO, amount: hp.amount });
            result.grossWages = result.grossWages.plus(hp.amount);
            // Vacation pay is a percentage of all wages, holiday pay included.
            const vac = cents(hp.amount.mul(result.vacationPercent).div(100));
            if (tenant.vacationPayMode === 'PAY_EACH_PERIOD' && vac.gt(0)) {
              const line = result.lines.find((l) => l.code === 'VACATION_PAY');
              if (line) line.amount = line.amount.plus(vac);
              else result.lines.push({ code: 'VACATION_PAY', positionId: null, hours: ZERO, rate: ZERO, multiplier: new Decimal(result.vacationPercent).div(100), amount: vac });
              result.vacationPay = result.vacationPay.plus(vac);
            } else {
              result.vacationAccrued = result.vacationAccrued.plus(vac);
            }
          }
        }
        if (missingHire) warnings.add(issue('NO_HIRE_DATE', { name }));
      }
      if (result.lines.length === 0) continue;
      results.push({ userId, facilityId: main.id, result });
      employees.push({
        userId,
        employeeNumber: user.employeeNumber,
        displayName: `${user.firstName} ${user.lastName}`,
        costCenter: main.costCenter,
        lines: result.lines,
      });
    }
  }

  // Late schedule-change premiums and standby pay (they can exist without punches in the period).
  const extras = await workRuleExtras(tx, { tenant, periodStart, periodEnd, onlyUsers, positionIds, facilities });
  for (const x of extras) {
    let target = results.find((r) => r.userId === x.userId);
    if (!target) {
      target = { userId: x.userId, facilityId: x.facilityId, result: { lines: [], totalHours: ZERO, grossWages: ZERO, vacationPercent: x.vacationPercent, vacationPay: ZERO, vacationAccrued: ZERO, dailyWages: new Map(), dailyHours: new Map(), warnings: [] } };
      results.push(target);
      const f = facilities.find((g) => g.id === x.facilityId);
      employees.push({ userId: x.userId, employeeNumber: x.employeeNumber, displayName: x.displayName, costCenter: f?.costCenter ?? null, lines: target.result.lines });
    }
    for (const l of x.lines) addEarning(target.result, l, tenant.vacationPayMode);
  }

  // Paid hours of the organization's own leave types (bereavement, jury duty…), day by day: each in the
  // period that holds it, or the one that holds its approval when that's later (leavePay.ts). At the
  // person's rate on the day, under the type's own export code when it has one. Built-in types keep
  // their own rules (vacation pay; time in lieu from the bank in pay runs).
  const due = new Map<string, { d: PaidLeaveDay; hours: Decimal }>();
  for (const d of leaveDays.filter((x) => x.payOn >= periodStart && x.payOn < periodEnd)) {
    if (!d.rate) {
      warnings.add(issue('LEAVE_NO_RATE', { name: d.person.name, leave: d.leave, leaveFr: d.leaveFr, date: d.day }));
      continue;
    }
    const k = `${d.requestId}|${d.positionId}|${d.rate.toString()}`;
    const x = due.get(k);
    if (x) x.hours = x.hours.plus(d.hours);
    else due.set(k, { d, hours: d.hours });
  }
  for (const { d, hours } of due.values()) {
    let target = results.find((x) => x.userId === d.userId);
    if (!target) {
      const facilityId = facilities[0]?.id ?? '';
      const f = facilities.find((g) => g.id === facilityId);
      const years = d.person.hireDate ? wholeYearsBetween(d.person.hireDate.toISOString().slice(0, 10), periodStart) : 0;
      target = { userId: d.userId, facilityId, result: { lines: [], totalHours: ZERO, grossWages: ZERO, vacationPercent: vacationPercent(resolveRules(f?.province ?? 'BC', periodStart, overrides), years), vacationPay: ZERO, vacationAccrued: ZERO, dailyWages: new Map(), dailyHours: new Map(), warnings: [] } };
      results.push(target);
      employees.push({ userId: d.userId, employeeNumber: d.person.employeeNumber, displayName: d.person.name, costCenter: f?.costCenter ?? null, lines: target.result.lines });
    }
    addEarning(target.result, { code: 'LEAVE_PAY', positionId: d.positionId, hours, rate: d.rate!, multiplier: new Decimal(1), exportCode: d.payCode }, tenant.vacationPayMode);
  }

  // Expense claims paid through the provider, as an untaxed amount (people with no hours too).
  for (const x of reimbursements) {
    if (!(x.amount > 0)) continue;
    let target = employees.find((e) => e.userId === x.userId);
    if (!target) {
      const u = await tx.user.findUnique({ where: { id: x.userId }, select: { firstName: true, lastName: true, employeeNumber: true } });
      if (!u) continue;
      // Their cost centre: where they last punched, else the organization's first facility.
      const last = await tx.timePunch.findFirst({ where: { userId: x.userId }, orderBy: { clockIn: 'desc' }, select: { facilityId: true } });
      const f = facilities.find((g) => g.id === last?.facilityId) ?? facilities[0];
      target = { userId: x.userId, employeeNumber: u.employeeNumber, displayName: `${u.firstName} ${u.lastName}`, costCenter: f?.costCenter ?? null, lines: [] };
      employees.push(target);
    }
    target.lines.push({ code: 'REIMBURSEMENT', positionId: null, hours: ZERO, rate: ZERO, multiplier: ZERO, amount: new Decimal(x.amount.toFixed(2)) });
  }

  const resolve = (key: PayCodeKey, positionId: string | null) =>
    tenant.payCodeMappings.find((m) => m.key === key && m.positionId === positionId)?.code ??
    tenant.payCodeMappings.find((m) => m.key === key && m.positionId === null)?.code ??
    null;

  const csv = buildPayrollCsv(employees, { resolve }, { start: periodStart, end: addDays(periodEnd, -1) }, exportOptions);
  return { csv, results, warnings: warnings.list() };
}
