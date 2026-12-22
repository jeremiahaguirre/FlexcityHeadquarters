# Security and legal audit

**Date:** 9 November 2026
**Scope:** the FlexcityHeadquarters API (`apps/api`), web app (`apps/web`), marketing site (`apps/site`), database schema and row-level security, CI, and the product's fit with Canadian federal, provincial and municipal law.
**Method:** code and configuration review, automated tests added for each control, dependency audit, and a legal mapping by jurisdiction.

> **Not legal advice.** This is an engineering review written to help counsel. Every legal statement here should be confirmed by a Canadian lawyer before a contract is signed or the product goes live. Items marked **[verify]** are ones where the law has changed recently or the reviewer was unsure.

---

## 1. Summary

The application's design is strong on privacy:

- Each city's data is isolated by the database's row-level security.
- Sensitive records (incident narratives, union content, SINs, bank account numbers, employee documents, messages, résumés, Trust evidence, and city SSO, webhook and bank credentials) are encrypted.
- Audit logs cannot be edited.
- Decisions about people are always made by a person.

This audit fixed four security gaps and added one legal capability. The remaining work is mostly operational (hosting, backups, monitoring) and contractual (agreements, privacy impact assessments, an accessibility conformance report). Those can't be done in code.

| | Count |
| --- | --- |
| Fixed during this audit | 6 |
| Open, high priority before launch | 6 |
| Open, medium | 8 |
| For counsel | 12 |

---

## 2. Fixed during this audit

| # | Finding | Fix | Commit |
| --- | --- | --- | --- |
| F1 | A terminated, deactivated or erasure-restricted person kept a valid access token for up to 15 minutes. | Every request checks the person is still active (30-second cache, cleared when HR changes their status). | `6bfa28f` |
| F2 | The API sent no anti-framing or content-security headers; the web app could be framed (clickjacking). | API: `X-Frame-Options: DENY`, `default-src 'none'; frame-ancestors 'none'`, CORP, HSTS in production. Web: `frame-ancestors 'none'`, `base-uri`, `form-action`, `object-src`, HSTS in production. | `6bfa28f` |
| F3 | Nothing stopped a future table holding city data from shipping without row-level security. | A test reads the schema and fails if any table with a `tenantId` lacks enabled and forced RLS, or if the app role can update or delete the audit logs. | `a76f3e0` |
| F4 | Known vulnerabilities in Express (body-parser, path-to-regexp, qs) and SimpleWebAuthn (attestation chain). | Upgraded to Express 4.22.3 and SimpleWebAuthn 13.3.3. Dependabot and a CI audit step added. | `f54c292` |
| F5 | No way to gather a person's records for a privacy access or freedom-of-information request. | HR can export everything held about a person (union content and sealed narratives excluded and listed), with a fresh sign-in, logged. | `beb6213` |
| F6 | Three tests failed or passed depending on the time of day. | Test shifts now start at a fixed hour. | `7e7ca48` |

---

## 3. Open findings

Severity reflects risk to cities and their staff if the product launched today.

### High: before the first city goes live

| # | Finding | Recommendation |
| --- | --- | --- |
| H1 | **Fixed.** Multi-factor sign-in was offered (passkeys) but not required. Now the Dev console always needs a passkey after the password in production, and a fresh passkey confirmation (within 10 minutes) for its most sensitive actions (pre-authorized debit set-up and files, books settings, closing a city, payroll table verification). Each city chooses which access levels need one, and new cities start with HR. Cities can also sign in with Microsoft Entra ID (OpenID Connect) or SAML 2.0: existing accounts only, each bound to its directory identity on first use (an HR administrator’s only from their own recent sign-in with a second factor, and only a whole-organization HR administrator, after a recent sign-in with a second factor, can change the provider), every response tied to the browser that asked for it, and it can be made the only way in (passwords stay for the people who can change that setting). The identity provider's MFA counts when it reports it or HR confirms it's always enforced. | Make sure each Dev console admin sets up a passkey on their first sign-in. Cities using SSO should enforce MFA at their identity provider. |
| H2 | **Next.js 14.2.15 has a critical advisory** (Server Actions denial of service; dev-server information exposure). Exposure is low: the app uses no Server Actions and the dev server is never deployed. | **Fixed (Nov 10, 2026):** both apps on Next.js 15.5.29; `npm audit` reports no vulnerabilities. |
| H3 | **Zod 3 has a high advisory** (memory exhaustion on oversized constrained collections). Mitigated: request bodies are capped at 100 KB and lists have maximum lengths. | **Fixed (Nov 10, 2026):** API on Zod 4.6.7. |
| H4 | **Fixed.** Sign-in rate limiting was in memory per server. In production it's now kept in the database and shared by every API instance, so restarts don't reset it. | Keep the WAF rate rules as a second layer. |
| H5 | **No production hosting, backups or monitoring exist yet.** The app is ready for `ca-central-1` and refuses non-Canadian regions, but nothing is deployed. | Follow [SECURITY-OPERATIONS.md](SECURITY-OPERATIONS.md): encrypted, immutable backups with tested restores, centralised logs and alerts, WAF. |
| H6 | **Employment-standards rule values are unreviewed** (`verified: false` everywhere; payroll shows a warning). | Have Canadian employment counsel review `provincialRules.ts` against [COMPLIANCE.md](COMPLIANCE.md) before any production payroll. |

