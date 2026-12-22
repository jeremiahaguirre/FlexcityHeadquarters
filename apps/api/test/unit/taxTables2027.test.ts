import { describe, expect, it } from 'vitest';
import { bracketTax, hsfRate, type FederalTable, type ProvincialTable, type QuebecTable } from '../../src/services/payroll/tax.js';
import { STARTING_VALUES, startingNote } from '../../src/services/payroll/taxTables.js';

/**
 * The 2027 starting values against other figures the same publications print, so a mistyped number
 * shows: CRA's T4127, 124th edition (January 1, 2027), and Finances Québec's 2027 parameters.
 */
const T = STARTING_VALUES[2027]!;
const fed = T.CA as FederalTable;
const qc = T.QC as QuebecTable;
const cents = (n: number) => Math.round(n * 100 + 1e-6) / 100;

/** Table 8.1's constants K and KP: tax at rate R on all income A, less K, is the tax by bracket. */
const K: Record<string, number[]> = {
  CA: [0, 3903, 10508, 16092, 26701],
  AB: [0, 1248, 4395, 6283, 8801, 12577],
  BC: [0, 1058, 3878, 5948, 9332, 13331, 23156],
  MB: [0, 917, 5567],
  NB: [0, 2470, 4618, 11579],
  NL: [0, 2677, 3877, 7173, 11787, 14734, 17681, 23576],
  NS: [0, 1976, 3080, 3917, 9608],
  NT: [0, 1468, 5384, 8655],
  NU: [0, 1718, 4008, 8662],
  ON: [0, 2256, 4468, 5968, 8168],
  PE: [0, 1347, 3407, 4497, 6464, 8464],
  SK: [0, 1119, 4316],
  YT: [0, 1561, 3843, 7380, 18380],
};

/** Tables 8.9 to 8.20, claim code 1: the credit on the basic personal amount (K1, K1P). */
const K1: Record<string, number> = {
  AB: 1858, BC: 740.1, MB: 1704.24, NB: 1317.79, NL: 1348.07, NS: 1085.57,
  NT: 1101.65, NU: 806.8, ON: 669.68, PE: 1425, SK: 2248.16,
};

