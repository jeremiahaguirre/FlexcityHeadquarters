/**
 * Payroll tax tables: one per year and jurisdiction ("CA" = federal, CPP and EI).
 *
 * The starting values below are UNVERIFIED, copied from the publications named
 * beside them. 2026's are those for pay dates from July 1 to December 31: CRA's
 * July edition prorates what British Columbia, Newfoundland and Labrador and
 * Prince Edward Island changed during the year. A pay run can't be approved until FH staff compare
 * every number with CRA's T4127 "Payroll Deductions Formulas" for that year
 * (and the January / July editions when rates change mid-year) and mark the
 * table verified in the Dev console.
 */
import { isDeepStrictEqual } from 'node:util';
import { db, type Tx, platformDb } from '../../lib/db.js';
import type { FederalTable, ProvincialTable, QuebecTable } from './tax.js';

export const STARTING_VALUES: Record<number, Record<string, FederalTable | ProvincialTable | QuebecTable>> = {
  // Pay dates from July 1, 2026: CRA’s T4127, 123rd edition (July 1, 2026), tables 8.1 and 8.2; CPP, QPP, EI and QPIP: 124th edition, tables 8.24 to 8.29.
  2026: {
    CA: {
      cpp: { rate: 0.0595, basicExemption: 3500, ympe: 74600, baseRate: 0.0495 },
      cpp2: { rate: 0.04, yampe: 85000 },
      ei: { rate: 0.0163, maxInsurable: 68900, employerMultiplier: 1.4 },
      brackets: [
        { upTo: 58523, rate: 0.14 },
        { upTo: 117045, rate: 0.205 },
        { upTo: 181440, rate: 0.26 },
        { upTo: 258482, rate: 0.29 },
        { upTo: null, rate: 0.33 },
      ],
      basicPersonal: { max: 16452, min: 14829, phaseOutFrom: 181440, phaseOutTo: 258482 },
      cea: 1501,
    } satisfies FederalTable,
    BC: {
      from: '2026-07-01',
      brackets: [
        { upTo: 50363, rate: 0.0614 },
        { upTo: 100728, rate: 0.077 },
        { upTo: 115648, rate: 0.105 },
        { upTo: 140430, rate: 0.1229 },
        { upTo: 190405, rate: 0.147 },
        { upTo: 265545, rate: 0.168 },
        { upTo: null, rate: 0.205 },
      ],
      basicPersonal: 13216,
      reduction: { amount: 805, rate: 0.0356, threshold: 25570, endsAt: 44952 },
    } satisfies ProvincialTable,
    ON: {
      brackets: [
        { upTo: 53891, rate: 0.0505 },
        { upTo: 107785, rate: 0.0915 },
        { upTo: 150000, rate: 0.1116 },
        { upTo: 220000, rate: 0.1216 },
        { upTo: null, rate: 0.1316 },
      ],
      basicPersonal: 12989,
      surtax: [
        { threshold: 5818, rate: 0.2 },
        { threshold: 7446, rate: 0.36 },
      ],
      ontarioReduction: { basic: 300 },
      healthPremium: [
        { over: 20000, base: 0, rate: 0.06, max: 300 },
        { over: 36000, base: 300, rate: 0.06, max: 450 },
        { over: 48000, base: 450, rate: 0.25, max: 600 },
        { over: 72000, base: 600, rate: 0.25, max: 750 },
        { over: 200000, base: 750, rate: 0.25, max: 900 },
      ],
    } satisfies ProvincialTable,
    AB: {
      brackets: [
        { upTo: 61200, rate: 0.08 },
        { upTo: 154259, rate: 0.1 },
        { upTo: 185111, rate: 0.12 },
        { upTo: 246813, rate: 0.13 },
        { upTo: 370220, rate: 0.14 },
        { upTo: null, rate: 0.15 },
      ],
      basicPersonal: 22769,
    } satisfies ProvincialTable,
    MB: {
      brackets: [
        { upTo: 47000, rate: 0.108 },
        { upTo: 100000, rate: 0.1275 },
        { upTo: null, rate: 0.174 },
      ],
      basicPersonal: 15780,
    } satisfies ProvincialTable,
    SK: {
      brackets: [
        { upTo: 54532, rate: 0.105 },
        { upTo: 155805, rate: 0.125 },
        { upTo: null, rate: 0.145 },
      ],
      basicPersonal: 20381,
    } satisfies ProvincialTable,
    NB: {
      brackets: [
        { upTo: 52333, rate: 0.094 },
        { upTo: 104666, rate: 0.14 },
        { upTo: 193861, rate: 0.16 },
        { upTo: null, rate: 0.195 },
      ],
      basicPersonal: 13664,
    } satisfies ProvincialTable,
    NS: {
      brackets: [
        { upTo: 30995, rate: 0.0879 },
        { upTo: 61991, rate: 0.1495 },
        { upTo: 97417, rate: 0.1667 },
        { upTo: 157124, rate: 0.175 },
        { upTo: null, rate: 0.21 },
      ],
      basicPersonal: 11932,
    } satisfies ProvincialTable,
    PE: {
      from: '2026-07-01',
      brackets: [
        { upTo: 33928, rate: 0.095 },
        { upTo: 65820, rate: 0.1347 },
        { upTo: 106890, rate: 0.166 },
        { upTo: 142520, rate: 0.1762 },
        { upTo: 200000, rate: 0.19 },
        { upTo: null, rate: 0.21 },
      ],
      basicPersonal: 15000,
    } satisfies ProvincialTable,
    NL: {
      from: '2026-07-01',
      brackets: [
        { upTo: 44678, rate: 0.087 },
        { upTo: 89354, rate: 0.145 },
        { upTo: 159528, rate: 0.158 },
        { upTo: 223340, rate: 0.178 },
        { upTo: 285319, rate: 0.198 },
        { upTo: 570638, rate: 0.208 },
        { upTo: 1141275, rate: 0.213 },
        { upTo: null, rate: 0.218 },
      ],
      basicPersonal: 15000,
    } satisfies ProvincialTable,
    YT: {
      brackets: [
        { upTo: 58523, rate: 0.064 },
        { upTo: 117045, rate: 0.09 },
        { upTo: 181440, rate: 0.109 },
        { upTo: 500000, rate: 0.128 },
        { upTo: null, rate: 0.15 },
      ],
      basicPersonal: 16452,
    } satisfies ProvincialTable,
    NT: {
      brackets: [
        { upTo: 53003, rate: 0.059 },
        { upTo: 106009, rate: 0.086 },
        { upTo: 172346, rate: 0.122 },
        { upTo: null, rate: 0.1405 },
      ],
      basicPersonal: 18198,
    } satisfies ProvincialTable,
    NU: {
      brackets: [
        { upTo: 55801, rate: 0.04 },
        { upTo: 111602, rate: 0.07 },
        { upTo: 181439, rate: 0.09 },
        { upTo: null, rate: 0.115 },
      ],
      basicPersonal: 19659,
    } satisfies ProvincialTable,
    // Income tax: Finances Québec’s Parameters of the Personal Income Tax System for 2026, table 3. Employer: Revenu Québec’s 2026 rates.
    QC: {
      qpp: { rate: 0.063, basicExemption: 3500, ympe: 74600, baseRate: 0.053 },
      qpp2: { rate: 0.04, yampe: 85000 },
      qpip: { employeeRate: 0.0043, employerRate: 0.00602, maxInsurable: 103000 },
      eiRate: 0.013,
      federalAbatement: 0.165,
      brackets: [
        { upTo: 54345, rate: 0.14 },
        { upTo: 108680, rate: 0.19 },
        { upTo: 132245, rate: 0.24 },
        { upTo: null, rate: 0.2575 },
      ],
      basicPersonal: 18952,
      employmentDeduction: { rate: 0.06, max: 1450 },
      employer: {
        hsf: { publicRate: 0.0426, minRate: 0.0165, maxRate: 0.0426, minUpTo: 1_000_000, maxFrom: 7_800_000 },
        cntRate: 0.0006,
        wsdrf: { rate: 0.01, threshold: 2_000_000 },
      },
    } satisfies QuebecTable,
  },
  // CRA’s T4127, 124th edition (January 1, 2027), chapters 2, 4 and 8. T4127 has no low-income reduction for New Brunswick.
  2027: {
    CA: {
      cpp: { rate: 0.0575, basicExemption: 3500, ympe: 76700, baseRate: 0.0475 },
      cpp2: { rate: 0.04, yampe: 87400 },
      ei: { rate: 0.0164, maxInsurable: 70800, employerMultiplier: 1.4 },
      brackets: [
        { upTo: 60044, rate: 0.14 },
        { upTo: 120088, rate: 0.205 },
        { upTo: 186157, rate: 0.26 },
        { upTo: 265203, rate: 0.29 },
        { upTo: null, rate: 0.33 },
      ],
      basicPersonal: { max: 16879, min: 15214, phaseOutFrom: 186157, phaseOutTo: 265203 },
      cea: 1540,
    } satisfies FederalTable,
    BC: {
      brackets: [
        { upTo: 50363, rate: 0.056 },
        { upTo: 100728, rate: 0.077 },
        { upTo: 115648, rate: 0.105 },
        { upTo: 140430, rate: 0.1229 },
        { upTo: 190405, rate: 0.147 },
        { upTo: 265545, rate: 0.168 },
        { upTo: null, rate: 0.205 },
      ],
      basicPersonal: 13216,
      reduction: { amount: 690, rate: 0.0356, threshold: 25570 },
    } satisfies ProvincialTable,
    ON: {
      brackets: [
        { upTo: 55023, rate: 0.0505 },
        { upTo: 110049, rate: 0.0915 },
        { upTo: 150000, rate: 0.1116 },
        { upTo: 220000, rate: 0.1216 },
        { upTo: null, rate: 0.1316 },
      ],
      basicPersonal: 13261,
      surtax: [
        { threshold: 5940, rate: 0.2 },
        { threshold: 7603, rate: 0.36 },
      ],
      ontarioReduction: { basic: 306 },
      healthPremium: [
        { over: 20000, base: 0, rate: 0.06, max: 300 },
        { over: 36000, base: 300, rate: 0.06, max: 450 },
        { over: 48000, base: 450, rate: 0.25, max: 600 },
        { over: 72000, base: 600, rate: 0.25, max: 750 },
        { over: 200000, base: 750, rate: 0.25, max: 900 },
      ],
    } satisfies ProvincialTable,
    AB: {
      brackets: [
        { upTo: 62424, rate: 0.08 },
        { upTo: 157344, rate: 0.1 },
        { upTo: 188813, rate: 0.12 },
        { upTo: 251750, rate: 0.13 },
        { upTo: 377625, rate: 0.14 },
        { upTo: null, rate: 0.15 },
      ],
      basicPersonal: 23225,
    } satisfies ProvincialTable,
    MB: {
      brackets: [
        { upTo: 47000, rate: 0.108 },
        { upTo: 100000, rate: 0.1275 },
        { upTo: null, rate: 0.174 },
      ],
      basicPersonal: 15780,
    } satisfies ProvincialTable,
    SK: {
      brackets: [
        { upTo: 55950, rate: 0.105 },
        { upTo: 159856, rate: 0.125 },
        { upTo: null, rate: 0.145 },
      ],
      basicPersonal: 21411,
    } satisfies ProvincialTable,
    NB: {
      brackets: [
        { upTo: 53693, rate: 0.094 },
        { upTo: 107388, rate: 0.14 },
        { upTo: 198902, rate: 0.16 },
        { upTo: null, rate: 0.195 },
      ],
      basicPersonal: 14019,
    } satisfies ProvincialTable,
    NS: {
      brackets: [
        { upTo: 32080, rate: 0.0879 },
        { upTo: 64160, rate: 0.1495 },
        { upTo: 100827, rate: 0.1667 },
        { upTo: 162624, rate: 0.175 },
        { upTo: null, rate: 0.21 },
      ],
      basicPersonal: 12350,
    } satisfies ProvincialTable,
    PE: {
      brackets: [
        { upTo: 33928, rate: 0.095 },
        { upTo: 65820, rate: 0.1347 },
        { upTo: 106890, rate: 0.166 },
        { upTo: 142520, rate: 0.1762 },
        { upTo: 200000, rate: 0.19 },
        { upTo: null, rate: 0.2 },
      ],
      basicPersonal: 15000,
    } satisfies ProvincialTable,
    NL: {
      brackets: [
        { upTo: 46152, rate: 0.087 },
        { upTo: 92303, rate: 0.145 },
        { upTo: 164792, rate: 0.158 },
        { upTo: 230710, rate: 0.178 },
        { upTo: 294734, rate: 0.198 },
        { upTo: 589469, rate: 0.208 },
        { upTo: 1178938, rate: 0.213 },
        { upTo: null, rate: 0.218 },
      ],
      basicPersonal: 15495,
    } satisfies ProvincialTable,
    YT: {
      brackets: [
        { upTo: 60044, rate: 0.064 },
        { upTo: 120088, rate: 0.09 },
        { upTo: 186157, rate: 0.109 },
        { upTo: 500000, rate: 0.128 },
        { upTo: null, rate: 0.15 },
      ],
      basicPersonal: 16879,
    } satisfies ProvincialTable,
    NT: {
      brackets: [
        { upTo: 54381, rate: 0.059 },
        { upTo: 108765, rate: 0.086 },
        { upTo: 176827, rate: 0.122 },
        { upTo: null, rate: 0.1405 },
      ],
      basicPersonal: 18672,
    } satisfies ProvincialTable,
    NU: {
      brackets: [
        { upTo: 57252, rate: 0.04 },
        { upTo: 114503, rate: 0.07 },
        { upTo: 186156, rate: 0.09 },
        { upTo: null, rate: 0.115 },
      ],
      basicPersonal: 20170,
    } satisfies ProvincialTable,
    // QPP, QPIP and EI: T4127, tables 8.3 to 8.8. Income tax: Finances Québec, Parameters of the Personal
    // Income Tax System for 2027, table 3. Employer: health services fund, Revenu Québec’s changes for 2027; labour standards, CQLR c. N-1.1, r. 5; workforce skills, CQLR c. D-8.3.
    QC: {
      qpp: { rate: 0.063, basicExemption: 3500, ympe: 76700, baseRate: 0.053 },
      qpp2: { rate: 0.04, yampe: 87400 },
      qpip: { employeeRate: 0.0043, employerRate: 0.00602, maxInsurable: 106000 },
      eiRate: 0.0129,
      federalAbatement: 0.165,
      brackets: [
        { upTo: 56055, rate: 0.14 },
        { upTo: 112105, rate: 0.19 },
        { upTo: 136410, rate: 0.24 },
        { upTo: null, rate: 0.2575 },
      ],
      basicPersonal: 19549,
      employmentDeduction: { rate: 0.06, max: 1495 },
      employer: {
        hsf: { publicRate: 0.0426, minRate: 0.0165, maxRate: 0.0426, minUpTo: 1_000_000, maxFrom: 7_800_000 },
        cntRate: 0.0006,
        wsdrf: { rate: 0.01, threshold: 2_000_000 },
      },
    } satisfies QuebecTable,
  },
};

