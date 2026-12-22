# Security policy

## Reporting a vulnerability

Please report suspected vulnerabilities privately to **security@flexcityhq.example** (replace with
the production address before launch), not in a public issue. Include what you found, how to
reproduce it, and what an attacker could do with it.

- We acknowledge within 2 business days and give a first assessment within 5.
- We fix critical and high findings before any public disclosure, and credit reporters who want it.
- Please don't access other people's data, degrade the service, or test against a city's production
  site: ask us for a test organization.

## How to read this file

Everything after the reporting policy is FH's security decision ledger, measured against
[OWASP ASVS v5.0.0](https://owasp.org/www-project-application-security-verification-standard/)
Level 3. It describes FH as it is, not as it should be:

- **Current** cites the code or configuration that does it today (`path:line`). A statement with no
  citation is not a claim about the code.
- **Decided target** is one of the owner's four decisions of 2026-11-17 in section 2.0, cited as
  **decision N**. A decided target that isn't built yet says **planned**. A detail that waits for
  the owner's confirmation says **pending (D-38)**. Something the analysis derives from a decision
  says **derived**.
- **Open decision D-nn** means the owner hasn't decided yet; the recommended answer is listed in
  section 3.2 and marked *recommended*, never as decided.
- **Gap** means FH doesn't meet the requirement and nothing is decided about it yet.

FH does not meet ASVS Level 3 today, and doesn't claim Level 2 either. The ledger exists so that
every gap is visible and every change keeps it true (section 4).
`apps/api/test/unit/securityLedger.test.ts` fails the build when a path cited here doesn't exist
(paths are written from the repository root, and a shortened one fails too), when a cited line is
past the end of its file, when a route file has no row in 2.6 or its row leaves out a permission
the file names, or when a Terraform log group is missing from 2.11.

## 1. Directives

These bind every change to this repository, by people and by coding agents alike.

1. **No new code below the ledger.** A change never adds a debug switch, a hard-coded credential,
   an unvalidated input, a check that only the browser makes, or a cryptographic primitive that
   isn't already in the ledger. Whether the existing gaps block merging is open decision D-1.
2. **Documentation first.** A change that adds or changes an input structure, a business limit,
   an upload, a sign-in pathway, a session type, a permission or field rule, a key or algorithm,
   an external connection, a sensitive field, a dependency with new powers, or a security event
   updates the matching row in section 2 in the same pull request.
3. **The API decides.** Validation, workflow order, sign-in, scope and permission checks run in
   `apps/api`. The web app (`apps/web`) checks only for the person's convenience. A guard reads the
   same parsed value the handler acts on (for example the deck guard, 2.6).
4. **Abuse cases are tested.** Every new endpoint ships with integration tests for the normal path
   and for abuse: another city's or department's ids (`apps/api/test/integration/crossCity.test.ts`
   does this for path ids), privileged fields in the body, injection payloads, replays and races,
   and rate limits.

FH has no WebSocket, WebRTC, media or 3D code. Its only real-time channel is one-way Server-Sent
Events (`apps/api/src/routes/notifications.ts:52`), so the WebRTC chapter (V17) and the WebSocket
section of V4 don't apply.

## 2. Security decision ledger

### 2.0 Owner decisions (2026-11-17)

**Decided.** "Decided" in this ledger means one of these four, cited as **decision N**:

1. Passkeys are mandatory for admin, HR and payroll roles, first.
2. Sessions: staff 30 minutes idle, 12 hours absolute, at most 3 sessions; admins 15 minutes idle,
   4 hours absolute, 1 session. Punch in and out and safety check-ins keep working through quick
   passkey or PIN re-entry.
3. Two-person approval is required, with a designated second approver as the fallback.
4. A banned-password list covering FH's and each city's own names. kelo, kelobot, lakeview,
   okanagan, kelowna and hcos are excluded (they come from another project).

**Details of these decisions (D-38), confirmed by the owner.** The gap analysis was written from a
longer note of the same decisions, which isn't in this repository. The owner confirmed decision 1's
details on 2026-12-02 and the others, as written here, on 2026-12-22. A detail that isn't built yet
is still **planned** in its section:

- **Decision 1:**
  - every city staff role is passkey-mandatory, not only admin, HR and payroll;
  - the Dev console is outside this rule and keeps its own production rule, password then passkey;
  - the kiosk keeps its own device sign-in (tablet, number and PIN, a punch only);
  - email and text codes never count as the factor; someone without a passkey sets one up at their next sign-in;
  - OIDC sign-ins with the provider's phishing-resistant proof count as the passkey for every role; SAML never does (a city that wants to skip the extra step uses OIDC).
- **Passkey reset at release: decided by the owner (2026-12-22).** Administrators who have, or had, a single sign-on link made before the linking rule (SEC-06) lose all their passkeys at release, once, however they were added, and set up a new one. People without such a link, and links made under the rule, are untouched. How it runs, and what it can't reach, is in the single sign-on row of 2.4.
- **Decision 2:** on the N+1 sign-in, confirm with a second factor, end the oldest session and notify the person; provide a self-service session list; let admins end sessions. On a personal phone, punches and working-alone check-ins reopen with a passkey or the kiosk PIN; the PIN works only on a device the person has signed in on before, and for nothing else (D-33).
- **Decision 3:**
  - it covers organization-wide permission changes, bulk export or deletion, billing and contract changes, and production overrides;
  - when a city truly has no second approver, FH support co-approves under the city-consent rule, with a city audit entry and an email to the HR admins;
  - switching off two-person approval of pay runs needs two people itself (D-7);
  - FH's own changes to a city's plan, price or closure in the Dev console wait for that city's HR administrator, or for a second FH operator once there is one. Closing an account for non-payment needs the second FH operator.
- **Decision 4:** the role words admin, root, supervisor, guard, lifeguard, hr, steward, frontdesk, waterworks, dev, staging, prod, production, operator; each city's subdomain as well as its name. Job words are matched as whole words only (D-34).

Questions these leave open (stewards, attestation) are open decisions in section 3.2, with
recommendations that are not decisions.

### 2.1 Input structure, consistency and business limits (ASVS 2.1.1, 2.1.2, 2.1.3)

| Item | Current (verified) | Decided target | Open decision | Deviation and compensating control |
| :--- | :--- | :--- | :--- | :--- |
| Input structure (2.1.1, 2.2.1) | zod 4 schemas in each route (`apps/api/package.json:44`); 384 `z.object(` calls in routes and services. No shared field classes, except the cleaned text and the birth date of the public sign-up form (`apps/api/src/lib/formText.ts:17,20`): each file defines its own, for example `const uuid` in `apps/api/src/routes/people.ts:20` and `apps/api/src/routes/settings.ts:22`. Unknown keys are stripped, not refused; `.strict()` is used only in `apps/api/src/routes/publicApiWrite.ts` and `apps/api/src/routes/forecastEvents.ts`. JSON bodies are capped at 100 kB except named upload routes (`apps/api/src/app.ts:73-78`); the Dev console allows 2 MB (`apps/api/src/routes/platform/index.ts:22`). | Gap: shared field classes (name, free text, money, date, id, email, phone, postal code) and refusal of unknown fields. | D-3 (characters allowed in names). | None yet. |
| Consistency rules (2.1.2, 2.2.3) | In services, with error codes: `ENDS_BEFORE_START` (`apps/api/src/services/scheduling/onCall.ts:65`, `apps/api/src/services/scheduling/planner.ts:51`); RLS keeps every id inside the caller's city. A deck station's pool must be one of its facility's pools (`POOL_BODY_UNKNOWN`, `apps/api/src/routes/deck.ts:29-34`). | Gap: one list of rules per domain, kept with the error codes. | - | - |
| Per-person limits (2.3.2) | Per address, not per person: 1200 requests a minute signed in, 120 anonymous (`apps/api/src/lib/ipRateLimit.ts:147-149`). Per-action caps where abuse was seen: messages 30 a minute and 600 a day, 20 files an hour (`apps/api/src/services/messaging/conversations.ts:51-57`). | Gap: no per-person mutation cap. | D-4. | Punches, lone-work check-ins and help requests must never be refused (WorkSafeBC working alone). |
| Per-city limits (2.4.1) | None (no limiter keyed on the organization). | Gap. | D-5. | Same as above. |
| Workflow order (2.3.1) | State checks in services, for example pay runs and shift trades (`apps/api/src/services/shiftboard/trades.ts`). Pay runs: recalculate, approve, mark paid, void, the deposit file and the bank send each read the run under its row lock (`apps/api/src/services/payroll/payRuns.ts:481`; `apps/api/src/routes/payroll.ts:172,365,386`), so they run one after another. A run whose deposit file was created can't be voided (`VOID_AFTER_FILE`, SEC-19, `apps/api/src/routes/payroll.ts:397`), and the void and the deposit file's hash are conditional writes on the run's row (`apps/api/src/routes/payroll.ts:400`, `apps/api/src/services/payroll/payRuns.ts:606`); a run whose file is sent or on its way can't be voided or sent again (`apps/api/src/services/payroll/payRuns.ts:490`). Voiding needs a recent sign-in and gives the run's expense claims back. A send is recorded SENDING before the upload, FAILED only when the upload itself fails, and an upload that stops part-way stays SENDING (`apps/api/src/services/payroll/payRuns.ts:633`); payroll resolves it by hand after 15 minutes, with a reason (`apps/api/src/routes/payroll.ts:278`, `apps/api/src/services/payroll/payRuns.ts:487`). Approval is bound to what was prepared (2.3.5 below). | Done for pay-run state changes. | - | - |
| Human-timing floor (2.4.2) | None; the public enquiry form has a honeypot (`apps/api/src/routes/marketing.ts`). | Gap. | D-6. | A floor on signed-in flows would refuse password managers, passkeys and offline replays. |
| Two-person approval (2.3.5) | Pay runs: the preparer can't approve when `twoPersonApproval` is on (`apps/api/src/services/payroll/payRuns.ts:524`); one person, with a passkey, can only ask to switch it off, and it happens when a second person approves (`apps/api/src/routes/payroll.ts:933-942`, `apps/api/src/services/approvals/kinds.ts`). The second person is another whole-organization HR administrator or the second approver the organization named, with their own passkey or single sign-on, a recent sign-in, and never whoever asked or whom the change is about (`OWN_APPROVAL`, `NOT_AN_APPROVER`, `apps/api/src/services/approvals/approvals.ts`). Naming, changing or removing the second approver needs two people too. So does downloading everything the organization keeps: the approved request opens the download for 24 hours, to whoever asked only (`EXPORT_NEEDS_APPROVAL`, `apps/api/src/routes/dataExport.ts`). So does deleting routine records sooner: the second person sees each period, from and to, and only exactly that is applied (`CHANGED_SINCE`, `apps/api/src/services/approvals/kinds.ts`); keeping them longer applies at once (`apps/api/src/routes/settings.ts`). The change is made in the approval's transaction, under a lock on the request, and refused if whoever asked no longer holds the power (`REQUESTER_CHANGED`). An email or text code never counts as the passkey (`apps/api/src/routes/approvals.ts`), and an FH support visit can read the requests but not answer or cancel one. Every write of the pay settings locks the organization's row first (`lockTenant`, `apps/api/src/lib/tenantSettings.ts`), so a save can't put back an older choice. The approval pays exactly what was prepared and reviewed: a fingerprint of the statements and totals (`apps/api/src/services/payroll/payRuns.ts:504`) must be unchanged by the approval's recalculation and match the one the approver opened, or it's refused (`RUN_CHANGED`, `apps/api/src/services/payroll/payRuns.ts:532,537`). Whoever recalculates a run or adds or removes a one-time item becomes its preparer (`apps/api/src/routes/payroll.ts:176`, `apps/api/src/routes/payrollFull.ts:135,155`). While it's on, nobody changes their own salary, tax profile or court or CRA deduction order through HR's screens (`SELF_PAY_CHANGE`, `apps/api/src/services/payroll/payRuns.ts:555`); your own pay rate is refused outright (`OWN_PAY_RATE`, `apps/api/src/routes/staff.ts:759,803,836`). Front desk (SEC-28): the clerk who rang a sale up can't refund it (`SELF_REFUND`, `apps/api/src/services/programs/sales.ts:17`, `apps/api/src/routes/members.ts:338,587`; cancel locks the registration first, as taking payment does, `apps/api/src/routes/members.ts:333`), every refund has a reason, a program's sale is refunded only by cancelling the registration, or once its registration is cancelled (`apps/api/src/routes/members.ts:584`), and a complimentary or on-account sale needs `fees.manage` (`COMP_NEEDS_SUPERVISOR`, `apps/api/src/services/programs/sales.ts:10`, `apps/api/src/routes/members.ts:260,541`, `apps/api/src/routes/signup.ts:603`). | **Decided (decision 3, D-38, D-7):** two-person approval, with a designated second approver as the fallback, for organization-wide permission changes, bulk export or deletion, billing and contract changes, production overrides, and switching pay-run approval off; FH support co-approves when a city has no second approver (section 2.0). **Built** for switching pay-run approval off, for the second approver, for the whole-organization data export, for shorter retention, and FH support's co-approval in the Dev console: only when the organization has nobody else who could be the second person, even without a passkey yet (`CITY_CAN_DECIDE`), only while it allows support access (`NO_CONSENT`), with FH's own recent passkey, an entry in the city's audit log and an email to its HR administrators whatever their email settings (`apps/api/src/services/approvals/approvals.ts`, `apps/api/src/routes/platform/lifecycle.ts`). **Planned** (WP-18): the other changes. Derived, not decided: a request lasts 7 days; "bulk export" is the whole-organization export, and "bulk deletion" is a shorter retention period (the payroll retention years aren't counted: they only set when someone who asked to be erased is, never less than 6 years); a closed or suspended organization can still ask, approve, allow FH support and download; anyone can be named second approver if they work here and have a passkey. **Gap until organization-wide permission changes are covered:** one HR administrator can still make someone else an HR administrator, who could then approve; or change another approver's sign-in email (the old address is told) and send them a passkey reset, and so reach their account. | - | - |

### 2.2 Browser baseline and external assets (ASVS 3.1.1, 3.6.1)

| Item | Current (verified) | Decided target | Open decision | Deviation and compensating control |
| :--- | :--- | :--- | :--- | :--- |
| Browser capabilities (3.1.1, 3.7.5) | No written baseline and no capability check. Passkeys fall back to a code or password when the browser lacks WebAuthn (`apps/web/src/components/auth/MfaDialog.tsx`, `apps/web/src/components/auth/PasskeysCard.tsx`). The API sends HSTS in production (`apps/api/src/app.ts:109`); the load balancer accepts TLS 1.2 and 1.3 (`ops/terraform/edge.tf:73`). | Gap. | D-9 (version floor, secure-context and WebCrypto checks, TLS 1.3 at the edge), D-10 (HSTS preload). | WebAuthn stays optional for roles that don't need a passkey. |
| External assets (3.6.1) | None. Fonts are self-hosted (`apps/web/src/app/layout.tsx:22`, `apps/site/src/app/[lang]/layout.tsx:2`); no script or stylesheet comes from a CDN. | Keep it that way. Approved external assets: **none**. | - | The GitHub Pages demo serves sample data only (D-14). |

### 2.3 Uploads (ASVS 5.1.1)

Every upload is checked by its first bytes against one list (PDF, PNG, JPEG, WebP; no SVG,
`apps/api/src/lib/files.ts:12-21`), stored by a random id in Postgres (sealed with the city's key,
except logos), and downloaded only as an attachment with `nosniff`, `no-store` and a sandbox CSP
(`apps/api/src/lib/files.ts:121-127`). Files are not kept in S3. There is no antivirus scan, no
metadata stripping, no pixel cap and no per-person quota (gap; D-16).