### Medium

| # | Finding | Recommendation |
| --- | --- | --- |
| M1 | **Fixed.** Signed discipline records now keep a SHA-256 fingerprint of exactly what was signed (and of the signature image); each view recomputes it and shows whether the record is unchanged. Policy acknowledgements record a fingerprint of the policy text. | Keep the audit log (append-only) as the second copy of each fingerprint. |
| M2 | **Fixed.** The records export also comes as a printable PDF (English or French): cover page with what's excluded, contents, every record grouped by kind, page numbers and a confidentiality footer. Logged like the data export. | Review and sever third-party information before release, as before. |
| M3 | No published Accessibility Conformance Report (VPAT 2.5 / EN 301 549). Ontario and BC municipalities increasingly require one in procurement. | Commission an independent WCAG 2.1 AA audit and publish the ACR. |
| M4 | Subprocessors (email, push notifications, error tracking) are not chosen or listed. | Choose Canadian-hosted or contractually bound providers; publish a subprocessor list; include it in privacy impact assessments. |
| M5 | **Fixed.** Every page now carries a nonce-based content security policy (`script-src 'nonce-…' 'strict-dynamic'`, plus `object-src 'none'`, `frame-ancestors 'none'`, `base-uri` and `form-action` limits). A browser test confirms injected inline scripts and event handlers are refused, and that no page logs a violation. | Watch for violations after each Next.js upgrade; consider a `report-to` endpoint once monitoring exists. |
| M6 | The Dev console has no IP allow-list. | Restrict `/api/platform` to the company VPN or known IPs at the load balancer. |
| M9 | **Fixed.** FH staff could read personal information outside the app: the email sender printed every email (names, children's names, sign-in links that open the account) to the server log, sent emails kept those contents in the database, and database errors logged the failed query's data. Now emails are logged as a masked address and a length only, sent and abandoned emails keep no contents, and errors are logged as their code, first line and stack. The Dev console itself shows a city's setup, counts and its HR administrators' work contacts, never employee records; a test walks every Dev console screen to check. | Database access in production stays limited to on-call operators, logged, with break-glass approval (runbook). SINs, bank accounts, incident narratives and the union hub are encrypted with each city's key and stay unreadable even then. |
| M7 | Website legal pages (privacy, terms, accessibility) are drafts. | Counsel review before launch (they are marked as drafts on the site). |
| M10 | **New, by design.** FH support can look inside a city only when the city allows it (Settings: hours, setup screens or full view, reason). The visit is read-only, ends with the permission or after 30 minutes, never includes the union hub, and every page opened is in the city's audit log; the city sees each visit. Closing a city stops sign-in at once, including sessions already open. Offboarding schedules deletion after a retention period while keeping invoices and payment records, and by default gives the city a full data export: its administrators can still sign in, only to download a zip of every record (CSV and JSON, documents as files, sealed values opened, union hub and sign-in secrets excluded) until deletion. The export is also available to any city's administrators from Settings, needs a recent sign-in, is closed to support visits and is audited. | Mention support access and the offboarding retention period in the customer agreement and privacy notice. |
| M11 | **New, by design.** The T4 XML and ROE Web XML files contain full SINs. They're built only for HR, need a passkey sign-in, are audited, are never stored by FH, and the screen reminds the user to delete the file after upload. | Upload from a managed device; delete the downloaded file afterwards. |
| M8 | **Fixed.** Routine records are now deleted on a schedule each city sets in Settings: in-app notifications (2 years by default) and the email log (90 days; it never holds contents), plus ended sign-in sessions and used one-time links after 30 days. A background job applies it hourly. | Align the periods with each city's records retention by-law; the audit log and HR, pay and incident records follow their own legal retention. |

---

## 4. Security controls by area

Status values:

- **App**: the product provides it.
- **Ops**: whoever hosts the product must do it (the vendor, or the city if self-hosted).
- **City**: the customer's own programme.

### 4.1 Daily and operational health checks

| Check | Status | Notes |
| --- | --- | --- |
| Threat intelligence for zero-days and active exploits | Ops | Dependabot (weekly) and the CI audit cover dependencies. Subscribe to GitHub advisories, the Canadian Centre for Cyber Security (CCCS) alerts and the vendors' bulletins (AWS, Node.js, Next.js, PostgreSQL). |
| SIEM alerts and anomalies (traffic spikes, failed logins, exfiltration) | App + Ops | The app writes the signals: failed sign-ins, account lockouts, audit log of sensitive actions and every records export. Ship API and load-balancer logs to CloudWatch or a SIEM; alert rules are in the runbook. |
| Endpoint security (anti-malware, EDR) | City + Ops | Laptops and servers of anyone with admin access: the vendor's own staff and city HR. Not something a web app controls. |
| Backup verification | Ops | Runbook: nightly automated snapshots, point-in-time recovery, weekly full copy to a separate account with object lock (immutable), monthly restore test with a recorded result. |

### 4.2 Infrastructure and system hardening

| Check | Status | Notes |
| --- | --- | --- |
| Patch management (48 hours for critical CVEs) | App + Ops | Dependabot, CI audit; target windows in the runbook. H2 and H3 fixed Nov 10, 2026. |
| Who has administrative privileges | App | Permissions are role-based and checked on every request. The Dev console shows and toggles each role's access per city, and every change is audited. Run a quarterly access review (runbook). |
| MFA enforced globally | App (fixed, H1) | Passkey required for the Dev console (and step-up for its sensitive actions); per access level for each city (HR by default): a passkey, or a one-time 6-digit code by email or text (HMAC-hashed, 10 minutes, 5 tries) unless the city allows passkeys only; SSO with Entra ID or SAML. |
| Terminated employees de-provisioned instantly | App (fixed, F1) | Status change revokes refresh tokens and blocks the next request. Dev console admins: remove in `PlatformAdmin`; their sessions are server-side and end immediately. |
| Cloud configuration drift (exposed buckets, open security groups, over-privileged accounts) | Ops | No buckets are needed; logos are stored in the database. Use AWS Config / Security Hub with the CIS benchmark; the database is private-subnet only; the app role has no DDL rights and can't edit audit logs. |
| Network perimeter (firewall, IPS, API gateway) | Ops | Load balancer with WAF (AWS managed rules + rate rules), TLS 1.2 or 1.3 at the load balancer (the marketing site's CloudFront minimum is TLS 1.2 only once its own domain is set), the Dev console behind an IP allow-list (M6). The API already refuses cross-site requests: strict same-site cookies and CORS limited to the marketing site's address for the enquiry form. |

### 4.3 Governance, risk and compliance

| Check | Status | Notes |
| --- | --- | --- |
| Regulatory alignment | This report | SOC 2 Type II and ISO 27001 are commercial, not legal, requirements, but many cities ask for them. Plan a SOC 2 readiness assessment in year one. GDPR, HIPAA and PCI DSS do not apply: no EU residents' data is targeted, no health-insurance data, and no card data is stored (invoices are paid by EFT or cheque). |
| Third-party / vendor risk | Ops | Subprocessor list (M4); AWS's Canadian attestations; annual review of each provider's SOC 2 report. |
| Policy review timelines | City + Ops | Annual review of acceptable use, remote work, data retention, incident response and this audit (runbook calendar). |

### 4.4 Human risk and incident readiness

| Check | Status | Notes |
| --- | --- | --- |
| Phishing simulation metrics | City + Ops | Outside the app. Passkeys (phishing-resistant) reduce the impact; requiring them (H1) is the best in-app control. |
| Incident response playbook | Ops | Runbook includes a playbook and a ransomware tabletop scenario, plus breach-notification duties by law (section 5.6). |
| Business continuity and disaster recovery | Ops | Targets in the runbook: RPO 15 minutes, RTO 4 hours; multi-AZ database; restore drills. The deck works briefly offline for attendance, and staff can punch in and out without signal (sent later, flagged for review); paper fallback forms for headcounts and chemistry are in the runbook. |

### 4.5 Strategic and board-level metrics

| Metric | How it's measured |
| --- | --- |
| Security spend vs. risk reduced | Track open findings by severity each quarter (this table) against spend. |
| MTTD / MTTR | Measure from alert to acknowledgement and to fix; targets in the runbook (critical: detect under 1 hour, contain under 4 hours). |
| Shadow IT | City-side; the app helps by replacing spreadsheets and paper logs with one audited system. |

### 4.6 Application controls already in place

| Control | Detail |
| --- | --- |
| Tenant isolation | PostgreSQL row-level security, enabled and forced on every city table, with the app connecting as a non-owner role; a test fails if a table is missed. |
| Passwords | 12–128 characters, letters with numbers or symbols, at least 5 different characters; commonly used passwords refused, and ones built from the person's name, email or organization when they set or change one; scrypt with per-user salt; progressive lockout per account and source network (5 wrong from one network → that network locked out for 15 minutes, doubling to 24 hours; 50 across networks → the whole account for 15 minutes, doubling to 1 hour, except networks it recently signed in from; the Dev console 3 and 20, 30 minutes) answered exactly like a wrong password, with one email to the person per whole-account lock; attempts counted before the password check and decided under a row lock, so parallel guesses can't get past it; an address failing on 10 accounts (Dev console: 3) blocked for an hour; optional breached-password check (off); reset links expire in 1 hour; invitations in 7 days. See [ARCHITECTURE.md](ARCHITECTURE.md#brute-force-and-credential-stuffing). |
| Sessions | 15-minute access tokens kept in memory only (never in browser storage); refresh tokens in the HTTP-only `fc_refresh` cookie, rotated on use with reuse detection (a reused token ends its session). A sign-in ends by itself after 30 minutes without use or 12 hours (15 minutes and 4 hours for people with HR-level powers). A person has at most 3 at once (1 with HR-level powers): one more needs a second factor, ends the oldest and tells them; they and HR can end sign-ins. A facility kiosk's credential is the HTTP-only `fh_kiosk` cookie (the old `fh-kiosk-token` localStorage entry is moved and deleted), and an FH support visit's is the HTTP-only `fh_support` cookie with only a `fh-support-mode` flag in sessionStorage. All `SameSite=Strict`, `Secure` in production. |
| Step-up | Payroll export, pay rates, role changes, erasure, records export, suspensions and terminations, passkey changes need a sign-in within 10 minutes. |
| Encryption | TLS in transit; incident narratives, Union Hub content, SINs, bank account numbers, employee documents, messages, résumés, Trust evidence and city credentials encrypted with envelope encryption (per-local keys for the union; AWS KMS in production). |
| Audit | Append-only audit log (the app can't update or delete it), incident access log with stated purpose, Dev console actions logged twice. |
| Input handling | Every request body validated (zod), 100 KB body limit, raw SQL only as tagged templates with bound parameters (SECURITY.md section 5), uploads checked by size and magic bytes against one allow-list (`lib/files.ts`: PDF, PNG, JPEG, WebP; SVG, HTML and programs refused), renamed to a plain name with the extension of their real type, kept encrypted in the database (never on a disk the web server serves), and sent back as downloads with `nosniff` and a `sandbox` content policy so nothing in them can run. |
| Least privilege | Permission-based routes; feature switches and per-role overrides enforced server-side, not just hidden in the menu. |
| Privacy by design | SINs and bank accounts only for payroll, sealed with the city's key and shown masked (full SIN only in a filing file, with a passkey); no police-check results stored; date of birth only for young-worker rules; location only at the moment of clocking in; diagnosis never stored for accommodations; care check-ins record only that they happened. |

---

## 5. Legal mapping

### 5.1 Privacy: who is responsible

When a city uses the app, **the city is responsible for its employees' information** under its province's public-sector privacy and FOI law. FlexcityHeadquarters acts as its **service provider** and processes data only on the city's instructions. That relationship must be written into the subscription agreement: purpose limits, security, breach notice, subprocessors, return and deletion at end of contract, and audit rights.

For private employers, the employer is responsible under the private-sector law that applies to it (table 5.8).

### 5.2 Freedom of information and access to one's own records

| Requirement | How the app supports it |
| --- | --- |
| Search and produce records responsive to an FOI request | Records export per person (F5); payroll and punch exports; the compliance report for a past moment; incident list (metadata) with sealed narratives opened with a stated purpose. |
| Sever third-party information before release | The export excludes and lists incident narratives (they name members of the public) and Union Hub content; the city reviews before release. |
| A person's right to see and correct their information | Employees see their own file (attendance, notes, records, restrictions, onboarding) and can add a written response; HR corrects or excuses with a reason that stays visible. |
| Retention and destruction | Payroll retention per city (default 7 years, meeting CRA's 6); erasure deferred until then with processing restricted immediately; records are never silently deleted. A city's records retention by-law should set the other periods (M8). |

### 5.3 Quebec: Law 25

| Obligation | Status |
| --- | --- |
| Person in charge of protecting personal information | City's duty; the product supports it with access logs and exports. |
| Privacy impact assessment before acquiring a system, and before communicating information outside Quebec | **For the city.** Provide them a PIA package: data map, flows, residency, subprocessors, safeguards (this report plus the runbook). |
| Decisions based exclusively on automated processing must be disclosed, with the person able to have it reviewed | None are made: scores and flags are advisory, and a person decides. This is stated on screen to staff and managers. |
| Confidentiality incidents: register, and notify the Commission d'accès à l'information and the people affected when there is a risk of serious injury | The vendor contract must require prompt notice to the city; the runbook covers the vendor side. |
| Privacy by default | Optional features (benchmarks, union hub) are off until switched on; benchmarks are anonymous and need at least five cities. |
| French | Everything in the app is available in French (a test enforces parity). Contracts of adhesion with Quebec customers must be offered in French first (Charter of the French Language, as amended by Bill 96). **[counsel]** |

### 5.4 Data residency

- The app is built for AWS `ca-central-1` and refuses to start in production with a non-Canadian region.
- **Nova Scotia's PIIDPA** restricts public bodies (including municipalities) from storing personal information outside Canada, with limited exceptions. **[verify]**
- **BC's FIPPA** previously required storage in Canada. The 2021 amendments allow disclosure outside Canada under conditions, including a privacy impact assessment and any regulations. Many BC municipalities still require Canadian residency by contract. **[verify]**
- **Quebec** requires a PIA before information leaves the province.
- **Backups, logs and subprocessors count too.** Keep backups in a second Canadian region (for example `ca-west-1`), and choose email, push and error-tracking providers that store data in Canada or are covered contractually (M4).
- **Foreign-law access** (for example US CLOUD Act exposure through a US-owned cloud provider) is a common question in municipal procurement. Counsel should prepare a standard answer. **[counsel]**

### 5.5 Employment standards, OHS and human rights

| Area | Status |
| --- | --- |
| Employment standards (overtime, rest, holidays, young workers) for all 13 jurisdictions | Built, effective-dated, with collective-agreement overrides; **values need counsel review (H6)**. |
| Payroll records | Exported for the city's payroll; the app is not a payroll provider and doesn't calculate deductions or issue T4 / RL-1 slips. |
| Occupational health and safety | Incident reports, care check-ins after critical incidents, rotation and fatigue limits, harassment-policy acknowledgement in onboarding. **Working-alone check-ins** (BC OHS Regulation, Alberta OHS Code Part 28, and others) are not built yet; see the municipal research. |
| Injury reporting | The app records incidents but doesn't file WSIB (Form 7, within 3 business days in Ontario), WorkSafeBC or other board reports. **[roadmap]** |
| Human rights and the duty to accommodate | Accommodation restrictions enforced by the scheduler without disclosing medical details; sick days and protected leave never count against anyone; fair-process prompts before discipline mention protected grounds. |
| Reprisal protections | Being named in an incident report never counts against anyone; conduct notes are written by a person and can be retracted. |
| Electronic monitoring (Ontario employers with 25 or more employees must have a written policy, ESA Part XI.1) | The app records location only at the moment of clocking in, and logs activity. **Cities need their own policy describing this**; the FAQ tells them so. |
| Vulnerable sector checks | Onboarding records only that the check was seen, when and by whom, never the result; positions with minors can require it before scheduling. |

### 5.6 Breach notification

| Law | Duty | Who |
| --- | --- | --- |
| PIPEDA | Report breaches posing a real risk of significant harm to the Privacy Commissioner and affected people; keep a record of all breaches for 24 months. | Private employers under PIPEDA. |
| Alberta PIPA | Notify the Commissioner without unreasonable delay where there's a real risk of significant harm. | Alberta private employers. |
| Quebec Law 25 | Register all incidents; notify the CAI and affected people when there's a risk of serious injury. | Quebec employers and public bodies. |
| Public-sector laws (MFIPPA, BC FIPPA, others) | Mandatory notification varies by province and has been expanding (BC requires notice for breaches that could reasonably cause significant harm). **[verify per province]** | Cities. |
| Vendor contract | FlexcityHeadquarters must notify the city promptly (target: within 24 hours of confirming an incident) with the facts needed for the city's own notices. | Vendor. |

### 5.7 Practice of law, delegation and automated decisions

- **Unauthorised practice of law.** The product is an administrative and productivity tool. It applies rules the city confirms, prompts for fair-process steps, and drafts documentation templates; it does not give legal advice. The app, website and FAQ all say so ("supports your compliance work but is not legal advice"; "have your discipline policy reviewed by counsel"). The discipline draft is an editable outline of facts, not a legal opinion. **[counsel to confirm the wording]**
- **Delegation of statutory powers.** Municipal councils and officers can't delegate statutory decisions to software. The app makes none:
  - pool closures are recommended and confirmed by a person;
  - flags, scores, overtime order, the forecast and suggested discipline steps are advisory;
  - onboarding and certification checks enforce requirements the city itself switched on.

  The app doesn't handle municipal approvals such as zoning or licensing.
- **Automated decisions about employees.** None are made exclusively by automated processing (Law 25 s.12.1). The app states this to staff in "How this works" and on every review screen.

### 5.8 Jurisdiction map

Public-sector privacy (municipalities), private-sector privacy (employers), electronic signatures and accessibility. **[verify]** each before contract; several have changed since 2023.

| Jurisdiction | Municipal privacy / FOI | Private employers | Electronic signatures | Accessibility |
| --- | --- | --- | --- | --- |
| Ontario | MFIPPA | PIPEDA (limited for employees) | Electronic Commerce Act, 2000 | AODA (WCAG 2.0 AA in law; 2.1 AA expected in procurement) |
| British Columbia | FIPPA | PIPA (BC) | Electronic Transactions Act | Accessible British Columbia Act |
| Alberta | Access to Information Act; Protection of Privacy Act (replaced FOIP in 2025) | PIPA (AB) | Electronic Transactions Act | None province-wide **[verify]** |
| Saskatchewan | LA FOIP | PIPEDA (limited) | Electronic Information and Documents Act, 2000 | Accessible Saskatchewan Act |
| Manitoba | FIPPA | PIPEDA (limited) | Electronic Commerce and Information Act | Accessibility for Manitobans Act |
| Quebec | Act respecting access to documents held by public bodies (Law 25) | Private Sector Act (Law 25) | Act to establish a legal framework for information technology | Act to secure handicapped persons in the exercise of their rights |
| New Brunswick | RTIPPA | PIPEDA (limited) | Electronic Transactions Act | Accessibility Act (2024) **[verify]** |
| Nova Scotia | Municipal Government Act Part XX; PIIDPA (residency) | PIPEDA (limited) | Electronic Commerce Act | Accessibility Act |
| Prince Edward Island | FOIPP Act **[verify coverage of municipalities]** | PIPEDA (limited) | Electronic Commerce Act | None **[verify]** |
| Newfoundland and Labrador | ATIPPA, 2015 | PIPEDA (limited) | Electronic Commerce Act | Accessibility Act |
| Yukon | ATIPPA (Yukon) **[verify municipal coverage]** | PIPEDA | Electronic Commerce Act | None **[verify]** |
| Northwest Territories | ATIPP Act (municipalities phased in) **[verify]** | PIPEDA | Electronic Transactions Act | None **[verify]** |
| Nunavut | ATIPP Act **[verify]** | PIPEDA | Electronic Commerce Act **[verify]** | None **[verify]** |
| Federal | n/a | PIPEDA (federally regulated works) | PIPEDA Part 2 (federal documents) | Accessible Canada Act |

**Governing law and courts.** The subscription agreement should follow the customer's province (courts of Ontario for an Ontario city, and so on); the website's own terms use British Columbia. Configure the agreement template per province. **[counsel]**

**How the app adapts by location.** Rules, statutory holidays and young-worker limits follow the facility's province. Language follows the person's choice, and the city's default for Quebec cities should be French. Privacy wording is generic so it fits any province. The legal basis is set by the agreement.

### 5.9 Electronic signatures in the app

- **Discipline acknowledgements:** the employee draws a signature, and the record stores the image, the time and an audit entry. It confirms receipt, not agreement, and the screen says so.
- **Policy acknowledgements in onboarding:** the employee types their name, and the record stores the typed name, the time and an audit entry.

These are meant to be reliable and retrievable under the provincial electronic commerce and transactions acts. To strengthen integrity, add a content hash at signing (M1). The app is not used for contracts, municipal permits, by-laws or corporate resolutions, and it does not file with corporate registries.

### 5.10 Procurement

- **Trade agreements.** Municipal technology purchases above the CFTA thresholds (and CETA's, for larger municipalities) need an open, competitive tender; amounts are indexed every two years. **[verify current thresholds]** Be ready to respond to RFPs, and offer cooperative purchasing (for example through Canoe, Kinetic GPO or a provincial supply arrangement) to make buying easier. **[counsel]**
- **Accessibility in procurement.** Ontario's AODA requires public bodies to consider accessibility in procurement, and BC is following. An Accessibility Conformance Report (M3) is the expected evidence.
- **Security questionnaires.** Cities will ask for:
  - this report;
  - the runbook;
  - the subprocessor list;
  - data residency;
  - SOC 2 status;
  - insurance (cyber and errors & omissions).

### 5.11 Marketing and anti-spam

- **CASL.** The website's contact form asks for express consent in a separate, unticked box and stores the wording and time. Any future marketing email must identify the sender and include an unsubscribe.
- **Competition Act.** Claims are factual and comparative only against common workarounds; no "first" or "only" claims are made. The competitor research (if published) must be kept as evidence for any comparative claim.
- **Website privacy notice, terms and accessibility statement:** drafts for counsel (M7).

---

## 5A. Who sees what (role review, November 2026)

An adversarial security review and a role-by-role privacy review were run against the code. Every
finding below was fixed and has a regression test (`apps/api/test/integration/hardening.test.ts`).

| Role | Personal information | Reach |
| --- | --- | --- |
| Staff, lifeguards, instructors, employees | Their own file (profile, pay, documents, discipline, accommodations); their department's published shifts (first name, last initial); class lists for classes they teach (child's name, safety note) | Own record; schedule as published |
| Head lifeguard | Staff view, deck rotation, lesson registrations | Facility work |
| Front desk | Families: contacts, children's ages and safety notes, purchases. Every opening of a family's file is logged | City-wide (they serve every facility) |
| Supervisor / department lead | Their people's profiles, time off, punches, availability, leave; only the discipline, notes, accommodations and injury claims they recorded; department-shared documents. Never medical notes, police-check results or HR's notes on them; union membership only if they write discipline records (to offer a steward) | Their department (a facility-limited role reaches only people who work there) |
| Payroll | Tax profiles, masked bank and SIN, pay statements; full SIN only in a filing file, with a passkey, logged | Department scope, today through the central person guard on `/users/:id/...` only (`apps/api/src/routes/features.ts`); per-handler checks planned (WP-3); whole-city documents (T4, remittance) for HR |
| HR administrator | Everything except the union hub | Whole organization |
| Union steward | Published shifts, overtime standings, the union hub (membership-gated) | City-wide |
| FH Dev console | Setup, counts, HR's work contacts. Can switch access off or back to defaults, never widen it; can't add HR administrators once a city has one | Any city |
| FH support visit (with the city's consent) | Setup screens and schedules, read-only, every page logged. Never individual records: documents, incident narratives, health and HR files, families, SINs, payroll details, anyone's own pages | City-wide, time-limited |
| Public sign-up | Nothing about others | — |

**Fixed in this review**

- Escalation: nobody changes their own roles or gives a role beyond their own access; only whole-organization HR gives HR administrator; a changed sign-in email ends sessions and tells the old address.
- Self-dealing: no editing your own punches (an edited approved punch needs approval again), approving your own overtime claim or bank account, excusing your own attendance, retracting notes about yourself, or setting your own leave.
- SSO: changes need a fresh two-factor sign-in; a new provider unbinds all accounts and alerts every HR administrator. City-entered servers (SSO, bank SFTP) must be on the public internet (no SSRF into FH's network).
- Need to know: medical notes and full performance-review lists are HR's by role, not by "no department limit"; facility-limited roles no longer reach the whole city; payroll people list, ROE figures and bank verification follow department scope; police-check notes and union membership hidden from those who don't need them; care-break requests go to the leads on duty at that facility.
- Logging: families' files, the injury-claim list and the payroll people list are now logged when viewed.
- Reporting lines (added later in November 2026) route approvals and default reviewers; they never grant access. A manager is told about a request only if they hold the permission and the person is in their scope; "My team" only narrows a queue; the org chart shows the viewer's own scope (`reporting.test.ts`). Everyone sees their own manager's and team's names.
- Minimisation: clock-in keeps only on-site status and distance, never coordinates or IP (existing values cleared); working-alone locations removed 30 days after the session.
- Retention: inactive families (3 years by default) lose names, birth dates, contacts and safety notes (payments stay); booking contact details after 2 years.
- Second factor follows HR-level powers in custom roles; passkey sign-in respects SSO-only and closed organizations; SSO-only and closed answers no longer confirm a correct password.
- Formula-safe CSV in every export; settings audit entries record only changed fields.

**Accepted, by design**

- Front desk reaches every family, because families use every facility; access is logged instead.
- [counsel] Electronic monitoring: what the product collects is listed in [ELECTRONIC-MONITORING.md](ELECTRONIC-MONITORING.md) for cities' written policies (Ontario ESA Part XI.1).

## 5B. Compliance checklist status

| Item | Status | Where |
| --- | --- | --- |
| **Data protection laws:** PIPEDA (FH; private-sector employers), BC PIPA (private) and FIPPA (public bodies), MFIPPA, Alberta, Quebec Law 25 | Mapped in §5; data stays in Canada; per-city isolation | §5, [PIA.md](PIA.md) |
| GDPR | Not targeted: Canadian employers and residents only. A European customer would need an EU-hosted deployment and an Article 28 agreement | — |
| **Lawful purpose and minimisation** | Role-by-role review; no continuous tracking; clock-in keeps on-site status only; health and HR categories HR-only; staff see only their department's schedule | §5A |
| **Notice to employees** | "Your privacy" page in the app for every employee (EN/FR); electronic monitoring disclosure for written policies | `/privacy`, [ELECTRONIC-MONITORING.md](ELECTRONIC-MONITORING.md) |
| **Statutory payroll rules** | Yearly tables verified against T4127 / TP-1015.F before any pay run; parallel run before go-live; tests | [PAYROLL-VERIFICATION.md](PAYROLL-VERIFICATION.md) |
| **Retention and disposal** | Schedule per category, automatic jobs, crypto-shredding of a purged city's key, backup expiry | [RETENTION.md](RETENTION.md) |
| **Encryption in transit** | TLS + HSTS to browsers; database connections must use TLS in production (the API refuses to start otherwise) | `apps/api/src/config.ts` |
| **Encryption at rest** | Encrypted database and backups (AWS); SINs, bank accounts, incident narratives, documents sealed with the city's own KMS key; devices keep class rosters and the timeclock's offline state (cleared at sign-out) and punches made without signal until they're sent | §4, `apps/web/public/sw.js` |
| **Role-based access** | Staff can't see colleagues' pay, banking or payroll files (tested); department scope for managers | `hardening.test.ts` |
| **MFA and passwords** | Passkeys, sign-in codes by email or text (unless the city allows passkeys only) and SSO; MFA required for HR by default, and for any access level the city chooses in Settings; 12–128 characters, mixed, common and personal passwords refused; lockout | Settings → Second sign-in factor |
| **Vendor vetting** | Subprocessor register and checks (DPA, SOC 2/ISO 27001, Canadian location, exit) | [SUBPROCESSORS.md](SUBPROCESSORS.md) |
| **Regular security audits** | CodeQL and dependency audit on every change and weekly; adversarial and privacy reviews recorded; yearly independent penetration test; disclosure policy | `.github/workflows/security.yml`, [SECURITY.md](../SECURITY.md) |
| **Privacy impact assessment** | Pre-filled template for each city, to complete before go-live and before new tracking or HR features | [PIA.md](PIA.md) |

## 6. For counsel

1. Review the employment-standards rule values (H6) and the overtime-equalization defaults.
2. Template subscription and data processing agreement per province: service-provider terms, breach notice, subprocessors, residency, audit, return and deletion, governing law.
3. Quebec: French-first contract, PIA support package, Law 25 incident duties.
4. Data residency representations, including foreign-law access questions.
5. Breach-notification duties per province for public bodies.
6. Wording of fair-process prompts and the discipline draft (unauthorised practice of law).
7. Electronic signature reliability for acknowledgements (M1).
8. Electronic monitoring policy guidance for Ontario cities.
9. Website privacy notice, terms and accessibility statement (M7).
10. Procurement thresholds and cooperative purchasing options.
11. Union hub: whether union-controlled content inside an employer-paid system raises labour-relations issues in any province.
12. Insurance: cyber liability and technology errors & omissions limits typical in municipal contracts.
13. The first-sign-in information and consent agreement (EN/FR) and whether its signature record meets each province's electronic-signature and evidence rules.
14. Court and CRA order handling: provincial exemption limits for garnishments and support orders, and the order of priority between several orders.
15. Payroll provider connections: the data-sharing terms between the city, FH and ADP, Dayforce or Wagepoint.
16. Time in lieu: whether the in-app choice to bank overtime is the written agreement each province requires, and the take-within and payout rules ([COMPLIANCE.md](COMPLIANCE.md)).
17. The job applicant privacy notice (EN/FR) and the one-year retention of applications.

## Addendum (November 2026)

| Change | Security and legal effect |
| --- | --- |
| SQL injection defences (bound parameters only, `ident()`, a build-failing guard test, runtime roles without schema rights or temp tables, statement time limits, a startup refusal of over-powered roles, attack tests) | Lowers the chance and the impact of injection; see [SECURITY.md](../SECURITY.md) |
| First-sign-in agreement enforced by the API, records the app can't change, certificates in the Dev console | Evidence of notice and of optional choices (PIPEDA, provincial acts, Law 25); text still needs counsel (item 13) |
| Union Hub as its own service (`UNION_HUB_MODE=separate`) | The main API can hold no union credentials at all |
| Payroll provider connections (secrets sealed, addresses held to the provider's domain, every send recorded) | No open outbound requests (SSRF); credentials readable by no one at FH |
| Full in-app payroll (salaries, one-time items, off-cycle runs, court and CRA orders) and Dev console payroll set-up | Same controls as pay runs (two-person approval, passkey, audit); orders need legal review (item 14) |
| Calendar feed and facility kiosk: two ways in without a person's session | Only SHA-256 hashes of the link and kiosk secrets are stored, shown once, replaceable or revoked at once; the feed is rate-limited and an unknown link looks like no feed; kiosk PINs hashed with scrypt, easy ones refused, a number locked 15 minutes after 5 wrong PINs (counted before the check, so parallel guesses can't exceed it), the tablet slowed after more; PIN and link hashes never in the organization's export; nothing about anyone stays on the tablet's screen |
| Text and phone alerts (Twilio) | Opt-in per city and per person; codes are stored as an HMAC keyed with the server secret, expire in 10 minutes and are rate-limited; texts carry no links; contents dropped once sent. Twilio is a US subprocessor: DPA before launch ([SUBPROCESSORS.md](SUBPROCESSORS.md)) |
| Emergency contacts, job applicants, T4A payees | Third parties and the public in the system: contacts shown to a monitor only after escalation, every look audited, deleted on erasure; résumés and payee SINs sealed with the city's key; applications deleted after a year unless hired; T4A XML needs a passkey |
| Read-and-sign policies and the facility logbook | The app role can't update signatures or entries; a signature keeps a SHA-256 of the exact text, which answers M1 for policies |
| Reports and their CSV downloads | Each report needs its own permission and follows the reader's department; cells starting with `=`, `+`, `-`, `@`, tab or carriage return are prefixed so spreadsheets don't run them; downloads audited; scheduled emails stop when the owner loses access |

| Crawlers and AI bots (Nov 12, 2026): app pages and API answers say `noindex, nofollow, noarchive, nosnippet, noimageindex, noai, noimageai` (header and meta tag; job postings and sign-up stay searchable); the GitHub Pages demo is noindex by meta tag; the website lets search engines in and AI training crawlers and AI assistants out (robots.txt from one list, TDMRep `tdm-reservation: 1`, `noai`); the AWS firewalls block those user agents and requests without one; terms of use 2.2 forbid scraping and AI training | Keeps staff-only pages out of search results and caches; records FH's text-and-data-mining reservation (the EU DSM directive's machine-readable opt-out; Canadian copyright has no TDM exception, so the terms carry it). robots.txt and the meta tags are requests; only the firewalls enforce, and a faked user agent gets through. Whether AI search engines may read the website is the owner's choice (`ALLOW_AI_ASSISTANTS`) |

| Brute-force and credential-stuffing hardening (Nov 12, 2026): a per-address token bucket on every API process (1200 a minute with a credential, 120 without, 401s spend a failure budget; on in production); progressive account lockout (5 → 15 min doubling to 24 h; Dev console 3 → 30 min); an address failing on 10 different accounts (Dev console 3) blocked from sign-in for an hour; locked, unknown and wrong answered the same (also in closed and SSO-only organizations, and forgot-password timing floored); a transactional EN/FR email once per lock; kiosk PIN locks per number (doubling) and per tablet, supervisors told, stricter PIN rules; public API `X-RateLimit-Remaining/Reset` and a limit on failed keys per address; limits added on passkey answers and password changes; calendar feeds limited per feed; metrics and alerts | Lowers the risk of account takeover by guessing and stuffing, and of account enumeration (PIPEDA safeguards principle 4.7; provincial equivalents). Lockout is also a way to keep someone out of their account for a while: password reset, passkeys and SSO still get them in. Addresses of blocked sign-ins are kept in the organization's audit log (security purpose) |
| Second security review (Nov 12, 2026): sign-in and kiosk limits made race-free (attempts reserved before the password or PIN check, outcome under a row lock, one lock and one email); lockout per source network with a higher, shorter whole-account limit that recently used networks pass, and reset links per network, so an outsider can't keep someone out; per-address sign-in limits count failures only; IPv6 limited per /64; the anonymous request budget can't be bypassed with a fake cookie, expired tokens don't spend the failure budget, the limiter's memory is bounded; the organization export leaves out every secret, token or hash column (kiosk PIN hashes were crackable offline); after-sign-in redirects only to the same site; calendar feeds never blocked by a shared service's broken links; SSO calls pinned to the checked address (no DNS rebinding) and unverified provider emails refused; public sign-up no longer says who is enrolled; contact form uses Formspree's honeypot; CloudFront sends the site's CSP and Permissions-Policy | Safeguards (PIPEDA principle 4.7; provincial equivalents): account takeover, denial of service by lockout, offline PIN cracking from an export, phishing through a trusted sign-in page, and disclosure of a child's enrolment to anyone who knows their name. Known networks are kept only as keyed hashes (30 days, at most 5) |
| Optional breached-password check, **off** (`PASSWORD_BREACH_CHECK=on`) | **Owner decision.** When on, the API asks Have I Been Pwned (`api.pwnedpasswords.com`, served through Cloudflare, outside Canada) about new passwords by k-anonymity: only the first 5 of 40 hex characters of the password's SHA-1 are sent, with padding; no password, full hash, email or person. Arguably no personal information leaves, but it is a new outside service the API depends on (fail-open, 2 s): add it to the egress allow list and [SUBPROCESSORS.md](SUBPROCESSORS.md) before turning it on |

See also: [SECURITY-OPERATIONS.md](SECURITY-OPERATIONS.md) (runbook), [COMPLIANCE.md](COMPLIANCE.md) (rules and privacy notes).