const NOT_MODELLED = 'Not modelled: Manitoba’s and Yukon’s phase-out of the basic personal amount for high earners, Alberta’s extra credit on large claims (K5P), Yukon’s employment credit (K4P), and provincial credits for dependants beyond the TD1 claim amount.';
const NOTES: Record<number, { other: string; QC: string }> = {
  2026: {
    other: `Unverified. Copied from CRA’s T4127, 123rd edition (July 1, 2026): compare every number before verifying. A table with a “from” date holds figures prorated for July to December. ${NOT_MODELLED}`,
    QC: 'Unverified. QPP, QPIP and EI: CRA’s T4127, 124th edition, tables 8.24 to 8.29. Thresholds, basic amount and maximum deduction: Finances Québec’s 2026 parameters. Still to compare with TP-1015.F and TPZ-1015.R for 2026: the four tax rates, the 6% employment deduction and the employer’s contributions.',
  },
  2027: {
    other: `Unverified. Copied from CRA’s T4127, 124th edition (January 1, 2027): compare every number before verifying. ${NOT_MODELLED} Also not modelled: the flat 15% on a bonus when the year’s taxable income is $5,000 or less.`,
    QC: 'Unverified. QPP, QPIP and EI: CRA’s T4127, 124th edition. Income tax: Finances Québec’s 2027 parameters. Health services fund: Revenu Québec’s changes for 2027. Still to compare with TP-1015.F and TPZ-1015.R for 2027: the four tax rates and the 6% employment deduction (2026’s, kept), and the labour standards (0.06%) and workforce skills (1% over $2 million) rates, taken from the regulations.',
  },
};
export const startingNote = (year: number, jurisdiction: string) => NOTES[year]?.[jurisdiction === 'QC' ? 'QC' : 'other'] ?? 'Unverified starting values. Compare every number with the year’s publications before verifying.';