| Surface | Who uploads | Types | Stated limit | Effective limit today | Storage |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Employee documents | HR, supervisors (department), the person | PDF, images | 10 MB (`apps/api/src/routes/documents.ts:26`) | 10 MB (14 MB JSON parser, `apps/api/src/app.ts:74,77`) | Sealed rows (`EmployeeDocument`, `apps/api/prisma/schema.prisma:3292`) |
| Message attachments | Staff in a conversation | PDF, images | 10 MB (`apps/api/src/services/messaging/conversations.ts:40`) | 10 MB, 20 files an hour per person | Sealed rows |
| Résumés (careers page) | Anyone, no sign-in | PDF | 5 MB (`apps/api/src/routes/applications.ts:30`) | About 70 kB: the route is behind the 100 kB parser (`apps/api/src/app.ts:73-78,92`) | Sealed rows (`JobApplication`) |
| Expense receipts | Staff | PDF, images | 14 MB of base64 (`apps/api/src/routes/expenses.ts:31`) | About 70 kB (100 kB parser) | Sealed rows, as an employee document |
| Discipline acknowledgement signature | The employee | PNG | 200 kB (`apps/api/src/routes/discipline.ts:21`) | About 70 kB (100 kB parser) | `DisciplinaryRecord.acknowledgementSignature` |
| Agreement signature | Each person at first sign-in | PNG, whole, not interlaced, holding exactly the pixels it declares (`apps/api/src/lib/files.ts:48`); only those parts are drawn in the certificate | 300 kB of base64 (`apps/api/src/routes/consent.ts:84`), 4 million pixels (`apps/api/src/routes/consent.ts:91`) | 400 kB parser (`apps/api/src/app.ts:75`) | Database row |
| City logo | Dev console (`apps/api/src/routes/platform/cities.ts:408`) | PNG, JPEG, WebP | 512 kB (`apps/api/src/services/platform/logo.ts:9`) | 512 kB (2 MB console parser, `apps/api/src/routes/platform/index.ts:22`) | `TenantLogo` bytes, not sealed |
| Trust evidence | Dev console | PDF, images | 10 MB (`apps/api/src/routes/platform/trust.ts:29`) | 10 MB (14 MB parser, `apps/api/src/routes/platform/index.ts:23`) | Sealed rows (`TrustEvidence`) |
| Staff CSV import | Dev console | CSV text | 2000 rows (`apps/api/src/services/platform/staffImport.ts:14`) | 2 MB parser; not checked to be UTF-8 | Parsed, not stored |

The target's avatar, media-recording, archive and JSON-import rows don't apply: FH shows initials,
records no media and accepts no archive or JSON file. Résumé, receipt and discipline signature
uploads don't reach their stated limits (planned fix WP-12a).

### 2.4 Authentication pathways and passwords (ASVS 6.1.1, 6.1.2, 6.1.3)

**Decided (decision 1, confirmed by the owner).** Every city staff role signs in with a passkey: a
password-only or code-confirmed session owes one on every request, whatever the role (`apps/api/src/auth/middleware.ts:187-188`).
The Dev console keeps its own rule (password, then a passkey in production) and the kiosk its device
sign-in. Someone without a passkey is guided to set one up at their next sign-in, by the first-passkey
flow, which is audited and tells them and the HR admins. **Decided (D-35):** a lost only passkey is
recovered by a one-time link (below). Open questions: union stewards (D-17e), attestation (D-36).

**Brute force.** Org sign-in: 5 wrong passwords from one network lock that network for 15 minutes,
doubling to 24 hours; 50 across networks lock the account for 15 minutes, doubling to 1 hour, except
for networks it recently signed in from; an address failing on 10 accounts is blocked for an hour
(`apps/api/src/auth/bruteForce.ts:61`). Dev console: 3, 20 and 3 (`apps/api/src/auth/bruteForce.ts:63`).
Nothing is ever locked for good. The design is in `docs/ARCHITECTURE.md:271`. Locks are audited and
the person is emailed once per account lock (`apps/api/src/routes/auth.ts:150-160`); network and
console locks aren't sent to the person (gap).

**Passwords.** At least 12 characters, at most 128, letters with digits or symbols, 5 different
characters, not on the common list (`apps/api/src/routes/auth.ts:32-39`), not containing the
person's names, email or the organization's name or subdomain (`apps/api/src/auth/commonPasswords.ts:84-91`),
and no blocked word (`apps/api/src/routes/auth.ts:47`, error `PASSWORD_BLOCKED_WORD`).
Hashed with scrypt at Node's default cost (`apps/api/src/auth/tokens.ts:167-171`). The breached-password
check against HIBP is off unless `PASSWORD_BREACH_CHECK=on` (`apps/api/src/auth/breachedPasswords.ts:1-17`).

| Blocklist item | Current | Decided target |
| :--- | :--- | :--- |
| Common words | Inline list (`apps/api/src/auth/commonPasswords.ts:6-11`), matched whole after trimming digits and symbols at the ends | Unchanged |
| FH's names and job words | FH's name anywhere in the password; the job words of section 2.0 as whole words, so `river-guard-42` is refused and `safeguard-42` isn't (`apps/api/src/auth/commonPasswords.ts:17-19`) | **Decided (decision 4, D-34);** done |
| Each city's name and subdomain | The person's own, anywhere in the password. Every other city's, as whole words, apart or joined, with or without "City of" (derived; a name under 3 letters isn't checked) (`apps/api/src/auth/commonPasswords.ts:34-64`); the names come from a database function that returns names and subdomains only, both already public on each city's sign-in page (`apps/api/db/rls.sql:109-113`) | **Decided (decision 4, D-38);** done |
| Excluded words | None of kelo, kelobot, lakeview, okanagan, kelowna and hcos is on a fixed list. A city's own name is still refused when it is a customer | **Decided (decision 4);** done |
| Dev console accounts | The same common words, job words and names, checked by the script that sets the password (`apps/api/scripts/platform-admin.ts:32`) | Derived from decision 4; done |