describe('2027 payroll tax tables', () => {
  it('covers the federal table, every province and territory, and Quebec', () => {
    expect(Object.keys(T).sort()).toEqual(Object.keys(STARTING_VALUES[2026]!).sort());
  });

  it.each(Object.keys(K))('%s: the brackets give the constants CRA prints', (j) => {
    const { brackets } = T[j] as ProvincialTable;
    const constants = brackets.map((b) => {
      const income = b.upTo ?? 2_000_000;
      return Math.round(b.rate * income - bracketTax(brackets, income).tax);
    });
    expect(constants).toEqual(K[j]);
  });

  it.each(Object.keys(K1))('%s: the basic personal amount gives the credit CRA prints', (j) => {
    const p = T[j] as ProvincialTable;
    expect(cents(p.brackets[0]!.rate * p.basicPersonal)).toBe(K1[j]);
  });

  it('federal and Yukon: the basic personal amount, its credit and its phase-out', () => {
    expect(cents(fed.brackets[0]!.rate * fed.basicPersonal.max)).toBe(2363.06);
    expect((T.YT as ProvincialTable).basicPersonal).toBe(fed.basicPersonal.max);
    // T4127 chapter 2: $1,665 falling over $79,046.
    expect(fed.basicPersonal.max - fed.basicPersonal.min).toBe(1665);
    expect(fed.basicPersonal.phaseOutTo - fed.basicPersonal.phaseOutFrom).toBe(79046);
  });

  it('the rates give the yearly maximums CRA prints for CPP, QPP, EI and QPIP (tables 8.3 to 8.8)', () => {
    const max = (c: { ympe: number; basicExemption: number }, rate: number) => cents((c.ympe - c.basicExemption) * rate);
    expect([max(fed.cpp, fed.cpp.rate), max(fed.cpp, fed.cpp.baseRate), cents((fed.cpp2.yampe - fed.cpp.ympe) * fed.cpp2.rate)]).toEqual([4209, 3477, 428]);
    expect([max(qc.qpp, qc.qpp.rate), max(qc.qpp, qc.qpp.baseRate), cents((qc.qpp2.yampe - qc.qpp.ympe) * qc.qpp2.rate)]).toEqual([4611.6, 3879.6, 428]);
    const { rate, maxInsurable, employerMultiplier } = fed.ei;
    expect([cents(maxInsurable * rate), cents(maxInsurable * rate * employerMultiplier)]).toEqual([1161.12, 1625.57]);
    expect([cents(maxInsurable * qc.eiRate), cents(maxInsurable * qc.eiRate * employerMultiplier)]).toEqual([913.32, 1278.65]);
    expect([cents(qc.qpip.maxInsurable * qc.qpip.employeeRate), cents(qc.qpip.maxInsurable * qc.qpip.employerRate)]).toEqual([455.8, 638.12]);
  });

  it('British Columbia’s reduction ends at the income CRA prints ($44,952)', () => {
    const r = (T.BC as ProvincialTable).reduction!;
    expect(Math.round(r.threshold + r.amount / r.rate)).toBe(44952);
  });

  it('the figures CRA prints only once: the employment amount, and Ontario’s surtax, reduction and health premium', () => {
    const on = T.ON as ProvincialTable;
    expect(fed.cea).toBe(1540);
    // V1, S and V2 in chapter 4, step 5.
    expect(on.surtax).toEqual([{ threshold: 5940, rate: 0.2 }, { threshold: 7603, rate: 0.36 }]);
    expect(on.ontarioReduction).toEqual({ basic: 306 });
    expect(on.healthPremium!.map((p) => [p.over, p.base, p.rate, p.max])).toEqual([
      [20000, 0, 0.06, 300],
      [36000, 300, 0.06, 450],
      [48000, 450, 0.25, 600],
      [72000, 600, 0.25, 750],
      [200000, 750, 0.25, 900],
    ]);
  });

  it('Quebec’s income tax: Finances Québec’s amounts, with 2026’s rates until TP-1015.F is checked', () => {
    expect(qc.brackets).toEqual([{ upTo: 56055, rate: 0.14 }, { upTo: 112105, rate: 0.19 }, { upTo: 136410, rate: 0.24 }, { upTo: null, rate: 0.2575 }]);
    expect(qc.basicPersonal).toBe(19549);
    expect(qc.employmentDeduction).toEqual({ rate: 0.06, max: 1495 });
    expect(qc.federalAbatement).toBe(0.165);
  });

  it('every starting note fits the console’s limit of 500 characters', () => {
    for (const j of Object.keys(T)) expect(startingNote(2027, j).length, j).toBeLessThanOrEqual(500);
  });

  it('Quebec’s employer contributions: Revenu Québec’s health services fund table for 2027, and the regulations’ two rates', () => {
    const { hsf, cntRate, wsdrf } = qc.employer!;
    expect([hsf.publicRate, hsf.minRate, hsf.maxRate, hsf.minUpTo, hsf.maxFrom]).toEqual([0.0426, 0.0165, 0.0426, 1_000_000, 7_800_000]);
    // Its formula between the two, as a percentage: 1.2662 + 0.3838 × payroll ÷ 1,000,000.
    for (const payroll of [1_000_001, 2_500_000, 5_000_000, 7_799_999]) expect(hsfRate(hsf, payroll, 'private') * 100).toBeCloseTo(1.2662 + (0.3838 * payroll) / 1e6, 3);
    expect(cntRate).toBe(0.0006);
    expect(wsdrf).toEqual({ rate: 0.01, threshold: 2_000_000 });
  });
});