/** Adds this year's starting tables (unverified) if they aren't there yet. */
export async function ensureTaxTables(tx: Tx, year: number) {
  for (const [jurisdiction, data] of Object.entries(STARTING_VALUES[year] ?? {})) {
    const row = await tx.payrollTaxTable.findUnique({ where: { year_jurisdiction: { year, jurisdiction } } });
    if (!row) {
      await tx.payrollTaxTable.create({ data: { year, jurisdiction, data: data as object, note: startingNote(year, jurisdiction) } });
      continue;
    }
    // A table not yet verified gets any parts added since it was created (a verified one is never touched).
    const current = row.data as Record<string, unknown>;
    const same = Object.entries(data).every(([k, v]) => !(k in current) || isDeepStrictEqual(current[k], JSON.parse(JSON.stringify(v))));
    // `from` describes the starting figures, so it isn't put on others.
    const missing = Object.entries(data).filter(([k]) => !(k in current) && (k !== 'from' || same));
    if (row.verifiedAt || !missing.length) continue;
    // Its note says so: whoever verifies the table has to know which numbers nobody typed or checked.
    // A note someone typed is kept behind it.
    const starting = startingNote(year, jurisdiction);
    const old = row.note ?? '';
    const note = (same ? `${starting} ${old.startsWith(starting) ? old.slice(starting.length).trim() : old}` : `Added from the unverified starting values: ${missing.map(([k]) => k).join(', ')}. ${old}`).trim().slice(0, 2000);
    // Only as it was read: someone may be verifying or correcting it right now.
    await tx.payrollTaxTable.updateMany({ where: { id: row.id, verifiedAt: null, updatedAt: row.updatedAt }, data: { data: { ...current, ...Object.fromEntries(missing) } as object, note } });
  }
}

export interface LoadedTables {
  federal: { data: FederalTable; verified: boolean } | null;
  provincial: Map<string, { data: ProvincialTable; verified: boolean }>;
  quebec: { data: QuebecTable; verified: boolean } | null;
}

export async function loadTaxTables(tx: Tx, year: number): Promise<LoadedTables> {
  // The tables are global reference data: only FH's side (no city chosen) may add them, so the
  // starting values are added outside this city's transaction (db/rls.sql, global_read).
  await ensureTaxTables(platformDb(), year);
  const rows = await tx.payrollTaxTable.findMany({ where: { year } });
  const fed = rows.find((r) => r.jurisdiction === 'CA');
  return {
    federal: fed ? { data: fed.data as unknown as FederalTable, verified: !!fed.verifiedAt } : null,
    quebec: (() => {
      const qc = rows.find((r) => r.jurisdiction === 'QC');
      return qc ? { data: qc.data as unknown as QuebecTable, verified: !!qc.verifiedAt } : null;
    })(),
    provincial: new Map(rows.filter((r) => r.jurisdiction !== 'CA' && r.jurisdiction !== 'QC').map((r) => [r.jurisdiction, { data: r.data as unknown as ProvincialTable, verified: !!r.verifiedAt }])),
  };
}
