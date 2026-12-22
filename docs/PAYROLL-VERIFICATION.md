# Payroll rules: how they're checked

Payroll touches tax and employment-standards law, so rates and rules are **data that FH verifies**,
not code anyone assumes is right.

## Tax and contributions (yearly)

| What | Source to compare with | Where | Gate |
| --- | --- | --- | --- |
| Federal tax, CPP/CPP2, EI | CRA T4127 *Payroll Deductions Formulas* (January and July editions) | Dev console, Payroll tax tables, `CA` | A pay run can't be approved until the year's table is marked verified by FH, with the source recorded |
| Provincial and territorial tax (all 13) | T4127 provincial sections | Each province's table | Same |
| Quebec: QPP/QPP2, QPIP, Quebec tax, employer contributions | Revenu Québec TP-1015.F, TPZ-1015.R, QPIP rate notice | `QC` table | Same |

**Starting values.** `apps/api/src/services/payroll/taxTables.ts` gives each year's tables unverified numbers to
start from. The note of a 2027 table says where its numbers came from, until FH verifies the table: the note then
names what it was checked against.

- **2027:** copied from CRA's T4127, 124th edition (January 1, 2027), and for Quebec income tax from Finances
  Québec's *Parameters of the Personal Income Tax System for 2027*. `apps/api/test/unit/taxTables2027.test.ts`
  checks the rate tables, basic amounts and contributions against the constants, credits and yearly maximums that
  CRA prints, and holds the other figures (Ontario's surtax, reduction and health premium, the Canada employment
  amount, Quebec's thresholds, basic amount and maximum deduction) to what the publications say. FH still
  compares every number before verifying, and again if CRA publishes a July edition.
- **Quebec 2027, still open:** compare the four tax rates and the 6% employment deduction with TP-1015.F, and add
  the employer's contributions (health services fund, labour standards, workforce skills) from TPZ-1015.R.
  Until they are added, the Dev console refuses to verify the table, so no Quebec pay run dated 2027 can be approved.
- **2026:** entered from memory, and not compared with CRA's 2026 editions. Newfoundland and Labrador's basic
  personal amount is wrong: $13,094 from January 1, 2026, not $11,288. British Columbia's lowest rate (5.06%),
  Newfoundland and Labrador's and Nova Scotia's brackets, Prince Edward Island's missing $200,000 bracket, and
  the basic amounts of Nova Scotia, Prince Edward Island and Saskatchewan differ from the 2026 figures in the
  124th edition (tables 8.22 and 8.23). Quebec's QPP rate is 6.40% (base 5.40%); tables 8.24 and 8.25 give 6.30%
  (base 5.30%). Check these first.
- **Not modelled:** Manitoba's and Yukon's phase-out of the basic personal amount for high earners, Alberta's
  extra credit on large claims (K5P), Yukon's employment credit (K4P), provincial credits for dependants
  beyond the TD1 claim amount, and the flat 15% (10% in Quebec) on a bonus when the year's taxable income with it is
  $5,000 or less. TD1 amounts typed on a pay profile are used as they are: without a new TD1, CRA asks the employer to index
  them each January, so payroll staff update them by hand.

Method follows T4127 option 1 (annualize, compute, divide by pay periods). Bonuses, retroactive pay
and vacation payouts use T4127's bonus method: the tax on (regular pay × periods + the lump sum)
minus the tax on (regular pay × periods); on an off-cycle run the person's last regular pay is the
estimate (`apps/api/src/services/payroll/lumpSum.ts`). Unit tests check the method on round numbers
(`apps/api/test/unit/tax.test.ts`, `services.test.ts`); integration tests check each pay run end to
end, including Quebec (`quebec.test.ts`), benefits (`benefits.test.ts`), and salaries, one-time items,
off-cycle runs and court orders (`fullPayroll.test.ts`).

## Employment standards

Overtime, rest periods, statutory holidays and young-worker rules are per province
(`apps/api/src/services/compliance/provincialRules.ts`), each marked `verified: false` until
employment counsel reviews it against [COMPLIANCE.md](COMPLIANCE.md). Collective-agreement
overrides apply on top. Until then every pay run shows a warning.

## Benefits and deductions

Pension (RPP) and union dues reduce taxable income; employer-paid taxable benefits are taxed and
pensionable but not insurable; amounts go on T4 boxes 20, 40 and 44 (RL-1 D, F, L). Tested in
`benefits.test.ts`.

## Salaries, one-time items and orders

- **Salaried staff** get the annual amount ÷ pay periods, prorated by days when a salary starts or
  ends inside the period; overtime is added only for those marked overtime-eligible.
- **One-time items** on a draft run: bonus, retro pay, vacation payout (bonus method), allowance and
  other earnings (regular pay), reimbursements (not taxable, not insurable, added to net), recoveries
  and other deductions (after tax).
- **Court and CRA orders** (support orders, garnishments, requirements to pay) are taken after tax,
  never above the order's share of net pay (50% unless set otherwise) or the total still owed, and
  credited to "orders payable" in the journal for the city to remit to the payee. Provincial
  exemption rules vary: confirm each order's limit against the order itself.

## Controls around paying people

Two-person approval and a passkey to release pay (on by default). The approval pays exactly what
was prepared and reviewed: if a rate, salary, hours or deduction changed since, it is refused
until the run is recalculated, and whoever recalculates it or adds a one-time item becomes its
preparer. While two people are required, nobody changes their own pay rate, salary or tax profile
through HR's screens. A run whose deposit file was created or sent can't be voided (mark it paid
and correct it in the next run). A bank account change is
verified by someone other than whoever entered it, and never by the account holder; edited
approved punches go back for approval; pay files are audited and SINs are only unsealed into
filing files, with a passkey.

## Before the first live pay run

1. FH verifies the year's federal and provincial tables against T4127 (record the edition).
2. Employment counsel reviews the province's rules; flip `verified`.
3. Run a parallel payroll (the old system and FH side by side) for at least two pay periods and
   reconcile every statement to the cent.