| Pathway | Factors today (verified) | Output | Decided target | Gaps |
| :--- | :--- | :--- | :--- | :--- |
| Org password (`apps/api/src/routes/auth.ts:111`) | Password, then a passkey for every city staff role, on every request (`apps/api/src/auth/middleware.ts:187-188`). Built-in roles holding `tenant.configure` can still sign in with a password to a closed organization or past enforced single sign-on (`apps/api/src/routes/auth.ts:167-171`) | 15-minute access token and refresh cookie (2.5) | **Decided (D-38):** a passkey for every city staff role | - |
| Org passkey (`apps/api/src/routes/passkeys.ts:40-93`) | Passkey with user verification required (`apps/api/src/services/auth/passkeys.ts:78,95`); no attestation (`apps/api/src/services/auth/passkeys.ts:75`) | Same; counts as a second factor. Where codes are allowed, a session that still owes a second factor confirms a code before adding a first passkey (`MFA_CODE_FIRST`), except a session that really signed in through single sign-on and owes a passkey, which can't use codes (`apps/api/src/routes/passkeys.ts:156`); the person is emailed on every passkey added or removed (`apps/api/src/routes/passkeys.ts:210,254`) | Unchanged; synced passkeys accepted (recommended) | Accepts RS1 credentials (`apps/api/src/services/auth/passkeys.ts:58`); in a city that turned codes off, a password-only session can still add a first passkey (owner decision, PR #86) |
| Email or text code (`apps/api/src/routes/mfaCodes.ts:72-146`) | 6 digits, 10 minutes, stored as an HMAC (`apps/api/src/services/auth/mfaCodes.ts:4,14,23`); a city can turn codes off | Never the factor (**Decided**, D-38): it only lets someone with no passkey set up their first one, a password alone can't (`apps/api/src/routes/mfaCodes.ts:43`) | **Decided (D-38):** never the factor for any city staff role | None |
| Step-up (`apps/api/src/routes/passkeys.ts:110-132`) | Passkey or password; sensitive actions need one in the last 10 minutes (`apps/api/src/auth/middleware.ts:319-332`) | New access token; a passkey also marks a second factor. Here, and with a code, a first passkey or a passkey reset, the browser's session is marked only when its refresh cookie belongs to the caller (`apps/api/src/auth/tokens.ts:194`) | Passkey only and 5 minutes for admin-level actions (open, D-17g) | Password accepted for admin-level actions |
| Single sign-on, OIDC and SAML (`apps/api/src/routes/sso.ts:24-110`) | The city's IdP. For every staff role (**Decided**, D-38, `apps/api/src/auth/middleware.ts:77-83`), it counts as the passkey only with the IdP's proof of a phishing-resistant method (amr `hwk`, `swk` or `fido`, or acr `phr`/`phrh`, `apps/api/src/services/auth/sso.ts:235`), and for admin-level powers only within 15 minutes of `auth_time`; SAML never counts (**Decided** by the owner: SAML users always confirm with an FH passkey; a city that wants to skip the extra step switches to OIDC, as the SSO settings tell HR) (`apps/api/src/services/auth/sso.ts:356`). The proof is kept on the session (`RefreshToken.ssoStrength`), and `requireAuth` applies the rule on every request, so powers given after sign-in are covered (`apps/api/src/auth/middleware.ts:183-191`). Without the proof the session owes a passkey whatever the city's `mfaRoles`, and a code is refused (`apps/api/src/routes/mfaCodes.ts:77,118`), except from a session that didn't come from single sign-on and whose person has no passkey yet, where it only opens the first one (`apps/api/src/routes/mfaCodes.ts:43-47`). A plain `mfa` amr or the city's `idpMfa` switch counts for no staff role; the `auth.sso` audit row records it by the same rule (`apps/api/src/services/auth/sso.ts:278-284,452`). Only an HR administrator for the whole organization, after a recent sign-in, in a session with a passkey or single sign-on's phishing-resistant proof (a code no longer counts, D-38), configures or removes it (`SSO_HR_ONLY`, `apps/api/src/routes/sso.ts:154-168`). An account that keeps its password under enforced sign-on (HR_ADMIN or `tenant.configure`, `apps/api/src/services/auth/sso.ts:387`) is linked to a directory account only from its own session in the same browser with a passkey proven in the last 10 minutes, never a code (`apps/api/src/auth/middleware.ts:355-358`, `apps/api/src/routes/sso.ts:30-43`), and only while that session still stands when they come back: not signed out, and no password reset, passkey removal or link clearing has ended their sessions meanwhile (the session's family and the sessions version are in the signed state, `apps/api/src/services/auth/sso.ts:397-400`); otherwise `SSO_LINK_FIRST` (`apps/api/src/services/auth/sso.ts:433`). Every refusal is an `auth.sso.refused` audit row (`apps/api/src/services/auth/sso.ts:456`) | One-time code exchanged for the normal session, once: the person's sessions are locked before the code is used, and it is used only if it still can be (`apps/api/src/auth/authTokens.ts:36-37`, `apps/api/src/routes/sso.ts:93`) | **Derived** from decision 1 by the gap analysis (not stated in it); done (WP-38). Every city staff role (**Decided**, D-38). Administrators with a link from before the linking rule set up a new passkey at release (**Decided** by the owner, 2026-12-22, section 2.0) | A session that owes a passkey can still enrol a first passkey (SEC-02, until WP-4/WP-9); this is audited and the person and the HR admins are told (`apps/api/src/routes/passkeys.ts:209-223`), and marked `afterUnprovenSso` in the audit log only when the session really came from single sign-on (`apps/api/src/routes/passkeys.ts:138`). A built-in `tenant.configure` holder's first passkey, enrolled from an unproven SSO session, then signs in on its own under enforced single sign-on (`apps/api/src/routes/passkeys.ts:71-75`), until it is removed: by its owner, by a passkey reset (D-35), or by the reset at release (below). Every session open at the release for a person linked to single sign-on, with or without a second factor, is marked 'legacy' by its migration, so it comes under the rule too; unlike a real SSO sign-in, it may still need a code before its first passkey (`MFA_CODE_FIRST`) (`apps/api/prisma/migrations/20261124170000_sso_strength/migration.sql`). During a rolling deploy, a refresh served by a task on older code drops the recorded proof. Custom-role administrators still link on first use (follow-up). **Reset at release** (decided 2026-12-22): links made before PR #107 are removed once, with every passkey of their holders. Who: accounts that keep a password under enforced sign-on and custom-role administrators, active or not, judged by their powers when it runs. A link counts as made before the rule when the person's first single sign-on (the first `auth.sso` audit row) came before the rule took effect here, or isn't on record (`apps/api/db/rls.sql:94`). When: in a job of the worker's own hourly round, the first of which is at its start (`apps/api/src/worker.ts:200`, `apps/api/src/services/auth/ssoLinks.ts:58`); the organization's retention is a separate job that doesn't wait for it. It works in short transactions, so an organization's size isn't held to one's time limit: a page of accounts at a time (`apps/api/src/services/auth/ssoLinks.ts:110`), then each administrator in a transaction of their own (`apps/api/src/services/auth/ssoLinks.ts:136`). A person whose reset fails doesn't hold up the others: the run goes on and fails at the end (`apps/api/src/services/auth/ssoLinks.ts:76-103`). An organization whose run fails is reported and tried again the next hour without holding up the others (`apps/api/src/lib/perTenant.ts:31`). Its first time through an organization it also finds the administrators whose link is already gone (the provider was changed or removed, or #169's clean-up cleared it and left the passkeys), from their `auth.sso` rows of before the rule and that clean-up's `auth.sso.link_cleared` rows (`apps/api/src/services/auth/ssoLinkPasskeys.ts:44`). It removes the link and all the person's passkeys and ends every session and unused sign-in link (under the sessions lock, with the sessions version raised, `apps/api/src/services/auth/ssoLinkPasskeys.ts:76`, `apps/api/src/auth/endSignIns.ts:12`; a passkey being added at that moment is refused, `apps/api/src/routes/passkeys.ts:200-202`), audits it with the number of passkeys, and tells the person and the HR administrators, the person by email too when passkeys went; whoever linked again under the rule keeps that link and is told so (`apps/api/src/services/auth/ssoLinkPasskeys.ts:78`). Once: an `auth.sso.passkeys_reset` audit row, written in the same transaction, marks each person reset, and one for the organization, written only after the last of them, when every reset went through (`apps/api/src/services/auth/ssoLinks.ts:62-69`), marks it done, so a passkey set up afterwards is never removed and someone made an administrator later isn't reset; two runs in one organization, and a linking sign-in, take turns at each step (`apps/api/src/services/auth/ssoLinkPasskeys.ts:19`), and an interrupted run keeps the people it reset, rolls back only the one it was at, and the next one goes on. Links that stay are stamped only after the organization's row (`apps/api/src/services/auth/ssoLinks.ts:70-72`), so someone made an administrator between a failed run and the next is reset with their old link. Before the run, sign-in already treats such a link of a link-first account as unlinked (`apps/api/src/services/auth/sso.ts:427`), and linking from the person's own session does the same reset and answers `SSO_LINK_FIRST`, because the passkey behind that session went with the others (`apps/api/src/services/auth/sso.ts:437-440`). Changing or removing the provider runs the whole clearing first, in the same request, and empties the links and saves the change in one transaction only once it is complete; if anyone's reset fails, the request does, with the provider unchanged (`apps/api/src/routes/sso.ts:177-213`). Changes take turns, before the current provider is read, so one sent twice is made once; and right before saving, whoever asked must still be an active HR administrator (`ACCOUNT_INACTIVE` or `SSO_HR_ONLY`, `apps/api/src/routes/sso.ts:187-205`). They get back in with their password (or a password reset email), a code where the city uses them, and a new first passkey, then link again; a custom-role administrator through single sign-on (`apps/api/test/integration/ssoLinkPasskeys.test.ts`). What it can't reach: (1) someone whose link was already gone and whose old sign-ins aren't in the audit log (each one has been audited since single sign-on was built, so only if rows are missing), and likewise someone who replaced such an unrecorded link under #169's code (`linked_again`), whose row doesn't say whether the old link came before the rule; (2) a link stamped by #169's code, if an environment ran it before this change: the passkeys go but that link stays, even if it was made with one of them, or was kept because the person wasn't an administrator then; the same goes for a link stamped by a run of #193's code that failed or was stopped, whose holder became an administrator before the next run; (3) someone who isn't an administrator when it runs and becomes one later; (4) a link or a passkey made through a task still on older code during the rolling deploy: the link counts as made under the rule, and the passkey doesn't wait for the reset. An access token of an ended session can still be accepted for up to 30 seconds (`apps/api/src/services/people/customRoles.ts:272`), but not to set up a passkey or link an account. Links kept are stamped (`User.ssoLinkCheckedAt`, also set when a link is made, `apps/api/src/services/auth/sso.ts:447`) |
| Password reset and invitation (`apps/api/src/routes/auth.ts:297-326`) | Emailed one-time link. An invitation is sent again only to an account that was never set up (`ALREADY_SET_UP`, `apps/api/src/routes/staff.ts:650`), and links go to the sign-in email, which only someone covering the person's access can change (2.6) | Sets a password; ends every session and every access token issued before it, under the sessions lock (`apps/api/src/routes/auth.ts:316-318`), and sends a `password_changed` notification (`apps/api/src/routes/auth.ts:319`). The link works once: the person's sessions are locked before it is used (`apps/api/src/auth/authTokens.ts:36-37`), and before a new one retires the older ones (`apps/api/src/auth/authTokens.ts:20`) | - | An email on every reset is planned (WP-4) |
| Email change confirmation (`apps/api/src/routes/auth.ts:285`, `apps/api/src/services/people/emailChange.ts:64-83`) | For an account that has signed in before, a new sign-in email is a one-time link sent to the new address (`EMAIL_CHANGE`); the old address is told at once and again when it changes. A never-used account changes directly | Replaces the email and ends every session as a reset does: under the sessions lock, refresh tokens revoked and the sessions version raised so earlier access tokens stop working, and unused links end (`apps/api/src/services/people/emailChange.ts:53-61`). Used once, as a reset link is (`apps/api/src/auth/authTokens.ts:36-37`) | - | The link is a bearer secret until used or expired |
| Facility kiosk (`apps/api/src/routes/kiosk.ts:165-269`) | Paired tablet secret, employee number and a 4-6 digit PIN, scrypt-hashed; lock rules in section 5 | A punch only, no session | **Decided (D-38):** kiosk keeps its device sign-in | Reduced-assurance pathway by design; 6-digit PINs open (D-17j) |
| Dev console (`apps/api/src/routes/platform/auth.ts:29`, `apps/api/src/routes/platform/passkeys.ts`) | Password, then a passkey, required in production (`apps/api/src/auth/platform.ts:39-42,223-229`) | Console session, 15 minutes without use, 4 hours at most, one at a time (2.5) | **Decided (D-38):** outside the every-staff-role rule; keeps password then passkey in production | First passkey can be added from a password-only session |
| FH support visit (`apps/api/src/services/platform/support.ts:19-35`, `apps/api/src/routes/support.ts:24-48`) | Console session with step-up, plus the city's written consent; 2-minute one-time code | Read-only session of up to 30 minutes | Unchanged | The code is a bearer secret for 2 minutes |
| Public API key (`apps/api/src/services/integrations/apiKeys.ts:56-62`, `apps/api/src/routes/publicApi.ts`) | 256-bit key, SHA-256 stored, optional expiry and IP ranges | Each call checked | Default 12-month expiry, IP ranges for write keys (recommended, D-17i) | Expiry optional |
| Calendar feed link (`apps/api/src/routes/calendar.ts:40-47,96`) | 192-bit secret in the URL, SHA-256 stored | Read-only feed of the person's shifts | Keep (recommended, D-20d) | No expiry |
| Union Hub (`apps/api/src/unionApp.ts:35`, `apps/api/src/lib/unionAccess.ts:73`) | The organization's access token, checked by the main API at its private address with the same chain as every API route; the separate hub holds neither the signing secret nor the app database role | Same session | Steward passkey (recommended, D-17e) | Hub assurance equals the employer app's |

### 2.5 Sessions (ASVS 7.1.1, 7.1.2, 7.1.3)

**Decided (decision 2).** Staff: 30 minutes idle, 12 hours absolute, at most 3 sessions. Admins: 15
minutes idle, 4 hours absolute, 1 session. Punch in and out and safety check-ins keep working through a
quick passkey or PIN re-entry. On the N+1 sign-in, confirm with a second factor, end the oldest session
and notify the person; a self-service session list; admins can end sessions.

**Built** for organization sign-ins: the idle and absolute limits, the re-entry (quick punch, below), the
number of sessions, the notice, the session list and HR ending a person's sessions; and the same limits
for the Dev console. Derived, not decided: "admins" are the people holding an HR-level power
(`apps/api/src/auth/middleware.ts:63,72`); "idle" is time without a tap, a key or a scroll, because screens
refresh by themselves; a warning shows 2 minutes before the idle end and 5 minutes before the absolute one.
On a personal phone the kiosk PIN works only on a device the person has signed in on before, for those
two things only (D-33). Derived too: the notice is an in-app one, not an email; the N+1 sign-in without a
second factor ends nothing and can do nothing but give one; "admins can end sessions" means HR
(`users.write`), for the people in their scope, and it forgets quick punch on their devices.

| Session type | Current (verified) | Decided target | Open decision | Deviation and compensating control |
| :--- | :--- | :--- | :--- | :--- |
| Organization (staff and admins) | One row per sign-in (`UserSession`), checked on every request with the limits of the person's current powers (`apps/api/src/auth/middleware.ts:167-181`, `apps/api/src/auth/sessions.ts:17-138`): 401 `SESSION_IDLE`, `SESSION_EXPIRED` or `SESSION_ENDED`. HS256 access token, 15 minutes, kept in memory in the page (`apps/api/src/config.ts:67`, `apps/api/src/auth/tokens.ts:51-58`, `apps/web/src/lib/api.ts:31`), naming its session (`sid`); opaque refresh token in the HttpOnly, SameSite=Strict cookie `fc_refresh`, path `/api/auth`, until 12 hours after the sign-in, however often it is renewed (`apps/api/src/routes/auth.ts:51-57`, `apps/api/src/auth/tokens.ts:74-139`). Only the hash is stored; a reused token ends its session. A sign-in takes one of the person's places on its first request that owes nothing else (`admitSession`, `apps/api/src/auth/sessionCount.ts`, under a per-person lock); when all are taken it owes a second factor (403 `MFA_REQUIRED`), then ends the oldest (`replaced`; that device gets 401 `SESSION_REPLACED`) and the person is told in the app. The person's own list, ending one or all others, and HR ending everything: `apps/api/src/routes/sessions.ts`. Logout ends the presented session, its access token included (`apps/api/src/routes/auth.ts:236-246`). | Staff 30 min / 12 h / 3; admins 15 min / 4 h / 1. **Done** | D-12 (cookie prefix; bearer token kept as a deviation, recommended) | The page says how long ago the person last did something (`x-fh-idle`, `apps/web/src/lib/activity.ts`), so someone holding a stolen token could claim to be active; the absolute limit, set by the server's clock, still ends it. A session's times are cached up to 30 s and read again before anyone is refused. A device without a connection signs out once it is back; once signed out, clocking in needs a connection (quick punch asks the API), while a tap that meets the sign-out itself is kept on the phone and sent at the next quick punch or sign-in (`apps/web/src/lib/offlinePunches.ts` `punchNow`). An open live-update stream (ids only) can outlast the limit until its access token expires. A changed role applies the new number at the next sign-in, not by ending sessions already open; its time limits apply at once. The list names each device by browser and system only ("Chrome, Windows", `apps/api/src/auth/deviceLabel.ts`), from the browser's own claim. A token without `sid`, from the version before, takes no place and is accepted for its 15 minutes (to be removed a release later); confirming who you are with that session's cookie gives the new token its `sid`, and without the cookie renews it for 15 more minutes, each time with fresh proof. Access tokens also carry the person's sessions version (`sv`); ending their sessions raises it, and `requireAuth` refuses an older token with 401 `SESSION_ENDED` (`apps/api/src/auth/middleware.ts:157`), cached up to 30 s and cleared in every API process after the change. A refresh reads the version under the same lock as the change (`apps/api/src/auth/tokens.ts:116`, `apps/api/src/auth/sessions.ts:52`). |
| Dev console | Opaque token in the `fh_platform` cookie, path `/api/platform`, SHA-256 stored, held to `ADMIN_LIMITS` on every request (`requirePlatformSession`, `apps/api/src/auth/platform.ts`): 401 `SESSION_IDLE` after 15 minutes without use, `SESSION_EXPIRED` after 4 hours. One at a time: a sign-in with its passkey ends the account's other one (`SESSION_REPLACED`, audited as `session.replaced`), under a lock on the account, and tells its owner by email (`TrustAlert`, kept out of the Trust pages others read, `apps/api/src/services/trust/reminders.ts:79-103`) | Admin values (15 min / 4 h / 1). **Done** | - | Use is what the page reports (`x-fh-idle`), as for organizations. The cookie lasts an hour longer than the session, so that the answer can say why it ended. A password alone opens nothing and ends no other device's sign-in; in the same browser it takes the place of the one there, without a notice (audited as `session.renewed`). Email depends on the mail service, as every alert does |
| FH support visit | Read-only, at most 30 minutes and never past the city's grant (`apps/api/src/services/platform/support.ts:19,34`); cookie `fh_support`, path `/api/auth/support` (`apps/api/src/routes/support.ts:19-20`); every page audited (`apps/api/src/auth/middleware.ts:231`) | Unchanged | - | Logout clears the cookie only; the visit's own end time still holds (`apps/api/src/routes/support.ts:63-68`) |
| Kiosk tablet | Device secret, SHA-256 stored, in the `fh_kiosk` cookie, path `/api/kiosk`, 400 days, until someone with `timeclock.review` unpairs it (`apps/api/src/routes/kiosk.ts:143-146`, `apps/api/src/routes/kiosk.ts:68`) | **Decided (D-38):** keeps its device sign-in | D-18d (re-pairing interval; recommended: no forced expiry, show last-seen) | Reduced assurance by design: a punch only, no session |
| Quick punch, on a person's own device (`apps/api/src/routes/quick.ts`) | The device: 256 random bits, SHA-256 stored, in the HttpOnly, SameSite=Strict cookie `fh_quick`, path `/api/quick`, for 30 days from the last full sign-in with its second factor (`apps/api/src/routes/quick.ts:72-107`). Forgotten on signing out by hand, when someone else signs in on it, after 5 wrong PINs in a row (`apps/api/src/routes/quick.ts:158-187`), when the person is deactivated or offboarded, when their organization is closed, and when their sessions are ended (`apps/api/src/routes/quick.ts:55-66`). A passkey, or the kiosk PIN, then gives a 5-minute access token marked `quick` (`apps/api/src/routes/quick.ts:189-220`), kept in the page's memory, that can't be renewed | **Decided (decision 2, D-33);** done. The 30 days, forgetting the device and including the help button are derived | - | Reduced assurance by design: `requireAuth` refuses the token everywhere except the person's punches and working-alone check-in and help (`apps/api/src/auth/middleware.ts:109-116`, `apps/api/src/auth/middleware.ts:149`), and no second factor is asked there. The sign-in page of a known device shows the person's first name |
| Union Hub | Same access token as the organization, checked by the main API on each request (`apps/api/src/unionApp.ts:35`, `apps/api/src/lib/unionAccess.ts:73`) | Follows the organization's | - | - |
| Single sign-on | Ends in a normal organization session; the IdP session isn't followed and there is no back-channel or SAML logout (`apps/api/src/routes/sso.ts:86-110`) | - | D-18 | - |
| GitHub Pages demo | No server session: the demo answers from sample data in the page (`apps/web/src/lib/demoApi.ts`) | n/a | - | - |

Credential and factor changes: a password reset ends every session (`apps/api/src/routes/auth.ts:316-318`).
Changing a password or removing a passkey ends every other session, refresh and access tokens alike,
and emails the person (`apps/api/src/routes/staff.ts:158-159`, `apps/api/src/routes/passkeys.ts:252`,
`apps/api/src/auth/tokens.ts:147`). Adding a passkey emails the person but leaves other sessions
(gap), and so does changing a text number (gap, WP-4). Re-enabling or resetting a console admin ends
their console sessions (`apps/api/src/auth/platform.ts:68`). Sign-out clears what the app keeps on the phone except
lesson attendance not sent yet, kept per person and sent when they next sign in (`apps/web/src/lib/offlineAttendance.ts`); FH doesn't send `Clear-Site-Data` (D-11).

### 2.6 Authorization: permission matrix, scope and route inventory (ASVS 8.1.1, 8.1.2)

- **Permission matrix:** `apps/api/src/auth/permissions.ts:7` (permissions) and
  `apps/api/src/auth/permissions.ts:122` (built-in roles). Routes check permissions, never role names.
  The Dev console can override a role's permissions per city, and cities add custom roles
  (`apps/api/src/services/people/customRoles.ts`). Who sees what, by role, is in
  [docs/SECURITY-LEGAL-AUDIT.md section 5A](docs/SECURITY-LEGAL-AUDIT.md); its Payroll row says
  "department scope", which the payroll person routes don't check themselves (below).
- **Between cities:** row-level security on every city table, checked by
  `apps/api/test/integration/crossCity.test.ts` and `apps/api/test/integration/rls-coverage.test.ts`.
- **Department and facility scope:** a person limited to a department can't open anyone outside it
  on `/users/:id/...` and onboarding routes, through one guard on the decoded, lower-case path
  (`apps/api/src/routes/features.ts:113-129`, `apps/api/src/lib/canonicalPath.ts`); other routes call scope helpers
  (`apps/api/src/services/people/scope.ts`) handler by handler. There is no central policy point
  (gap) and no route refuses a department-limited holder of an organization-wide permission
  (`requireWholeOrganization` is not on main; open PRs #50 and #54; WP-3).
- **Sign-in identity (SEC-01/05/12/17):** a person's sign-in email, status and offboarding change only by
  an editor whose access covers theirs: an HR administrator for the whole organization, or someone holding
  every supervisory or administrator capability the person holds. Never an HR administrator's or union
  steward's by anyone else (`ACCOUNT_PROTECTED`; `SESSIONS_PROTECTED` for ending their sign-ins; `apps/api/src/services/people/emailChange.ts:30`, called from
  `apps/api/src/services/people/staffAdmin.ts:151,204` and `apps/api/src/routes/sessions.ts:122`). A public API key can't change the email of anyone with
  supervisory or administrator access (`KEY_CANNOT_CHANGE_EMAIL`, `apps/api/src/routes/publicApiWrite.ts:266`).
- **Field-level rules (8.1.2):** response shapes are hand-picked per route (`apps/api/src/routes/serializers.ts`);
  there is no per-model table of readable and writable fields (gap).
- **Dev console:** every console admin can do every console action, except Trust (`trust.read`,
  `trust.manage`, `apps/api/src/routes/platform/trust.ts:35`) and releases (`releases.manage`,
  `apps/api/src/routes/platform/updates.ts:28`). Splitting the rest is open (D-19).
- **Contextual risk engine (8.1.3, 8.2.4):** none. Open (D-19); punch and safety routes would never be
  denied.

Route inventory. "Reached through": **org** = signed-in organization API behind `requireAuth`, the
department guard and the agreement check (`apps/api/src/routes/features.ts:110-130`); **public** =
no sign-in, organization from the address (`apps/api/src/app.ts:92`); **anon** = no sign-in, no
organization; **console** = Dev console session (`apps/api/src/routes/platform/index.ts:26`);
**key** = city API key; **device** = paired kiosk; **hub** = the Union Hub service. Permissions are
those the file names in `requirePermission(...)` or checks inline.

| Route file | Reached through | Permissions checked | Notes |
| :--- | :--- | :--- | :--- |
| `apps/api/src/routes/accommodation.ts` | org | accommodation.manage | |
| `apps/api/src/routes/accounting.ts` | org | accounting.manage | The pay runs finance posts (`/accounting/runs`, `apps/api/src/routes/accounting.ts:20-24`) need it for the whole organization, like the journal |
| `apps/api/src/routes/applications.ts` | public, org | jobs.manage, users.write | Anonymous résumé upload |
| `apps/api/src/routes/approvals.ts` | org | tenant.configure to name the second approver; otherwise the person's own requests, and everyone's for those who can approve | 2.1; answering needs a passkey, a recent sign-in and to be another eligible person; never an FH support visit |
| `apps/api/src/routes/attendance.ts` | org | availability.self, leave.manage, schedule.write, timeclock.review, timeoff.approve, timeoff.self | A request with an approval chain: the manager step needs timeoff.approve, the HR step leave.manage (`apps/api/src/services/people/timeOff.ts` decideTimeOff, LEAVE_STEP_NOT_YOURS) |
| `apps/api/src/routes/auth.ts` | public | none (sign-in); `tenant.configure` decides who may still sign in with a password to a closed or single-sign-on-only organization (`apps/api/src/routes/auth.ts:165`) | 2.4 |
| `apps/api/src/routes/benchmarks.ts` | org | reliability.read, tenant.configure | |
| `apps/api/src/routes/benefits.ts` | org | benefits.manage | For the whole organization on every route, including the people to enrol (`/benefits/people`, `apps/api/src/routes/benefits.ts:22-24`) |
| `apps/api/src/routes/bidding.ts` | org | bidding.bid, bidding.manage, bidding.observe, tenant.configure | |
| `apps/api/src/routes/billing.ts` | anon (Stripe webhook, signed), org | billing.manage | |
| `apps/api/src/routes/calendar.ts` | org, anon (feed link) | shifts.self | 2.4 |
| `apps/api/src/routes/care.ts` | org | care.manage, deck.rotate | A break request (`/me/care/:id/break`) goes to deck.rotate holders on shift at the facility, else care.manage holders, each only if their department scope reaches the person and the facility (`usersWithPermission` with `about`, `apps/api/src/services/notifications/notifier.ts`) |
| `apps/api/src/routes/communication.ts` | org | announcements.post, logbook.write | |
| `apps/api/src/routes/consent.ts` | org | none (each person's own agreement) | |
| `apps/api/src/routes/context.ts` | helper | none | Finds the organization from the address: only a subdomain that is one DNS label is looked up (`apps/api/src/routes/context.ts:33,69`), and only organizations that exist are cached, at most 5,000 for a minute (`apps/api/src/routes/context.ts:29,35`), so made-up host names can't grow the cache (SEC-16) |
| `apps/api/src/routes/coverage.ts` | org | coverage.manage, schedule.write | |
| `apps/api/src/routes/customFields.ts` | org | tenant.configure, users.read | Definitions: tenant.configure, whole organization only (403 for a department-limited role). Values on the staff file: users.read to see, then each field by its access (HR-only fields need users.write and never reach FH support; manager-level fields users.read, users.scheduling to change), the person reached through department scope (`apps/api/src/services/people/customFields.ts` canView, canEdit); HR-only values are sealed with the organization key |
| `apps/api/src/routes/dataExport.ts` | org | tenant.configure | Whole-organization export, asked for by an HR administrator with a second factor and a recent sign-in, and approved by a second person (2.1). One export per organization at a time across API processes, held by a session-level advisory lock on a connection outside any transaction, so no idle timeout ends it part-way; at most two per process (`EXPORT_RUNNING`, `apps/api/src/services/platform/cityExport.ts:135-143`, `apps/api/src/routes/dataExport.ts:104`) |
| `apps/api/src/routes/deck.ts` | org | compliance.report, deck.rotate, ops.configure, schedule.write | The facility guard reads only the query and refuses a repeated `facilityId` (`apps/api/src/routes/deck.ts:17-28`); rotate, close and station creation check the body's facility (`apps/api/src/routes/deck.ts:55,106,124`), and PATCH checks the stored station's (`apps/api/src/routes/deck.ts:78-79`). Tested in `apps/api/test/integration/deckScope.test.ts` (WP-2). Gap: a facility limit on a custom role applies only when the role also holds a supervisory permission (`apps/api/src/services/people/customRoles.ts:107-112`), so a deck-only role limited to one pool reaches every pool (WP-3). |
| `apps/api/src/routes/departments.ts` | org | tenant.configure, users.read | |
| `apps/api/src/routes/discipline.ts` | org | discipline.read, discipline.write, users.write | |
| `apps/api/src/routes/documents.ts` | org | documents.manage, expenses.approve | 2.3 |
| `apps/api/src/routes/emailPrefs.ts` | anon (signed unsubscribe link) | none | |
| `apps/api/src/routes/emergencyContacts.ts` | org | lonework.monitor, users.write | |
| `apps/api/src/routes/expenses.ts` | org | expenses.approve, expenses.self | |
| `apps/api/src/routes/features.ts` | org | incidents.create, incidents.read, ops.chemical.record, ops.page_head_guard, ops.pool.close, ops.status.read, payroll.export, reliability.read, schedule.assist, shiftboard.approve, shiftboard.assign_emergency, shiftboard.claim, shiftboard.post, timeclock.punch, timeclock.review, users.privacy | Mounts the signed-in API. Taking an offer off the board: the person who posted it, or someone with the shift in their scope (`apps/api/src/routes/features.ts:300`) |
| `apps/api/src/routes/fill.ts` | org | availability.self, schedule.assist, schedule.write, tenant.configure | |
| `apps/api/src/routes/fleet.ts` | org | fleet.inspect, fleet.manage | |
| `apps/api/src/routes/forecastEvents.ts` | org | schedule.write | |
| `apps/api/src/routes/hr.ts` | org | grievances.manage, leave.manage, performance.manage, timeoff.approve, training.manage, users.write; the HR dashboard counts also check accommodation.manage, benefits.manage, injury.manage, jobs.manage, payroll.export, reliability.read inline | |
| `apps/api/src/routes/injury.ts` | org | injury.manage | A related incident report must be one the caller can see: this organization and their scope (`apps/api/src/routes/injury.ts:66`) |
| `apps/api/src/routes/integrations.ts` | org | tenant.configure | API keys and webhooks |
| `apps/api/src/routes/jobs.ts` | public, org | jobs.manage | |
| `apps/api/src/routes/kiosk.ts` | device, org | timeclock.punch, timeclock.review | 2.4, 2.5 |
| `apps/api/src/routes/leaveTypes.ts` | org | leave.manage, payroll.approve, tenant.configure | Kinds of leave: whole organization only (a department-limited role gets 403); changing a pay code also needs tenant.configure or payroll.approve (LEAVE_PAY_CODE_NOT_YOURS) |
| `apps/api/src/routes/lessons.ts` | org | schedule.write | |
| `apps/api/src/routes/lieu.ts` | org | leave.manage, payroll.export | |
| `apps/api/src/routes/loneWork.ts` | org | lonework.monitor, lonework.self | A position is kept only while the worker shares it: at start (`apps/api/src/routes/loneWork.ts:66`), and on check-in, help and live updates (`apps/api/src/routes/loneWork.ts:100`, `apps/api/src/routes/loneWork.ts:165`, `apps/api/src/routes/loneWork.ts:149`) through one write that itself requires the session to be open and sharing (`apps/api/src/services/safety/loneWork.ts:122`), so an end or sharing turned off that commits first wins. Turning sharing off, ending the session or a monitor closing it removes the position (`apps/api/src/services/safety/loneWork.ts:115`, `apps/api/src/routes/loneWork.ts:128`, `apps/api/src/routes/loneWork.ts:183`, `apps/api/src/routes/loneWork.ts:256`), and so does deactivating or offboarding the worker (`apps/api/src/services/safety/loneWork.ts:129`, `apps/api/src/services/people/staffAdmin.ts:182`, `apps/api/src/routes/hr.ts:558`). The daily retention run, in each organization's own context, clears anything left (`apps/api/src/services/privacy/retention.ts:81-84`). |
| `apps/api/src/routes/marketing.ts` | anon | none | Enquiry form |
| `apps/api/src/routes/members.ts` | org | fees.manage, lessons.plan, members.manage; refunds and registration cancellations with a refund need someone other than the seller and a reason; complimentary and on-account sales need fees.manage; passing the waitlist needs members.manage and a reason (`apps/api/src/routes/members.ts:428,431`) | The cash-out shows the day's refunds and each clerk's sales (`apps/api/src/routes/members.ts:599`) |
| `apps/api/src/routes/messages.ts` | org | messages.groups, messages.investigate, messages.use, tenant.configure | A department's conversation follows the department: people who left it, or whose manager row was removed, are taken out (`apps/api/src/services/messaging/conversations.ts:269`) before every list, read, send, read receipt, file and push preview (`apps/api/src/services/messaging/conversations.ts:374`, `apps/api/src/services/messaging/conversations.ts:400`, `apps/api/src/services/messaging/conversations.ts:460`, `apps/api/src/services/messaging/conversations.ts:559`, `apps/api/src/services/messaging/conversations.ts:581`, `apps/api/src/services/messaging/conversations.ts:689`). A shift's conversation keeps the people who were on the shift; it goes read-only after the shift |
| `apps/api/src/routes/mfaCodes.ts` | public (signed in) | none (own account) | 2.4 |
| `apps/api/src/routes/notifications.ts` | org | none (own notifications) | Server-Sent Events |
| `apps/api/src/routes/observability.ts` | anon | none | `/metrics` needs `METRICS_TOKEN`; client error reports |
| `apps/api/src/routes/onboarding.ts` | org | onboarding.configure, onboarding.hr, onboarding.lead | |
| `apps/api/src/routes/ops.ts` | org | incidents.read, ops.chemical.record, ops.chemical.signoff, ops.configure, ops.headcount.record, ops.status.read | |
| `apps/api/src/routes/overtime.ts` | org | overtime.manage, seniority.read, shiftboard.approve | |
| `apps/api/src/routes/passkeyReset.ts` | org (sending, and using: `/api/auth/passkey-reset`, mounted right after requireAuth and before consent, `apps/api/src/routes/features.ts:112`) | HR_ADMIN or the designated department manager (in code, `apps/api/src/services/auth/passkeyReset.ts:28`); the person's own session | Passkey resets (D-35): sent by an HR administrator (within their scope) or the person's department manager, never to oneself; a one-time link for 30 minutes, used only from the person's own session, which ends their other sessions and retires any other link; audited, the person and the HR admins told. The Dev console sends one through `apps/api/src/routes/platform/cities.ts:477` |
| `apps/api/src/routes/passkeys.ts` | public (sign-in), org | tenant.configure; users.write chooses who hears of a first passkey added after an unproven single sign-on | 2.4 |
| `apps/api/src/routes/payees.ts` | org | payroll.export | |
| `apps/api/src/routes/payroll.ts` | org | pay.self, payroll.approve, payroll.export; void needs a recent sign-in; your own tax profile is someone else's to change while pay runs need two people (`apps/api/src/routes/payroll.ts:507`) | SIN, pay profile and bank routes (`apps/api/src/routes/payroll.ts:497-583`) rely on the central person guard only. Resolving a stuck bank send (`POST /payroll/runs/:id/transmissions/:tid/resolve`, `apps/api/src/routes/payroll.ts:278`) needs `payroll.approve`, a recent sign-in, the run's scope and a reason |
| `apps/api/src/routes/payrollFull.ts` | org | payroll.approve, payroll.export; your own salary and court or CRA deduction orders are someone else's to set or end (`apps/api/src/routes/payrollFull.ts:56,80,210,230`) | |
| `apps/api/src/routes/payrollProvider.ts` | org | payroll.approve, payroll.export | Whole organization only (`holdsForWholeOrganization`, also for the claims download, `apps/api/src/routes/features.ts:530`). Expense claims in a downloaded provider file are held, then marked reimbursed or put back (`apps/api/src/routes/payrollProvider.ts:255`), with a recent sign-in, under the organization's provider lock (`apps/api/src/routes/payrollProvider.ts:194,265`) so two sends never pay a claim twice |
| `apps/api/src/routes/people.ts` | org | reliability.read, reliability.write | |
| `apps/api/src/routes/planner.ts` | org | schedule.write | |
| `apps/api/src/routes/platform/auth.ts` | anon (console sign-in) | none | 2.4 |
| `apps/api/src/routes/platform/billing.ts` | console | any console admin | |
| `apps/api/src/routes/platform/books.ts` | console | any console admin | |
| `apps/api/src/routes/platform/cities.ts` | console | any console admin | |
| `apps/api/src/routes/platform/consents.ts` | console | any console admin | |
| `apps/api/src/routes/platform/index.ts` | console | none | Mounts the console API |
| `apps/api/src/routes/platform/integrations.ts` | console | any console admin | |
| `apps/api/src/routes/platform/leads.ts` | console | any console admin | |
| `apps/api/src/routes/platform/lifecycle.ts` | console | any console admin | Changes, support visits and second approvals for a city need a recent passkey (`requirePlatformStepUp`) |
| `apps/api/src/routes/platform/passkeys.ts` | console | own passkeys | |
| `apps/api/src/routes/platform/payroll.ts` | console | any console admin | |
| `apps/api/src/routes/platform/payrollTax.ts` | console | any console admin | |
| `apps/api/src/routes/platform/trust.ts` | console | trust.read, trust.manage | |
| `apps/api/src/routes/platform/updates.ts` | console | releases.manage | |
| `apps/api/src/routes/policies.ts` | org | policies.manage | |
| `apps/api/src/routes/preferences.ts` | org | preferences.self, schedule.write | |
| `apps/api/src/routes/programs.ts` | org | lessons.plan, or members.manage where either may (`anyOf`) | |
| `apps/api/src/routes/publicApi.ts` | key | key scopes | [docs/PUBLIC-API.md](docs/PUBLIC-API.md) |
| `apps/api/src/routes/publicApiShared.ts` | helper | users.write | Shared by the key routes. `assertKeyOwnerSeesEveryone`: a key reads or writes custom fields only while its maker is active and holds users.write for the whole organization (KEY_OWNER_INACTIVE, KEY_OWNER_LACKS_PERMISSION) |
| `apps/api/src/routes/publicApiWrite.ts` | key | write scopes; timeoff.approve of the key's maker | |
| `apps/api/src/routes/publicLogo.ts` | anon | none | |
| `apps/api/src/routes/quick.ts` | public (known device), org | timeclock.punch, lonework.self | 2.5; device, passkey or kiosk PIN |
| `apps/api/src/routes/sessions.ts` | org | users.write (ending another person's sessions, within scope, never one's own); the rest is the person's own | 2.5; own sign-ins and quick punch devices, by id and owner; each ending audited |
| `apps/api/src/routes/reporting.ts` | org | users.read | Reporting lines |
| `apps/api/src/routes/reports.ts` | org | per report, in `apps/api/src/services/reports/catalog.ts` | |
| `apps/api/src/routes/roles.ts` | org | roles.manage, tenant.configure, users.read | |
| `apps/api/src/routes/rotations.ts` | org | schedule.write, winter.callout | The people to schedule (`/schedule/people`, `apps/api/src/routes/rotations.ts:22-28`) are only those in the caller's departments (`peopleWhere`) |
| `apps/api/src/routes/scheduling.ts` | org | schedule.read, schedule.write, shiftboard.approve, shiftboard.assign_emergency, shiftboard.claim | |
| `apps/api/src/routes/serializers.ts` | helper | none | Response shapes |
| `apps/api/src/routes/settings.ts` | org | tenant.configure | A shorter retention period needs a second person (2.1) |
| `apps/api/src/routes/shiftTemplates.ts` | org | schedule.templates, tenant.configure | |
| `apps/api/src/routes/signup.ts` | public, org | bookings.manage, members.manage; a complimentary or on-account payment needs fees.manage (`apps/api/src/routes/signup.ts:603`) | Anonymous sign-up. **Input.** The form's text is cleaned (half surrogate pairs dropped, control characters turned into spaces) and its birth date must exist (`apps/api/src/lib/formText.ts:14,17,20`, `apps/api/src/routes/signup.ts:177-193`); then PostgreSQL parses the whole form as JSON, its strictest type for text, and only what comes back is used (`apps/api/src/lib/formText.ts:30`, `apps/api/src/routes/signup.ts:228`). Both happen before the child is looked up, because a registration and a request are stored in different columns: a value only one of them refused would show whether the child is enrolled. **One registration per child** (the owner's decision). A child already registered in the set, online or at the desk, is found by birth date and name, as registered or as since corrected on file, ignoring case, accents and punctuation (`apps/api/src/services/programs/waitlist.ts:61,82`, `apps/api/src/routes/signup.ts:249`); a registration with no birth date on file counts as the same child until staff add one. The desk refuses the child from another family's file, and asks for the birth date when one is missing (`apps/api/src/routes/members.ts:275,277`); another child who shares a name is registered as usual. **Repeats.** An address on the family's file is told "already registered". So is one that already signed this child up, for as long as the child it registered is registered, or its request keeps its place, and no longer (`apps/api/src/routes/signup.ts:79`). So is an approved guardian, whatever birth date the file has now, but only while their address is on that file: someone staff took off it is a stranger again, whose form becomes a new request for member services, never an answer that shows whether the child is still registered (`apps/api/src/routes/signup.ts:268-274`). Repeats are recognized by what that address typed, not by any file, which staff can correct in between; a registration keeps that as a SHA-256 hash (`LessonEnrollment.signupKey`, not used on a file member services made, `apps/api/src/routes/signup.ts:263-267`, `apps/api/src/routes/signup.ts:249-291`). **Anyone else's sign-up becomes a request to add a guardian**, answered and emailed exactly as a new registration, holding the spot a new registration would take, or its place on the waitlist, until the program ends, it is approved or member services reject it (`apps/api/src/services/programs/waitlist.ts:43`, `apps/api/src/routes/signup.ts:293-317`), so the answer, the emails and the spots left are the same whether or not the child is enrolled, except for (2), (6) and (8) below. `apps/api/test/integration/signupNeutral.test.ts` compares all three, headers included, after every step of the same sequences for an enrolled child and an unknown one, and with unusual input in every field. **Who is asked** (the owner's decision, 22 December 2026). Whoever signed up first may be the stranger, so the family on file is emailed, sees who asked and can answer by the link only if member services made their file themselves (`Household.source` isn't `ONLINE`: only the desk makes such a file, `apps/api/src/routes/members.ts:76`, and `apps/api/test/unit/guardianRequests.test.ts` fails if anything else starts to; `apps/api/src/routes/signup.ts:68,300-303`) and the birth date matches. An online sign-up never counts, whatever staff do with it later: a payment, an edit, another registration. Otherwise nobody is emailed and member services decide; their list names who registered first and says nobody has checked them (`apps/api/src/routes/signup.ts:829`). The one-time link lasts 14 days (`apps/api/src/routes/signup.ts:60`) and shows the email and phone that would join the family. The family's status is checked again at every use (`apps/api/src/routes/signup.ts:754`), and the link stops working when an email address on the file changes (`apps/api/src/routes/members.ts:190`). **Decisions** (`apps/api/src/routes/signup.ts:698`, by link `apps/api/src/routes/signup.ts:761,781`, by member services `apps/api/src/routes/signup.ts:803,850`). Approving adds a guardian to the file the child is registered from and tells the requester; rejecting tells nobody. The email then says what is true after the decision: registered or on the waitlist, paid or still to pay (`apps/api/src/routes/signup.ts:738`); when the family's own yes moves the child off the waitlist, member services are told to call (`apps/api/src/routes/signup.ts:792`). If the family cancelled and registered again, the new registration is the one used, also under a name corrected on file (`apps/api/src/routes/signup.ts:638`). If the family cancelled, the place the request holds is the child's (the owner's decision, 22 December 2026): member services approving registers the child in it, on the family's file if member services made it, otherwise on a new one from what the requester typed, never in a file nobody checked. The same applies when a birth date added or corrected on file differs from the one typed, which means another child or a mistyped date: no guardian is added across different birth dates, and member services see the name and date typed beside those on file, are told it may be either and to call, what to do in each case, whether the first registration was cancelled, and when the name typed isn't the one on file (another spelling, or a sibling) (`apps/api/src/routes/signup.ts:823-834`), and approving registers this child as another one, in the held place on a file of their own, unless another request for the child, under either name the first file had, was approved first: then the guardian joins that registration (`apps/api/src/routes/signup.ts:646`; `apps/api/src/routes/signup.ts:658`); the family's link no longer shows or decides anything (`REGISTRATION_CANCELLED`, `apps/api/src/routes/signup.ts:715,770`). The family's refusal alone doesn't free the spot, since the requester could see it come back; member services still see that request and can (`apps/api/src/routes/signup.ts:748`). **Spots.** A freed spot goes to the first in line, registrations and requests together (`apps/api/src/services/programs/waitlist.ts:100,116`): in the order they came, after anyone staff put ahead. **Passing the line** (the owner's decision, 22 December 2026: allowed, with a reason. **Pending (D-40)**: how it works below, such as which held spot is used, that the request keeps its place, that nobody is emailed, and that `members.manage` is enough). The desk still answers "waitlisted" first. Then someone with `members.manage` can put that child ahead, with a reason of 3 to 200 characters (`apps/api/src/routes/members.ts:428,431`). They first see whose held spot would be used and who is passed (`apps/api/src/routes/members.ts:412`); if anything they were shown has changed by the time they confirm, nothing happens and they look again (`apps/api/src/routes/members.ts:435`). A registration never loses its spot. The child gets a spot a request holds: one for this same child first, then one whose child has a registered spot, then the newest (`apps/api/src/routes/members.ts:374`). With none held, the child only goes first in line. The spots taken stay the same, never above the set's size, and a child already registered under a corrected name is refused (`apps/api/src/routes/members.ts:391`). The request keeps its own place in line, and unless it was for this same child it goes to the top of member services' list as a person to call, since they may have been told they have a spot (`apps/api/src/routes/members.ts:439`, `apps/api/src/routes/signup.ts:808,838`). Everything that gives or frees a spot takes the same lock before it reads the set, and counts held spots (`apps/api/src/services/programs/waitlist.ts:26`): online sign-ups (`apps/api/src/routes/signup.ts:231`), the desk (`apps/api/src/routes/members.ts:262,287`), class lists (`apps/api/src/routes/lessons.ts:113,116`), cancelling (`apps/api/src/routes/members.ts:330`), deciding a request (`apps/api/src/routes/signup.ts:701`) and changing a set, where added spots go to the line first and holds follow a new last day (`apps/api/src/routes/programs.ts:410,437,445-451`); staff are told to call for payment only for a registration. A set past its last day, when holds end, is no longer listed and takes no sign-ups, even while its campaign goes on (`apps/api/src/routes/signup.ts:90,105,236`). **Kept.** A request holds the rest of the form (birth date, address, emergency contact, safety note, `apps/api/prisma/schema.prisma:1809-1813`) in case it becomes the registration; all but the birth date is cleared as soon as anyone answers it (`apps/api/src/routes/signup.ts:708`). The request is deleted 30 days after its hold ends, once decided or expired; an approved one, whose sender is on the family's file, 30 days after the program's last day, so the same form sent again is still known (`apps/api/src/services/privacy/retention.ts:89-90`). **Remaining:** (1) someone who already knows the family's own address, or that of a guardian approved since, sees the spots left unchanged, and that address is emailed; (2) when another person's request is approved, by staff or by the family's link, a spot comes back if the child already has a registration, and doesn't if approving registers the child (the family had cancelled, or was another child's) or if that person's sign-up was the registration, with nothing to approve. Someone who watches the spots left all the time could see that difference; the page gives no reason, as for any cancellation or sign-up; (3) what staff say by phone or at the desk isn't controlled here: only a registration is called for payment; (4) how long an answer takes isn't made equal; (5) children an instructor types onto a class list have a name only, and aren't compared; two spellings that differ by more than case, accents or punctuation, or a mistyped birth date, are two children, so a second parent who types the wrong day makes a second registration and nobody is told (also when staff added them to the file by hand and rejected their request, and they send the wrong day again, or when, after an approval, staff correct both the name and the birth date on file, or both the birth date and the approved parent's address, and the approved parent signs up with the new name or address and the old date); two requests for one child under two spellings, once the first file's name was corrected twice and its birth date shows another child, can make two registrations if the one under the middle spelling is approved first; someone approved by mistake for another child with the same name is told of a repeat until staff take them off the file; nor does anything flag two registrations that a correction on file shows to be one child's; (6) if staff correct the child's name or birth date, or the address, on a file a stranger made by signing up, or remove the birth date, the stranger then signing up with the corrected details, or with any other birth date once it is removed, is told of a repeat, where a request, which has no file, would read as a new sign-up; sent again as first typed, both read the same; (7) someone who signed the child up online themselves, and whom staff then took off that file, can still tell whether that child is registered by sending the same form again; (8) after a request's spot is given to someone else, what staff say when they call can show that person that their sign-up was only a request, since a registration never loses its spot: the list tells staff to check who they are before saying anything about the child |
| `apps/api/src/routes/sms.ts` | org | none (own text number) | |
| `apps/api/src/routes/sso.ts` | public (sign-in), org | tenant.configure for the whole organization to read (`requireWholeOrganization`); HR_ADMIN for the whole organization, recent sign-in and a passkey (or single sign-on's phishing-resistant proof; a code never counts) to change or remove (`apps/api/src/routes/sso.ts:154-168`) | 2.4 |
| `apps/api/src/routes/staff.ts` | org | billing.manage, certs.verify, discipline.write, positions.manage, users.read, users.scheduling, users.write |  Adds `union.hub` to `/api/me` for the menu (`apps/api/src/routes/staff.ts:84`), not a check. Correcting or removing a pay rate (`apps/api/src/routes/staff.ts:796,829`) needs `users.write` and the person in scope, never your own, and is refused in a paid period |
| `apps/api/src/routes/support.ts` | public (code exchange), org | tenant.configure | |
| `apps/api/src/routes/surveys.ts` | org | surveys.department, surveys.manage, surveys.respond, tenant.configure | |
| `apps/api/src/routes/trades.ts` | org | shiftboard.approve, shiftboard.post | |
| `apps/api/src/routes/union.ts` | org, hub | membership of the local (database role) | `union.hub` is in the matrix but no route checks it; it only shows the menu item, from HR's union-member flag (`apps/api/src/routes/staff.ts:87`). Stewards add only staff with that flag (`apps/api/src/services/union/unionHub.ts:71`); their directory lists flagged staff and current members (`apps/api/src/services/union/unionHub.ts:127`) and marks members who manage staff in the employer's app: an HR, supervisor or head lifeguard role, a department, or a custom role or Dev console role setting that acts on other people (the owner's decision; `apps/api/db/union_hub.sql:97-104`, `apps/api/src/services/union/unionHub.ts:135`). Stewards remove members (`apps/api/src/routes/union.ts:120`, `apps/api/src/services/union/unionHub.ts:87`), and the operator can too (`apps/api/scripts/union-admin.mjs:93`); a local always keeps one steward who is still on the staff (`apps/api/src/services/union/unionHub.ts:276`), and changes to its members take turns, with the caller's own steward status read after the lock (`apps/api/src/services/union/unionHub.ts:267`). A member no longer on the staff is refused (`apps/api/src/services/union/unionHub.ts:159`). Gap: a member whose flag is cleared later keeps hub access without the menu item until a steward removes them; none for members who come to manage staff: they are suspended (the owner's decision). Who manages staff is decided in one place (`apps/api/db/union_hub.sql:198-208`), the same wider definition (the owner's decision): HR, supervisor and head lifeguard roles, a department, a custom role with a permission that acts on other people, or a Dev console role setting that adds one (only what a setting adds counts, `apps/api/db/union_hub.sql:188-195`). The database suspends the membership in the same transaction as the role, department-manager, custom-role or Dev console role-setting change, as the owner, so the app's role gains no right on the hub (`apps/api/db/union_hub.sql:220-227`, `apps/api/db/union_hub.sql:247-261`); the hub refuses a suspended member (`apps/api/src/services/union/unionHub.ts:166`) and suspends anyone it finds managing staff on each request (`apps/api/src/services/union/unionHub.ts:167-173`), asking only about people in the organization it is serving (`apps/api/db/union_hub.sql:213-217`); a suspended steward doesn't count as the local's other working steward (`apps/api/src/services/union/unionHub.ts:276`), and the operator script reinstates someone who no longer manages staff when no working steward is left (`apps/api/scripts/union-admin.mjs:77-81`), or makes them a steward again (`apps/api/scripts/union-admin.mjs:66-70`): the manages-staff test is part of the write, the organization's role settings, the person's record and the custom roles they hold are locked, so a change to any of them being saved is waited for (`apps/api/scripts/union-admin.mjs:42-48`), a custom role being given included, because that locks the person's record first (`apps/api/src/services/people/customRoles.ts:248`), and the change and its log row are one transaction (`apps/api/scripts/union-admin.mjs:103-105`); stewards see who is suspended and reinstate only once the person no longer manages staff (`apps/api/src/routes/union.ts:130`, `apps/api/src/services/union/unionHub.ts:104-112`). The hub's role has no right to lock the employer's records, so a steward's reinstatement can cross such a change while it is being saved and lift the suspension; the person's next request to the local is then refused and suspends them again (`apps/api/src/services/union/unionHub.ts:167-173`). Someone who manages staff isn't added (`apps/api/src/services/union/unionHub.ts:72`). The triggers' copy of the supervisory permissions is checked against the app's (`apps/api/test/unit/unionSupervisory.test.ts`) |
| `apps/api/src/routes/updates.ts` | public (maintenance notice), org | tenant.configure | |
| `apps/api/src/routes/winter.ts` | org | winter.callout, winter.manage, winter.patrol, winter.records | |
| `apps/api/src/routes/workRules.ts` | org | payroll.export, positions.manage, schedule.assist, schedule.write, tenant.configure | |

### 2.7 Cryptography (ASVS 11.1.1-11.1.4)

**Key management policy (current).**

- **Keys under KMS.** Key-encryption keys (KEKs) live in AWS KMS and never leave it: one per city
  (`alias/flexcity-tenant-<id>`), created as `SYMMETRIC_DEFAULT` encrypt/decrypt keys with
  rotation on (`apps/api/src/services/crypto/envelope.ts:166-175`), plus FH's own keys in Terraform
  (`ops/terraform/kms.tf`) and one key per union local, which operations creates
  (`apps/api/db/union_hub.sql:24`). Production refuses to start without `KMS_KEY_ARN`, and refuses a
  KMS replica region outside Canada (`apps/api/src/config.ts:189-194`).
- **Union locals' keys, by tag.** With the separate Union Hub (`union_hub_separate`), a union
  local's key carries the tag `fh:union-local = true`. The hub's task role may use only keys with
  that tag (`UseUnionLocalKeys`, `ops/terraform/union.tf:114-125`), and the API and worker's role
  is denied them (`NoUnionLocalKeys`, `ops/terraform/union.tf:134-153`). Operations tags each
  local's key when it creates it.
- **Data keys.** A data key (DEK) is generated by KMS for each sealed record and wiped after use
  (`apps/api/src/services/crypto/envelope.ts:29-52`).
- **Secrets in memory.** Some secrets only work as raw values, so they are held in the app's
  memory: `JWT_SECRET`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `TWILIO_AUTH_TOKEN`,
  `VAPID_PRIVATE_KEY` and `METRICS_TOKEN` (`apps/api/src/config.ts:66,97-98,118,123,126`),
  `INTERNAL_API_TOKEN` (`apps/api/src/lib/ipRateLimit.ts:151`) and the role passwords inside the
  database URLs, all read from the environment. So are each city's SSO, webhook and bank
  credentials, unsealed when they are used.
- **Policy decision.** Whether this in-memory exception stands is open decision D-25
  (recommended: it stands for third-party secrets and DEKs, and FH's own token signing moves into
  KMS).
- **Key separation (gap).** One `JWT_SECRET` serves six purposes:
  - access tokens (`apps/api/src/auth/tokens.ts:49`);
  - SSO state (`apps/api/src/services/auth/sso.ts:37`);
  - sign-in codes (`apps/api/src/services/auth/mfaCodes.ts:23`);
  - text-number codes (`apps/api/src/routes/sms.ts:21`);
  - brute-force network ids (`apps/api/src/auth/bruteForce.ts:107`);
  - unsubscribe links (`apps/api/src/services/marketing/casl.ts:57`).

  Splitting it into one secret per purpose is planned (WP-41).

**Inventory.** Only the keys and algorithms FH has today. The target's mTLS, WebRTC and Ed25519 or
ES256 token-signing keys don't exist at FH.

| Asset | Purpose | Algorithm and size | Where it is kept | Rotation in force |
| :--- | :--- | :--- | :--- | :--- |
| City KEK | Wraps that city's data keys | KMS `SYMMETRIC_DEFAULT` (AES-256-GCM in KMS); FH can't choose AES-KW/KWP | KMS, multi-region copy in `ca-west-1` | KMS yearly rotation, enabled at creation (`apps/api/src/services/crypto/envelope.ts:175`); stored data keys aren't re-wrapped |
| FH's KMS keys | Platform key, also used for FH's own sealed data (`alias/flexcity-trust`, `ops/terraform/kms.tf:9-45`); database, backups and secrets key (`ops/terraform/kms.tf:97`); logs key (`ops/terraform/kms.tf:160`) | KMS `SYMMETRIC_DEFAULT` | KMS; only the platform key is multi-region with a replica in the recovery region (`ops/terraform/kms.tf:12,22`); the recovery region has its own separate data key (`ops/terraform/kms.tf:109`), and the logs key has none | Yearly (`ops/terraform/kms.tf:13,99,113,162`) |
| Union local KEK | Wraps that local's data keys (union messages, `apps/api/src/services/union/unionHub.ts:192`) | KMS `SYMMETRIC_DEFAULT` | KMS, one per local, created by operations (`apps/api/db/union_hub.sql:24`); not in Terraform | Not set in code or Terraform (gap) |
| Record data keys | Seal SINs, bank accounts, documents, narratives, résumés, Trust evidence | AES-256-GCM, 96-bit random IV, AAD (`apps/api/src/services/crypto/envelope.ts:29-52`) | Wrapped beside the record | A new key for every seal |
| Conversation data keys | Seal messages and files | AES-256-GCM, a fresh IV per part (`apps/api/src/services/messaging/crypto.ts:38-51`) | Wrapped on the conversation | One per conversation, never rotated (gap) |
| `JWT_SECRET` | The six purposes above; HS256 for tokens | HMAC-SHA-256, at least 32 characters (`apps/api/src/config.ts:66`) | Secrets Manager, injected as an environment variable | Only as an incident action. Rotating it ends every access token (`apps/api/src/auth/tokens.ts:49`); voids SSO sign-ins, sign-in codes and text-number codes in progress (`apps/api/src/services/auth/sso.ts:37`, `apps/api/src/services/auth/mfaCodes.ts:23`, `apps/api/src/routes/sms.ts:21`); makes every stored known-network id unrecognisable, so each person's next sign-in looks new (`apps/api/src/auth/bruteForce.ts:107`); and breaks unsubscribe links already sent ([docs/COMPLIANCE.md](docs/COMPLIANCE.md)) |
| Password and kiosk PIN hashes | Sign-in | scrypt at Node's default cost, 16-byte salt, 64-byte key (`apps/api/src/auth/tokens.ts:167-171`); no pepper | Database | Not re-hashed when parameters change (gap; WP-16) |
| Bearer secrets (refresh, console, kiosk, quick punch device, calendar, API keys, invitation links) | Sessions and links | 192 to 256 random bits, stored as SHA-256 | Database (hash only) | Per secret: rotation or expiry in 2.4 and 2.5 |
| Webhook signing secrets | Signing deliveries | HMAC-SHA-256 (`apps/api/src/services/integrations/signing.ts`) | Sealed with the city's key | A rotation keeps the previous secret for an overlap |
| Stripe webhook secret | Checking Stripe's signature | HMAC-SHA-256, constant-time compare (`apps/api/src/services/billing/stripe.ts:81-85`) | Secrets Manager | By hand |
| VAPID key | Web Push | P-256 ECDSA; content encryption is AES-128-GCM by RFC 8291 (`apps/api/src/services/notifications/push.ts:25`) | Secrets Manager | By hand |
| Bank SFTP and PGP keys | Deposit files | SSH host key pinned by SHA-256, OpenPGP encryption to the bank's key when one is set (`apps/api/src/services/payroll/bankLink.ts:62-88`) | The SSH password or private key is sealed with the city's key; the bank's PGP public key and host-key fingerprint are stored as given (`apps/api/src/services/payroll/bankLink.ts:20-35`) | The city's, quarterly per [docs/SECURITY-OPERATIONS.md](docs/SECURITY-OPERATIONS.md) |
| Database TLS | API to Postgres | `verify-full` against the checksum-pinned RDS bundle (`apps/api/src/config.ts:198-206`, `Dockerfile:21`); RDS CA `rds-ca-rsa2048-g1` (`ops/terraform/database.tf:73`) | - | AWS-managed |
| Edge TLS | Browsers to the load balancer | `ELBSecurityPolicy-TLS13-1-2-2021-06` (`ops/terraform/edge.tf:73`); certificate from ACM (`ops/terraform/variables.tf:35-38`) | ACM | ACM renewal |
| HIBP lookup | Breached-password check (off by default) | SHA-1; only 5 hex characters leave the server (`apps/api/src/auth/breachedPasswords.ts:26`) | - | - |

**Interop exceptions (open decision D-22).** FH chooses its own algorithms but not those of the
parties it talks to. Microsoft Entra ID signs ID tokens with RS256, SAML IdPs sign with
RSA-SHA256, Windows Hello passkeys are usually RS256, and banks hold RSA PGP keys. Today FH accepts:

- passkeys with EdDSA, ES256, ES512, PS256/384/512, RS256/384/512 and RS1 (`apps/api/src/services/auth/passkeys.ts:57-58`);
- SAML signatures with no restriction of FH's own: the library's RSA-SHA1/256/512 defaults apply (`apps/api/src/services/auth/sso.ts:309-327`);
- the SSH library's default lists, since FH sets none (`apps/api/src/services/payroll/bankLink.ts:77-88`): they include `ssh-rsa` (SHA-1) host keys, AES-CTR ciphers and `hmac-sha1`. On Node.js 24.7 and later its first key exchange is `mlkem768x25519-sha256` (hybrid post-quantum), used when the bank's server also offers it.

The recommended answer to D-22 keeps RS256, RSA-SHA256 and RSA PGP as listed exceptions and removes
RS1, SHA-1 SAML signatures, SSH `ssh-rsa` host keys, CTR modes and HMAC-SHA1 (planned, WP-39 and WP-54).

**Post-quantum plan (planned, not started; the bank connection above already offers a hybrid key exchange, through its library).**

- **Stage 1:** AES-256-GCM for FH's own data, which is in place. The hash floor is open: the
  target's SHA-384 line contradicts its own approval of SHA-256 (D-26). Hybrid post-quantum TLS
  at the edge waits on AWS support in `ca-central-1` (D-39).
- **Stage 2:** ML-KEM between services, once internal TLS exists (today the load balancer and the
  web service reach the API over plain HTTP inside the VPC: `ops/terraform/edge.tf:18-24` and
  `ops/terraform/compute.tf:205-207`).
- **Stage 3:** FH owns no asymmetric signing keys or internal PKI to migrate. Passkeys don't offer
  ML-DSA (`apps/api/src/services/auth/passkeys.ts:52-58`).

**Not applicable:** WebRTC DTLS-SRTP keys, because FH has no WebRTC.

### 2.8 External services (ASVS 13.1.1-13.1.4)

User-supplied destinations (typed in by a city) are marked **city**. Outbound HTTPS to city
addresses goes through `apps/api/src/lib/egress.ts`: https only, no credentials in the URL, the
address resolved and refused if any resolved address is private, and the connection pinned to the
checked address. The exception is the payroll providers (gap): their addresses are limited to the
provider's domain (`apps/api/src/services/payroll/providers.ts:49-61`) but sent with a plain
`https.request` (`apps/api/src/services/payroll/providers.ts:77-87`), with no private-address
check, no pinning and no response cap. There is no network-level egress allowlist (`ops/terraform/network.tf:204-218`
allows all outbound traffic; D-30).

| Service | Authentication | Pool or concurrency | Timeouts and retries | When it fails |
| :--- | :--- | :--- | :--- | :--- |
| Postgres, app role | Password over TLS `verify-full` (`apps/api/src/config.ts:198-206`); least-privilege role checked at startup (`apps/api/src/lib/dbRole.ts`) | 25 per process by default (`apps/api/src/config.ts:27`) | Pool wait 20 s (`apps/api/src/config.ts:28`, `apps/api/src/lib/prismaClient.ts:54`); statements 120 s (`apps/api/db/rls.sql:189`); no retry | 503 `BUSY` with `Retry-After` |
| Postgres, platform role (`flexcity_platform`: Dev console, billing, the worker's FH jobs) | Same; `PLATFORM_DATABASE_URL`, required in production (`apps/api/src/config.ts:200-202`); least-privilege, a different role from the app's, and the app role not a member of it, checked every 15 minutes by the Trust `db_role` test (`apps/api/src/services/trust/monitors.ts:231-237`, `apps/api/src/lib/dbRole.ts:54-61`) | Its own pool, same settings (`apps/api/src/lib/db.ts:28-41`) | Same as the app role | Same as the app role |
| Postgres, Union Hub role | Same | 5 (`apps/api/src/services/union/unionHub.ts:23`), no connect or queue timeout (gap) | Statements 30 s (`apps/api/db/rls.sql:184`) | Waits with no deadline (gap) |
| Main API, from the separate Union Hub | The caller's own access token and organization host, forwarded with `x-fh-union-check`, plus `INTERNAL_API_TOKEN` when set (`apps/api/src/lib/unionAccess.ts:59-73`) | One request per hub request | 5 s (`apps/api/src/lib/unionAccess.ts:73`), no retry | 503 `BUSY` with `Retry-After: 5` (`apps/api/src/lib/unionAccess.ts:101-103`); the API's own refusals are passed on unchanged |
| Postgres, LISTEN and worker lock | Same | One connection each, no connect timeout (gap) | - | - |
| AWS KMS | IAM task role | SDK defaults | SDK defaults | The request fails |
| AWS Secrets Manager | IAM execution role | At task start only | - | The task doesn't start |
| City identity provider (OIDC discovery, token, JWKS; SAML) | **city**; client secret sealed with the city's key, PKCE, issuer pinned (`apps/api/src/services/auth/sso.ts:164-227`) | No cap; a new connection per call | 8 s and 1 MB per call, no retry (`apps/api/src/services/auth/sso.ts:124`); JWKS cached 10 minutes | Sign-in refused with an SSO error code |
| City webhooks | **city**; HMAC signature | Worker queue, one run per city per worker | 10 s per delivery by default (`apps/api/src/config.ts:48`), up to 8 tries with back-off, redirects not followed | Endpoint disabled after 20 failures in a row (`apps/api/src/config.ts:47`) |
| City bank (SFTP) | **city**; SSH key, pinned host key (`apps/api/src/services/payroll/bankLink.ts:81-88`) | One per send | 20 s handshake, keepalive every 10 s (3 missed ends it), and 5 minutes for the whole upload, after which the connection is destroyed (`apps/api/src/services/payroll/bankLink.ts:83,121-135`) | - |
| ADP, Dayforce, Wagepoint | **city** credentials (client secret, ADP client certificate, Wagepoint API key), sealed | One per send | 30 s of socket inactivity, no total deadline (`apps/api/src/services/payroll/providers.ts:79-84`) | - |
| Amazon SES (email; only when `MAIL_PROVIDER=ses`, else the console mailer, `apps/api/src/config.ts:107-110`) | AWS SDK default credentials; no SES permission is granted in Terraform yet (gap) | One client per process | 3 s connect, 10 s per request, at most 2 attempts (`apps/api/src/services/notifications/sesMailer.ts:52-54`) | - |
| Twilio | Account SID and auth token | - | 15 s (`apps/api/src/services/notifications/sms.ts:108`) | - |
| Web Push services | VAPID | - | No timeout (gap) | - |
| Stripe | Secret key | - | No timeout, redirects followed (`apps/api/src/services/billing/stripe.ts:58`) (gap) | - |
| Environment and Climate Change Canada | None (open data, `apps/api/src/config.ts:54`) | Worker only | 10 s by default (`apps/api/src/config.ts:55`) | The forecast runs without weather |
| HIBP (off by default) | None | - | 2 s, fails open (`apps/api/src/auth/breachedPasswords.ts:1-17`) | Password accepted |
| Error tracking (off unless `SENTRY_DSN`) | DSN; host checked as public, not pinned (`apps/api/src/lib/errorReporter.ts:182`) | - | 5 s (`apps/api/src/lib/errorReporter.ts:207`) | - |
| Rate-limit store | Postgres `RateLimitHit` rows (`apps/api/src/auth/rateLimit.ts`); the per-address limiter is in memory (`apps/api/src/lib/ipRateLimit.ts`) | Shares the app pool | Same as the app role | 503; no Redis or Valkey (D-29) |

The target's 3 s statement timeout and 250 ms pool wait would break city-wide pay runs (7-15 s,
[docs/SCALABILITY.md](docs/SCALABILITY.md)); tiered timeouts are open decision D-28. There is no
application circuit breaker (gap; WP-48).

**Secrets.** The app secret in Secrets Manager holds `JWT_SECRET`, `APP_DATABASE_URL`,
`PLATFORM_DATABASE_URL` (FH's own role, required in production: `ops/terraform/variables.tf:140`,
`ops/terraform/README.md:85`), `LISTEN_DATABASE_URL` and `METRICS_TOKEN` by default,
`FLEXCITY_APP_PASSWORD` and `FLEXCITY_PLATFORM_PASSWORD` (read by the roles task,
`ops/terraform/README.md:82,84`, `ops/terraform/compute.tf:152`) and, when set,
`FLEXCITY_UNION_PASSWORD`, plus optional provider keys
(`ops/terraform/variables.tf:132-141`) and the optional `INTERNAL_API_TOKEN`, the only key the web
tasks also receive (`ops/terraform/compute.tf:38`). The database owner password is not in it: RDS manages and
rotates it (`ops/terraform/README.md:92`). Only that password and the KMS keys rotate on a
schedule. `JWT_SECRET`, `METRICS_TOKEN`, `INTERNAL_API_TOKEN`, the app, platform and union role passwords, VAPID, Stripe, Twilio
and Sentry have no rotation schedule (gap; D-31 and WP-53).

### 2.9 Data classification (ASVS 14.1.1, 14.1.2)

| Level | FH data (examples, verified) | Current protection | Decided target | Open decision | Deviation and compensating control |
| :--- | :--- | :--- | :--- | :--- | :--- |
| L3 restricted | Password and PIN hashes (`apps/api/src/auth/tokens.ts:167-171`); refresh, console, kiosk, quick punch device, calendar and API key hashes; SINs (`apps/api/prisma/schema.prisma:2813`); bank account numbers (`apps/api/prisma/schema.prisma:2833`); incident narratives (`apps/api/prisma/schema.prisma:1557`); employee documents (`apps/api/prisma/schema.prisma:3283`); messages (`apps/api/prisma/schema.prisma:4687`); webhook and SSO secrets; encryption keys | Secrets stored only as hashes; records sealed with AES-256-GCM under a per-record key wrapped by the city's KMS key (`apps/api/src/services/crypto/envelope.ts:29-52`); RLS; TLS | Unchanged | D-20a (which other fields to seal) | Health-adjacent notes stay plaintext columns today: lesson and member safety notes (`apps/api/prisma/schema.prisma:1852`, `apps/api/prisma/schema.prisma:2548`), and the one typed with a request to add a guardian, until it is answered (`apps/api/prisma/schema.prisma:1813`) |
| L2 personal | Names, emails, phones, date of birth (`apps/api/prisma/schema.prisma:568`), addresses, schedules, pay, working-alone positions, kept only while the worker shares them (`apps/api/prisma/schema.prisma:2334-2335`), audit logs | RLS and volume encryption (RDS with KMS); the service worker caches only the person's own `/api/me`, rosters, open punch, shifts and facilities (`apps/web/public/sw.js:20-27`) | Column encryption of all L2 is not planned | D-20a, D-11 (offline data on shared phones) | Schedules and payroll are queried in SQL; RLS plus volume encryption is the control |
| L1 internal | Settings, shift templates, ids | RLS | - | - | Kept as live configuration, not on a 90-day clock |
| L0 public | Marketing site, public job postings, logos | TLS | - | - | No `security.txt` yet: the reporting address is a placeholder |

Retention follows the law, not a flat 365 days ([docs/RETENTION.md](docs/RETENTION.md); payroll
records under `Tenant.payrollRetentionYears`, `apps/api/src/services/privacy/erasure.ts:38`).
Confirming that is open decision D-20e.

### 2.10 Dependencies and dangerous functionality (ASVS 15.1.1-15.1.5)

**Remediation targets.**

| Severity | Current ([docs/SECURITY-OPERATIONS.md](docs/SECURITY-OPERATIONS.md)) | ASVS target document | Status |
| :--- | :--- | :--- | :--- |
| Critical | 48 hours | 24 hours (48 at most), CVSS 9.0+ or known exploited | Gap; open decision D-37 |
| High | 7 days | 7 days, CVSS 7.0-8.9 | Met |
| Medium | 30 days | 30 days, CVSS 4.0-6.9 | Met |
| Low, and library freshness | None stated | 90 days | Gap; open decision D-37 |

The current targets don't say whether they cover development dependencies (D-37).

**Checks in place.**

- CodeQL runs on pull requests, pushes to `main` and a weekly schedule (`.github/workflows/security.yml:6-11,17-30`).
- `npm audit --omit=dev --audit-level=high` fails the build (`.github/workflows/security.yml:47`).
  Development dependencies aren't audited by CI (gap).
- gitleaks scans the whole history (`.github/workflows/security.yml:55-75`).
- Dependabot opens weekly pull requests, after a cooldown, for npm, GitHub Actions, Docker and
  Terraform (`.github/dependabot.yml`).
- The lockfile pins every package by sha512 integrity. `package.json:16-21` lists the packages
  whose install scripts are allowed.
- New versions wait at least 14 days after publication before they are adopted. Exceptions are
  approved one at a time by the owner and listed here:
  - cross-spawn 7.1.2 (published 2026-11-29), for critical GHSA-ghv9-86vm-4v8m (command injection
    on Windows through batch files, 7.0.0 to 7.0.6). Approved 2026-12-01. It reaches the tree only
    through the Prisma CLI's dev server (`prisma` → `@prisma/dev` → `foreground-child`). The
    published tarball was diffed against 7.0.6 before adoption: the same runtime dependencies, and no
    script that runs on install (its `"prepare": "husky"` runs only in cross-spawn's own repository).
    What changed is how Windows commands are escaped, how batch files are recognized and quotes are
    removed from the command (its parse module), how a command is looked up (`PATHEXT` is read from
    the child's environment, its resolveCommand module), and a file-descriptor fix.
  - The updates of 2026-12-22 (pull requests
    [#207](https://github.com/jeremiahaguirre/flexcityheadquarters/pull/207),
    [#208](https://github.com/jeremiahaguirre/flexcityheadquarters/pull/208) and
    [#209](https://github.com/jeremiahaguirre/flexcityheadquarters/pull/209)): the owner lifted the
    wait for that round, so that every dependency is on its newest stable release. It applies again to
    every later update.
- The Docker base image is pinned by digest (`Dockerfile:13`) and the RDS certificate bundle by
  checksum (`Dockerfile:21`).
- No SBOM is produced (gap; WP-45).

**Resource-demanding work.**

| Work | Where it runs today | Protection | Gap |
| :--- | :--- | :--- | :--- |
| Pay runs and payroll-provider exports | In the request, with a 120 s transaction limit ([docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)); 7-15 s for a city-wide run ([docs/SCALABILITY.md](docs/SCALABILITY.md)) | Transaction limit | Not a background job (D-32) |
| Fill the schedule (solver) | In the request (`apps/api/src/routes/fill.ts:80-88`), on the event loop | A time budget per week | One city's solve blocks that API process for every city (D-32) |
| City data export | Streamed in the request (`apps/api/src/routes/dataExport.ts`); tables holding files (documents, message files) are read 20 rows at a time (`apps/api/src/services/platform/cityExport.ts:112,193`) | Whole-organization permission; one export per organization at a time, at most two per API process (`apps/api/src/services/platform/cityExport.ts:135`) | Each file waits for the reader to take what was sent (`apps/api/src/services/platform/cityExport.ts:270,279,309`, `apps/api/src/routes/dataExport.ts:64`); a reader that takes nothing for 2 minutes, or an export past an hour, is cut off and frees its slot, a closed download stops the export inside a file table (`apps/api/src/services/platform/cityExport.ts:284`), and the lock is let go only once the end of the zip has gone out (`apps/api/src/routes/dataExport.ts:123`) (SEC-18); building it in the worker to object storage is not done |
| Password and PIN hashing | scrypt on the libuv pool (`apps/api/src/auth/tokens.ts:167-179`) | Sign-in rate limits (2.4) | - |
| Upload parsing | 14 MB JSON parser on four POST routes: employee documents (two) and conversation messages (`apps/api/src/app.ts:73-78`), and Trust evidence (`apps/api/src/routes/platform/index.ts:23`) | Size caps (2.3) | - |
| PDF generation | pdfkit in the request (`apps/api/src/services/privacy/recordsPdf.ts`, `apps/api/src/services/privacy/consentCertificate.ts`, `apps/api/src/services/trust/exports.ts`) | - | - |
| Notifications, emails, texts, push, webhooks, scheduled reports, retention, weather | Worker ([docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)) | Outbox with retries | - |

**Risky components and dangerous functionality.** None of these runs in a separate sandbox. The
API container is the boundary (target 15.2.5: gap).

| Component (`apps/api/package.json`) | Why it is risky | Where it is used |
| :--- | :--- | :--- |
| `@node-saml/node-saml` 5.2.0 | Parses and checks XML signatures from city IdPs | `apps/api/src/services/auth/sso.ts:309-357` |
| `openpgp` 6.3.2 | Parses keys a city pastes in | `apps/api/src/services/payroll/bankLink.ts:51,63` |
| `ssh2` 2.0.0 | Talks to bank servers | `apps/api/src/services/payroll/bankLink.ts:77-88` |
| `pdfkit` | Decodes an uploaded PNG signature into a PDF | `apps/api/src/services/privacy/consentCertificate.ts`, `apps/api/src/services/privacy/recordsPdf.ts`, `apps/api/src/services/trust/exports.ts` |
| `jose`, `@simplewebauthn/server` | Token and passkey verification | `apps/api/src/auth/tokens.ts`, `apps/api/src/services/auth/passkeys.ts` |
| `web-push`, `fflate` | Push encryption; ZIP output | `apps/api/src/services/notifications/push.ts`; `apps/api/src/services/platform/cityExport.ts`, `apps/api/src/services/trust/exports.ts` |
| FH's own parsers | Magic-byte sniffing (`apps/api/src/lib/files.ts:16-21`), the staff CSV parser (`apps/api/src/services/platform/staffImport.ts:17-47`), JSON in a report query string (`apps/api/src/routes/reports.ts:44`) | Uploads, Dev console import, reports |

### 2.11 Security logging (ASVS 16.1.1)

| Layer | What is recorded (verified) | Where and how long | Gaps |
| :--- | :--- | :--- | :--- |
| Load balancer | Access logs: addresses, paths, status (no bodies) (`ops/terraform/edge.tf:10`) | S3 bucket, 90 days (`ops/terraform/storage.tf:171-201`) | Allowed requests reach only these logs, not the firewall's (next row) |
| App firewall (WAF) | Requests the app firewall blocked or counted, never allowed ones (`logging_filter`, `ops/terraform/edge.tf:509-525`): the rule that matched, its labels, host, method, address and country. The Authorization, Cookie, X-Kiosk-Token and Referer headers (the Referer carries the previous page's URL), every query string and every path are redacted (`ops/terraform/edge.tf:481-508`), so sign-in codes, unsubscribe tokens and calendar-feed secrets never reach it (`ops/terraform/edge.tf:464-471`) | `aws_cloudwatch_log_group.waf` (`aws-waf-logs-fh-<env>`, `ops/terraform/edge.tf:472-476`), `waf_log_retention_days` (default 90, `ops/terraform/variables.tf:173-177`); CloudWatch Logs' default encryption, no KMS key of FH's own (no `kms_key_id`) | Not encrypted under FH's KMS key, unlike `aws_cloudwatch_log_group.svc`; the paths being redacted, a blocked request's URL can't be read back |
| Application output | Errors cut to their code and first line, no request data (`apps/api/src/lib/log.ts:9-22`) | CloudWatch log groups `aws_cloudwatch_log_group.svc` for api, worker, web and migrate, 90 days, KMS-encrypted (`ops/terraform/compute.tf:9-14`) | No line per denied request (gap, WP-10b) |
| Union Hub output | The separate hub's output, the same lines as the API's (`apps/api/src/lib/log.ts:9-22`) | `aws_cloudwatch_log_group.union`, only with `union_hub_separate`, 90 days, KMS-encrypted under the logs key (`ops/terraform/union.tf:155-160`) | - |
| Database | Slow statements and errors (`ops/terraform/database.tf:25`) | `aws_cloudwatch_log_group.postgresql`, `db_log_retention_days` (default 30, `ops/terraform/variables.tf:121-124`) | - |
| City audit log | `AuditLog` rows (`apps/api/prisma/schema.prisma:1666`): refunds with their reason, amount, method and who sold them (`sale.refund`, `apps/api/src/routes/members.ts:591`) and registration cancellations with the refund's reason, requests to add a guardian to a child already registered and their decisions (`registration.guardian_request`, with the consents given, `apps/api/src/routes/signup.ts:316`; `registration.guardian_approved`, with whether member services made the family's file, `registration.guardian_rejected`, `apps/api/src/routes/signup.ts:742`), a child registered in the place one held (`registration.guardian_request_registered`, `apps/api/src/routes/signup.ts:674`) a freed spot given to one (`registration.guardian_request_spot`, `apps/api/src/services/programs/waitlist.ts:122`) and a child put ahead of the waitlist, with the reason, the request whose held spot was used and who was passed, as ids (`registration.pass_line`, `apps/api/src/routes/members.ts:442`), sign-in email changes requested and confirmed (`user.email_change_requested`, `user.email_change_confirmed`, `apps/api/src/services/people/emailChange.ts:70,81`), bank sends resolved by hand and results that arrive after one (`payroll.bank.resolved`, `payroll.bank.late_result`, `apps/api/src/routes/payroll.ts:294,237`), sign-in locks and address blocks (`apps/api/src/routes/auth.ts:151,159,190`), single sign-on and refusals, `SSO_LINK_FIRST` included (`apps/api/src/services/auth/sso.ts:452,456`), links made before the linking rule removed, with how many passkeys went with each (`auth.sso.link_cleared`, `apps/api/src/services/auth/ssoLinkPasskeys.ts:82`), each administrator's passkey reset at release and each organization's run of it (`auth.sso.passkeys_reset`, `apps/api/src/services/auth/ssoLinkPasskeys.ts:85`, `apps/api/src/services/auth/ssoLinkPasskeys.ts:29`), codes (`apps/api/src/routes/mfaCodes.ts:136,146`), passkeys added and removed, with how many other sessions ended (`apps/api/src/routes/passkeys.ts:209,253`), password changes with the same count (`apps/api/src/routes/staff.ts:159`), sign-ins ended by a new one, by the person or by HR, with how many (`session.replaced`, `apps/api/src/auth/sessionCount.ts`; `session.ended`, `session.ended_others`, `session.ended_by_hr`, `apps/api/src/routes/sessions.ts`), changes that need two people (`approval.requested`, `approval.approved`, `approval.declined`, `approval.cancelled`, with who asked and who answered, `apps/api/src/services/approvals/approvals.ts`), each support-visit page (`apps/api/src/auth/middleware.ts:231`), and business changes | Postgres, under RLS, for the life of the account | Successful sign-ins, session start, sessions ended by a time limit or a sign-out, refresh-token reuse and denied requests aren't recorded (WP-10); no request id or address column |
| Dev console audit | `PlatformAudit` rows (`apps/api/prisma/schema.prisma:1989`), including console locks (`apps/api/src/routes/platform/auth.ts:56-64`) and sign-ins ended by a new one (`session.replaced`; `session.renewed` in the same browser, `apps/api/src/auth/platform.ts`) | Postgres | Same as above |
| Union Hub | `union_hub.access_log` (`apps/api/db/union_hub.sql:73-79`), written on each hub action (`apps/api/src/services/union/unionHub.ts:175`), and on a member's removal (`apps/api/src/services/union/unionHub.ts:96`), suspension at the role change (`apps/api/db/union_hub.sql:226`) or on a request (`apps/api/src/services/union/unionHub.ts:169`), and reinstatement by a steward (`apps/api/src/services/union/unionHub.ts:114`) or the operator (`apps/api/scripts/union-admin.mjs:86`, and `apps/api/scripts/union-admin.mjs:72` when adding a steward), and the operator's removal of a member (`apps/api/scripts/union-admin.mjs:95`) | Postgres, append-only for the hub role (`apps/api/db/union_hub.sql:81`); the only rows it deletes are memberships (`apps/api/db/union_hub.sql:85`) | No address or request id; nobody reads it in the app |
| Metrics | Sign-in failures, locks and blocks (`apps/api/src/lib/metrics.ts`) | `/metrics` with `METRICS_TOKEN` (`apps/api/src/routes/observability.ts:41-43`) | Alerts in [docs/SECURITY-OPERATIONS.md](docs/SECURITY-OPERATIONS.md) aren't deployed yet |
| Error tracking | Server and browser errors, scrubbed (`apps/api/src/lib/errorReporter.ts`, `apps/api/src/lib/scrub.ts`) | Only when `SENTRY_DSN` is set (`apps/api/src/lib/errorReporter.ts:173`) | - |

What is logged and for how long is open decision D-21 (recommended: denials plus sensitive access,
365 days for security logs, deleted at offboarding).

## 3. Deviations and open decisions

### 3.1 Deviations from the ASVS Level 3 target

These are the places where FH chooses not to follow the generic Level 3 target, or can't, with the
reason. Each is a deviation until the owner says otherwise.

| Target requirement | FH's position | Compensating control |
| :--- | :--- | :--- |
| Hardware-attested MFA on every login (6.3.3) | **Decided (decision 1, D-38):** passkeys for every city staff role; the Dev console keeps password then passkey; the kiosk keeps its device sign-in | Kiosk punches only; seasonal staff on personal phones aren't locked out |
| Stateful `__Host-session` cookie (AUTH-01) | In-memory bearer access token plus a path-scoped refresh cookie (2.5) | D-12; moving to cookie-only sessions brings CSRF exposure to every route |
| Argon2id for passwords | scrypt; ASVS 11.4.2 accepts any approved KDF with current parameters | Parameters and pepper to be recorded (WP-16) |
| Column encryption of all L2 personal data (14.1.2) | Not planned: schedules and payroll are queried in SQL | RLS, volume encryption, L3 sealing (2.9) |
| Confidential computing (11.7.1) | Not planned | AWS Fargate and RDS in Canada only |
| Seven-year WORM log archive (16.4.x) | Conflicts with deleting a city's data at offboarding | D-21 |
| `Clear-Site-Data: "cookies", "storage"` (14.3.1) | Would unpair kiosks and wipe other workers' unsent punches on shared phones | "cache" plus targeted cleanup (D-11, recommended) |
| TLS 1.3 only at the edge | Older phones and tablets need TLS 1.2 | D-9 |
| 30-minute idle timeout for shift workers | **Decided (decision 2)** with a condition: punch and safety check-ins keep working through quick passkey or PIN re-entry | Built (`apps/api/src/auth/sessions.ts`), with the re-entry path (`apps/api/src/routes/quick.ts`) |
| Ed25519 / RFC 9421 signatures on all integrations (4.1.5) | Webhooks are HMAC-signed (section 5); bank and partner support is unknown | D-15 |
| Per-user 30/min and per-city 300/min caps, 500 ms timing floor | Would refuse shift-change punches, offline queue flushes and lone-worker check-ins | D-4, D-5, D-6 |
| Flat 365-day deletion of L2 data | Payroll and OHS records have legal retention periods | D-20e |
| One page CSP on every response | JSON answers get a deny-all CSP (`apps/api/src/app.ts:105`) and files a sandboxed one (`apps/api/src/lib/files.ts:118`); the marketing site is a static export | - |
| WebRTC, TURN, media, WebSocket and 3D requirements (V17, parts of V3 and V4) | Not applicable: FH has none of these (section 1) | - |

### 3.2 Open decisions

The owner hasn't decided these. The recommendation is the author's, not a decision.

| # | Question | Recommended (not decided) |
| :--- | :--- | :--- |
| D-1 | Is Level 3 a hard merge gate now? | The section 4 gate binds every new change; existing gaps stay in this ledger with target dates. |
| D-2 | Where the ledger lives | In this file, after the reporting policy (as here). |
| D-3 | Characters allowed in names | Refuse only control, invisible and bidirectional characters, with NFC normalisation, so First Nations orthographies and French names work. |
| D-4 | Per-person mutation cap | About 120 a minute, logged before enforced, sized from real traffic; never refuse punches, lone-work check-ins or help requests. |
| D-5 | Per-city cap | Alert at 80% of a measured ceiling; don't refuse. |
| D-6 | Human-timing floor | Anonymous public forms only, as a soft signal. |
| D-7 | Who may switch off two-person pay-run approval | **Decided (the owner, 2026-12-22):** two people together. Built (`apps/api/src/services/approvals/kinds.ts`). |
| D-9 | Browser baseline and edge TLS | Safari 16.4 / Chrome 111 floor, secure-context and WebCrypto checks; TLS 1.3 at the edge only after measuring. |
| D-10 | HSTS preload | Once every planned subdomain serves valid HTTPS. |
| D-11 | Offline data on shared phones | Keep offline rosters and the timeclock, per person, expiring, minimised, purged at sign-out; `Clear-Site-Data: "cache"` only. |
| D-12 | Cookie prefix and token model | `__Secure-` with path scoping; the bearer access token recorded as a deviation. |
| D-14 | GitHub Pages demo | Sample data only, with a fuller meta CSP. |
| D-15 | Message signatures | Sign bank files where the bank verifies; RFC 9421 optional for payroll write scopes; HMAC and Ed25519 webhooks both offered. |
| D-16 | Uploads | Downscale images in the browser to 5 MiB; pixel caps on signatures and logos; per-city ceiling plus a per-uploader soft cap; asynchronous ClamAV in ca-central-1, résumés first; strip image metadata. |
| D-17 | Authentication details | No device fingerprinting; a local breached-password list rather than HIBP; keep text codes for roles that don't need a passkey; passkeys for union stewards; 5-minute passkey step-up accepted without device posture; default 12-month API key expiry; 6-digit kiosk PINs with locks capped at 1 hour. |
| D-18 | Single sign-on session coordination and kiosks | Re-check with the IdP every 12 hours; front-channel and SAML logout first; `max_age=900` for admins; no forced kiosk expiry. |
| D-19 | Risk engine and console roles | Log-only first, never deny punch or safety routes; split console powers once FH has more than two operators. |
| D-20 | Data protection | Seal unqueried free text only; confidential computing as a deviation; ask before sending location with a help alarm; keep the calendar link; law-driven retention. |
| D-21 | Logging scope | Denials plus sensitive access; no read logging; 365 days for security logs, deleted at offboarding; HR admins read the audit log through `audit.read`. |
| D-22 | RSA from third parties (Entra RS256, RSA-SHA256 SAML, RS256 passkeys, RSA PGP bank keys) | Accept them as listed interop exceptions, reviewed yearly; remove RS1 passkeys, SHA-1 SAML, SSH CTR modes and HMAC-SHA1. |
| D-25 | Key custody | Third-party secrets and data keys stay in app memory as a recorded exception; FH's own token signing key moves into KMS. |
| D-26 | Hash floor | SHA-256 is approved; new stored formats carry an algorithm id so a later change is cheap. |
| D-27 | OCSP stapling and Encrypted Client Hello | Record both as unsupported by FH's AWS edge, rather than terminating TLS at edge locations outside Canada; re-check yearly. |
| D-28 | Database time budgets | A pool wait of a few seconds; a short default statement timeout with longer ones only for named payroll, export and report paths. |
| D-29 | Rate-limit store | Keep the Postgres-backed limiter, with its own short timeouts; no Redis or Valkey. |
| D-30 | Network egress allowlist | An egress firewall at the first paying customer, with webhook ports 443 and 8443; application-level checks until then. |
| D-31 | Scheduled `JWT_SECRET` rotation | Split the secret per purpose first (WP-41), then rotate on a schedule. |
| D-32 | Heavy work off the request path | Fill the schedule and pay runs become start-then-poll background jobs, at most 2 per person. |
| D-33 | How the quick PIN re-entry of decision 2 works on a personal phone | **Decided (the owner, 2026-12-22):** a passkey, or the kiosk PIN on a device they've signed in on before, for punches and working-alone check-ins only. Built (`apps/api/src/routes/quick.ts`). A peppered KDF is recommended, not decided. |
| D-34 | How short blocklist words (hr, dev) are matched | **Decided (the owner, 2026-12-22):** every job word only as a whole word, whatever its length. |
| D-35 | Recovery when a passkey-mandatory person loses their only passkey | **Decided (the owner):** a one-time enrolment link, valid 30 minutes, used once from the person's own session at `/api/auth/passkey-reset` (so it works while the organization is suspended for billing, and the browser's session is marked); it removes their passkeys, ends every other session and retires any other link sent to them. Sent by a Dev console admin, an HR administrator, or the person's designated department manager (people in their own department only); never by supervisors or other managers. Who sent it is checked when it is sent, not again when it is used: it goes only to the person, for at most 30 minutes. Every reset is audited and the person and the HR admins are told (`apps/api/src/services/auth/passkeyReset.ts:28`, `apps/api/src/services/auth/passkeyReset.ts:41`, `apps/api/src/services/auth/passkeyReset.ts:61`, `apps/api/src/routes/passkeyReset.ts:20`, `apps/api/src/routes/passkeyReset.ts:43`, `apps/api/src/routes/platform/cities.ts:477`). |
| D-36 | Passkey attestation | Accept synced passkeys; attestation would exclude most personal phones. |
| D-37 | Vulnerability remediation targets | Adopt the owner's ASVS target document's values: Critical (CVSS 9.0+ or known exploited) 24 hours, 48 at most; High 7 days; Medium 30 days; Low and library freshness 90 days; covering runtime, build and development dependencies. |
| D-38 | Confirm the details listed as pending in section 2.0 | **Decided (the owner):** confirmed as written, decision 1's on 2026-12-02 and the rest on 2026-12-22. |
| D-39 | Hybrid post-quantum TLS at the edge | Adopt an AWS post-quantum hybrid policy once it is available in `ca-central-1`, checked by the Terraform plan test. |
| D-40 | Passing the waitlist at the desk (`apps/api/src/routes/members.ts`): the details of the owner's decision | Confirm them as built: only a spot a request holds can be used, in this order: one for the same child, one whose child also has a registered spot, the newest; that request keeps its place in line; the person is called, not emailed; those passed aren't told; everyone with `members.manage` may do it, without a manager's approval. |

## 4. Pre-merge gate

Every pull request answers these in its description (`.github/pull_request_template.md`):

1. **Ledger.** Did this change add or change anything section 2 lists? Then the row is updated in this
   pull request, and anything not built is marked planned or gap.
2. **Input and output.** Inputs are validated by zod in the API and encoded at the sink; no `eval`,
   unsafe parsing or backtracking regex.
3. **Sign-in, session and access.** Every new route checks sign-in, permission, the caller's city
   (RLS) and department or facility scope, and returns only the fields the caller may see; a guard
   reads the same value the handler acts on.
4. **Secrets and cryptography.** No secret in code, logs or build output; only primitives already in
   the ledger; constant-time comparison for secrets.
5. **Browser and privacy.** No sensitive data in `localStorage`, `sessionStorage`, IndexedDB or URLs
   beyond what 2.9 lists; CSP and `no-store` intact.
6. **Concurrency, errors and logging.** Check-then-act runs in one transaction or under a lock;
   outside calls have timeouts; failures are generic to the caller; security events are recorded
   without personal data.
7. **Tests.** Positive and abuse-case tests for every new endpoint, failing before the change and
   passing after.

## 5. How FH is protected today

### How the product is checked

- Every change: unit and integration tests (including `apps/api/test/integration/hardening.test.ts`,
  which replays each attack found in reviews), a dependency audit, and CodeQL static analysis
  (`.github/workflows/security.yml`, also weekly).
- Dependencies: Dependabot updates for npm, GitHub Actions, the Docker base image and the Terraform
  provider, with a cooldown before a new release is proposed; high or critical advisories fail the
  build. Actions are pinned to commit SHAs, workflow tokens are read-only unless a job needs more,
  and the whole git history is scanned for secrets with gitleaks on every change.
- Reviews: an adversarial code review and a role-by-role privacy review (November 2026), recorded in
  [docs/SECURITY-LEGAL-AUDIT.md](docs/SECURITY-LEGAL-AUDIT.md).
- Before the first city goes live and yearly after: an independent penetration test
  ([docs/SECURITY-OPERATIONS.md](docs/SECURITY-OPERATIONS.md)).
- Continuously: the Dev console's Trust area tests the platform's real state every few minutes
  (row-level security on every city table, the database role, passkeys for console admins, keys,
  headers, backups and retention, stale or departed accounts) and tracks FH's controls, evidence,
  policies, risks, vendors and customer commitments against SOC 2, ISO 27001, PIPEDA, provincial
  privacy laws and Law 25 ([docs/TRUST-CENTER.md](docs/TRUST-CENTER.md)). It's a self-assessment,
  not a certification.

### SQL injection

Layered, so no single slip opens the database:

1. **No values in SQL text.** Queries go through Prisma, or `$queryRaw` / `$executeRaw` as tagged
   templates (every `${}` is a bound parameter); the Union Hub's `pg` queries use `$1` placeholders.
   Only identifiers (table and column names from the database's own catalogue) are ever spliced in,
   through `ident()` (`apps/api/src/lib/sqlIdent.ts`), which accepts plain names only.
2. **A test that fails the build** (`apps/api/test/unit/sqlSafety.test.ts`) scans every source file for
   SQL built from values: untagged raw calls, `Prisma.raw`, `${}` in unsafe or `pg` queries, string
   concatenation. A reviewed exception has to say why, on the line above it.
3. **Every input is validated** with zod schemas (types, lengths, formats) before it reaches a query;
   the website's enquiry form has the same limits, and the site itself has no database.
4. **The database role limits the damage**: the runtime roles aren't superusers, can't bypass
   row-level security, can't create, drop or alter tables, make temporary tables, or delete from
   most tables, and have a statement time limit. Without a city chosen, row-level security shows
   no rows. The servers refuse to start in production with a more powerful role
   (`apps/api/src/lib/dbRole.ts`).
5. **Attack tests** (`apps/api/test/integration/sqlInjection.test.ts`) throw the classic payloads at
   sign-in, the organization header, path parameters, search and the enquiry form, and check the
   database role's limits directly.

### One city never sees another

- **Row-level security** on every table that holds a city's rows: inside a city's request the
  database returns and accepts that city's rows only, and with no city chosen, none. FH's own
  billing and Dev console tables (invoices, debits, support visits) show a city only its own rows
  too; only FH's billing and console, which run with no city chosen, read across cities.
- **Every request** carries a sign-in bound to one city; using it at another city's address is
  refused. Live notifications are matched on both the person and the city and carry only an id.
- **Checked in CI** (`apps/api/test/integration/crossCity.test.ts`): every table with a city's rows
  must have row-level security and a policy; every API route is called as one city's HR
  administrator and lifeguard with the other city's record ids, and fails if anything of the other
  city comes back or changes.
- **The only thing shared is anonymous:** benchmarks (`/manage/benchmarks`) compare a city with
  others only when it opts in, from cities that opted in, as quartiles, and only when at least five
  cities contribute; no city, person or count of people is identifiable. A city that opts out
  neither contributes nor sees them.

### Secrets, shared tablets and texts

- **API keys** for a city's own systems (`/api/v1`, [docs/PUBLIC-API.md](docs/PUBLIC-API.md)) are 256-bit
  random secrets with a visible prefix; only a SHA-256 is stored and the key is shown once. Each is scoped,
  optionally limited to IP ranges and an expiry date, rate-limited per key in Postgres, and every call is
  in the city's audit log. A key can only be given scopes whose data its maker can see. The organization
  is found from the hash, then every request runs under RLS. Revoking is immediate; rotating keeps the old
  key for 24 hours. Keys never work on the app's session routes.
- **API writes** are opt-in per key (write scopes, confirmed in Settings and badged “Write”), given only by
  someone holding the matching permission for the whole organization. A key writes with its maker's
  current access (re-checked on every request; it stops if they leave or lose it), through the same
  services and rules as the app, never deletes, and refuses SIN, bank, pay, birth-date and health fields.
  Ids in a body are looked up under RLS first, so another organization's record is "not found", never
  linked (foreign keys alone don't check the tenant). Every change is audited with the key as the actor
  (`AuditLog.apiKeyId`). POST needs an Idempotency-Key (kept 24 hours under RLS; a reused key with another
  body is refused), changes take If-Match/ETag (412), and writes have their own per-key rate limit.
- **Webhooks** are signed Stripe-style (`FH-Signature: t=<seconds>,v1=<HMAC-SHA256 of "t.body">`) so
  receivers can refuse forged and replayed messages. Signing secrets are sealed with the city's key
  (they must be read back to sign) and shown once. Payloads carry ids and changed field names only.
  Addresses must be https on the public internet, checked when saved and before every send, the
  connection goes to the checked address, and redirects are never followed (SSRF; `apps/api/src/lib/egress.ts`).
  Delivery records keep the response code and 500 characters of the answer, never a secret.

- **Links and devices that act without a sign-in** (a person's calendar feed, a facility kiosk) carry a
  long random secret. Only its SHA-256 hash is stored, it's shown once, and making a new one or
  removing it stops the old one at once (`apps/api/src/routes/calendar.ts`, `apps/api/src/routes/kiosk.ts`).
- **Kiosk PINs** are hashed with scrypt like passwords; easy PINs are refused. Five wrong PINs in 15
  minutes lock an employee number for 15 minutes, doubling with each further lock that day up to 24
  hours; 15 wrong PINs on one tablet in 15 minutes pause the tablet for 15 minutes
  (`apps/api/src/services/timeclock/kioskPin.ts:17-55`). Quick punch on a person's own device counts on the same
  employee number, and 5 wrong PINs in a row forget the device (`apps/api/src/routes/quick.ts:158-187`).
- **Text-message codes** are 6 digits, so a plain hash could be reversed: they're stored as an HMAC
  keyed with the server secret, expire in 10 minutes, and sending and checking are rate-limited.
- **CSV downloads** from Reports prefix any cell that starts with `=`, `+`, `-`, `@`, a tab or a
  carriage return, so a spreadsheet won't run it as a formula
  (`apps/api/src/services/reports/catalog.ts`).
- **Punches sent later** (no signal at the time) are checked by the server like any other: re-sent ids
  are recognised (never a double punch), the phone's clock difference is measured and corrected, and
  times in the future, more than 3 days old or out of order are refused; the rest are flagged
  "Recorded offline" for review. Waiting punches are kept per person on the phone and deleted at sign-out
  (`apps/api/src/services/timeclock/punches.ts`).
- **Reporting lines** only route approvals and default reviewers: a manager hears about or acts on a
  request only when their own permissions and department scope already allow it
  (`apps/api/src/services/people/reporting.ts`).
- **Operations endpoints:** `/metrics` answers only with `METRICS_TOKEN` (404 without the setting), and
  `/readyz` shows counts and ages, never an organization's data. Error reports (server and browser) are
  scrubbed of emails, tokens, SINs and similar before they leave, and only sent when `SENTRY_DSN` is set
  (`apps/api/src/lib/errorReporter.ts`, `apps/api/src/lib/scrub.ts`).
