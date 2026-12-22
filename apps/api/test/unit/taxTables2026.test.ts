import { describe, expect, it } from 'vitest';
import { bracketTax, calculateDeductions, type FederalTable, type ProvincialTable, type QuebecTable } from '../../src/services/payroll/tax.js';
import { STARTING_VALUES, startingNote } from '../../src/services/payroll/taxTables.js';

/**
 * The 2026 starting values against other figures the same publications print, so a mistyped number
 * shows: CRA's T4127, 123rd edition (July 1, 2026) for pay dates from July to December, the 2026
 * contribution tables in its 124th edition, and Finances Québec's 2026 parameters.
 */
const T = STARTING_VALUES[2026]!;
const fed = T.CA as FederalTable;
const qc = T.QC as QuebecTable;
const p = (j: string) => T[j] as ProvincialTable;
const cents = (n: number) => Math.round(n * 100 + 1e-6) / 100;

/** 123rd edition, table 8.1's constants K and KP: tax at rate R on all income A, less K, is the tax by bracket. */
const K: Record<string, number[]> = {
  CA: [0, 3804, 10241, 15685, 26024],
  AB: [0, 1224, 4309, 6160, 8628, 12331],
  BC: [0, 786, 3606, 5676, 9061, 13059, 22884],
  MB: [0, 917, 5567],
  NB: [0, 2407, 4501, 11286],
  NL: [0, 2591, 3753, 6943, 11410, 14263, 17117, 22823],
  NS: [0, 1909, 2976, 3784, 9283],
  NT: [0, 1431, 5247, 8436],
  NU: [0, 1674, 3906, 8442],
  ON: [0, 2210, 4376, 5876, 8076],
  PE: [0, 1347, 3407, 4497, 6464, 10464],
  SK: [0, 1091, 4207],
  YT: [0, 1522, 3745, 7193, 18193],
};

describe('2026 payroll tax tables (pay dates from July 1)', () => {
  it.each(Object.keys(K))('%s: the brackets give the constants CRA prints', (j) => {
    const { brackets } = p(j);
    const constants = brackets.map((b) => {
      const income = b.upTo ?? 2_000_000;
      return Math.round(b.rate * income - bracketTax(brackets, income).tax);
    });
    expect(constants).toEqual(K[j]);
  });

  it('the basic personal amounts are table 8.2’s, with BC’s and Newfoundland and Labrador’s credits from tables 8.11 and 8.14', () => {
    const basic = Object.fromEntries(Object.keys(K).filter((j) => j !== 'CA').map((j) => [j, p(j).basicPersonal]));
    // Manitoba and Yukon phase theirs out by formula: the table holds the full amount.
    expect(basic).toEqual({ AB: 22769, BC: 13216, MB: 15780, NB: 13664, NL: 15000, NS: 11932, NT: 18198, NU: 19659, ON: 12989, PE: 15000, SK: 20381, YT: 16452 });
    expect(cents(p('BC').brackets[0]!.rate * p('BC').basicPersonal)).toBe(811.46);
    expect(cents(p('NL').brackets[0]!.rate * p('NL').basicPersonal)).toBe(1305);
    expect(fed.cea).toBe(1501);
  });

  it('only British Columbia has a low-income reduction, and Ontario’s surtax and reduction are table 8.2’s', () => {
    expect(Object.keys(T).filter((j) => p(j).reduction)).toEqual(['BC']);
    expect(p('BC').reduction).toEqual({ amount: 805, rate: 0.0356, threshold: 25570, endsAt: 44952 });
    expect(p('ON').surtax).toEqual([{ threshold: 5818, rate: 0.2 }, { threshold: 7446, rate: 0.36 }]);
    expect(p('ON').ontarioReduction).toEqual({ basic: 300 });
  });

  it('British Columbia’s prorated reduction stops at $44,952 of income, though its formula would run on to $48,182', () => {
    const ytd = { gross: 0, pensionable: 0, cpp: 0, cpp2: 0, insurable: 0, ei: 0 };
    const { reduction, ...without } = p('BC');
    const tax = (gross: number, provincial: ProvincialTable) =>
      calculateDeductions({ gross, periodsPerYear: 1, federal: fed, provincial, ytd, federalClaim: null, provincialClaim: null, extraTax: 0, cppExempt: true, eiExempt: true }).provincialTax;
    expect(cents(tax(44952, without) - tax(44952, p('BC')))).toBe(115);
    expect(tax(44953, p('BC'))).toBe(tax(44953, without));
    expect(reduction).toBeDefined();
  });

  it('the rates give the yearly maximums CRA prints for CPP, QPP, EI and QPIP (124th edition, tables 8.24 to 8.29)', () => {
    const max = (c: { ympe: number; basicExemption: number }, rate: number) => cents((c.ympe - c.basicExemption) * rate);
    expect([max(fed.cpp, fed.cpp.rate), max(fed.cpp, fed.cpp.baseRate), cents((fed.cpp2.yampe - fed.cpp.ympe) * fed.cpp2.rate)]).toEqual([4230.45, 3519.45, 416]);
    expect([max(qc.qpp, qc.qpp.rate), max(qc.qpp, qc.qpp.baseRate), cents((qc.qpp2.yampe - qc.qpp.ympe) * qc.qpp2.rate)]).toEqual([4479.3, 3768.3, 416]);
    const { rate, maxInsurable, employerMultiplier } = fed.ei;
    expect([cents(maxInsurable * rate), cents(maxInsurable * rate * employerMultiplier)]).toEqual([1123.07, 1572.3]);
    expect([cents(maxInsurable * qc.eiRate), cents(maxInsurable * qc.eiRate * employerMultiplier)]).toEqual([895.7, 1253.98]);
    expect([cents(qc.qpip.maxInsurable * qc.qpip.employeeRate), cents(qc.qpip.maxInsurable * qc.qpip.employerRate)]).toEqual([442.9, 620.06]);
  });

  it('Quebec’s income tax is Finances Québec’s, and the health services fund’s top rate starts at $7.8 million', () => {
    expect(qc.brackets.map((b) => b.upTo)).toEqual([54345, 108680, 132245, null]);
    expect(qc.basicPersonal).toBe(18952);
    expect(qc.employmentDeduction.max).toBe(1450);
    expect(qc.employer!.hsf.maxFrom).toBe(7_800_000);
  });

  it('the three tables CRA prorated for July to December say from when they apply', () => {
    expect(Object.keys(T).filter((j) => p(j).from)).toEqual(['BC', 'PE', 'NL']);
    for (const j of ['BC', 'PE', 'NL']) expect(p(j).from).toBe('2026-07-01');
  });

  it('every starting note fits the console’s limit of 500 characters', () => {
    for (const j of Object.keys(T)) expect(startingNote(2026, j).length, j).toBeLessThanOrEqual(500);
  });
});
