# Retention and disposal

How long FlexcityHeadquarters keeps each kind of personal information, and how it's disposed of.
Periods marked *set by the city* are in Settings, "How long records are kept"; cities align them
with their records retention by-law. A longer period applies as soon as it's saved; a shorter one,
which deletes records sooner, needs a second person to approve it.

| Information | Kept | Then | How |
| --- | --- | --- | --- |
| Payroll records (pay runs, statements, T4/RL-1/ROE figures) | The city's payroll retention, at least 6 years after the tax year (CRA); default 7 | The person is anonymized | Automatic (`anonymizeDue`): name and contact removed; amounts kept for the employer's tax records. Removing the SIN, bank account and mailing address is **planned**: erasure doesn't reach them yet (`apps/api/src/services/privacy/erasure.ts`) |
| Employee file (profile, HR records, documents) | While employed, then the city's retention period | Anonymized | Same job; uploaded documents' contents are wiped when deleted |
| Time punches | With payroll records | Anonymized with the person | Clock-in never stores coordinates or IP |
| Attendance events (late clock-ins, missed shifts, excuses) | With the employee file | Anonymized with the person | The attendance score only looks back 90 days (or to the yearly restart HR sets); older events stop counting but are never deleted for it |
| In-app notifications | 2 years (*set by the city*) | Deleted | Hourly job |
| What’s new read marks (which FH note a person saw, and when) | As long as in-app notifications (2 years, *set by the city*) | Deleted | Hourly job; the notes themselves are FH’s, not personal data |
| Email log (address, kind of email; never contents) | 90 days (*set by the city*) | Deleted | Hourly job; contents cleared as soon as an email is sent |
| Texts and calls (number, kind of alert; contents only until sent) | Same period as the email log (*set by the city*) | Deleted | Hourly job; contents dropped as soon as a text or call is sent, or after 5 failed tries |
| Mobile number for text alerts and sign-in codes by text | Until the person removes it from their profile | Removed | On request (also cancels texts not yet sent); removed when the person is anonymized |
| Emergency contacts (other people's names and numbers) | While the person keeps them | Deleted | Replaced whenever the person or HR edits the list; deleted as soon as erasure is requested, without waiting for payroll retention |
| Staff fields (the organization's own custom fields on people) | While employed, and until anonymization | Deleted | Values are deleted when the person is anonymized; an archived field keeps its values until then |
| Calendar feed link (a hash of its secret) | Until the person makes a new link or turns it off | Removed | On request; removed as soon as erasure is requested |
| Kiosk PIN (a hash only) | While the account exists | — | Replaced when the person sets a new one; cleared when the person is anonymized, and refused at the kiosk once they aren't active |
| Expense and mileage claims, receipts | With payroll records | Anonymized with the person | Receipts are encrypted employee documents and follow the employee file |
| Time in lieu bank and corrections | With payroll records | Anonymized with the person | Same job as payroll |
| T4A payees (name or business, SIN sealed, address) and payments | With payroll records | Deleted with the organization | SIN sealed with the city's key; only the last 3 digits are shown |
| Job applications (contact details, message, certifications, résumé, notes) | 1 year after the application's last change | Deleted; for people hired, the résumé and message are wiped | Hourly job; résumés encrypted with the city's key |
| Signed policies (typed name, time, fingerprint of the text) | For the life of the account: evidence the person read the policy | Deleted with the organization | The app can't change them; in the person's records export |
| Facility logbook entries | For the life of the account | Deleted with the organization | The app can't change them; a correction is a new entry |
| Announcements and who read them | For the life of the account | Deleted with the organization | — |
| Team messages (conversations, members and read receipts, messages and files sealed with the city's key, first versions of edited messages, removed messages' sealed text) | 2 years after a conversation's last message (*set by the city*, 180 days to 10 years); in a conversation still in use, a removed message's text and file the same period after it was removed, and an edit's first version the same period after the edit | Deleted | Hourly job; kept while a report about the conversation (or message) is open with HR. Anonymizing someone wipes what they wrote (except under an open report), deletes the notifications pointing at it and removes them from every conversation. "New message" notifications hold ids and the sender's name, never text |
| Message reports and investigation openings (who opened a conversation, why, until when) | With the conversation; closed reports 2 years after closing | Deleted | Openings can't be changed by the app; every opening and reading is also in the audit log |
| Staff surveys: who was asked and whether they answered (no time); answers (anonymous: no person or time; exit surveys: named) | 2 years after the survey closes (*set by the city*, 180 days to 10 years) | Deleted | Hourly job; anonymizing someone deletes their invitations and named answers (anonymous answers were never linked to them) |
| Shift bid rankings and outcomes (each person's ranked choices, their seniority snapshot, place in the order and why each choice went the way it did) | 2 years after the round is confirmed or cancelled | Deleted | Hourly job; the awards themselves (who works which shift) stay with the schedule |
| Shift preferences (shifts a person would like or avoid, preferred weekly hours and days, a note) | While the person works here; seasonal staff away keep theirs | Deleted | Replaced whenever the person edits them; deleted when the person is anonymized, and by the hourly job 90 days after someone who left last changed them |
| Saved reports | Until the owner deletes them | Deleted | Emailing stops when the owner loses access to the report |
| Families and children (program registrations) | Until 3 years without a registration or purchase (*set by the city*) | Personal details removed | Names, birth dates, contacts, safety notes and the hash that recognizes a repeated online sign-up removed; payment records kept as "Former family" |
| Requests to add a guardian (who asked, their contacts, the child's name and birth date, the rest of the sign-up form) | Approved: 30 days after the program's last day. Any other: 30 days after the request stops keeping a place (rejected by member services, or the program over) | Deleted | Address, emergency contact and safety note are cleared as soon as anyone answers the request; hourly job. An approved request is kept while the program runs so the same form sent again isn't taken for a second child |
| Facility booking requests | 2 years after the booking (*set by the city*) | Contact details removed | Hourly job |
| Working-alone check-in locations | Deleted when the person turns sharing off; otherwise 30 days after the session | Deleted | On request; hourly job |
| Device push subscriptions | Until the person signs out on that device or turns notifications off; dropped when the push service reports the device gone, or after 10 failed sends | Deleted | Immediately / each send |
| Sign-in sessions (`UserSession`: whose, when it began, when the person was last active, when and why it ended, and the names of its browser and system, such as "Chrome, Windows"; and its refresh tokens' hashes) and one-time links | 30 days after they end or are used | Deleted | Hourly job |
| Devices remembered for quick punch (`TrustedDevice`: a hash of the device's random secret, whose it is, when, the sign-in that remembered it and the names of its browser and system) | 30 days after the last full sign-in on it, or until forgotten | Deleted | Hourly job; at once when erasure is requested. Nothing else about the device is kept |
| Changes that waited for a second person (`ApprovalRequest`: what was asked, by whom, who answered and their note) | 2 years after the request | Deleted | Hourly job. The audit log keeps who asked and who answered |
| Sign-in codes (second factor by email or text: channel, keyed HMAC of the code, tries, times; never the code) | 30 days after they expire (a code lasts 10 minutes) | Deleted | Hourly job; kept that long only so a wrong-try lockout can be looked into. The email or text carrying the code follows the email log, its contents cleared once sent |
| Sign-in rate-limit counters (keyed by the device's internet address or the account) | About a day | Deleted | Cleared as new attempts come in; nothing else about the device is kept at sign-in |
| Known sign-in networks (`User.knownNetworks`, `PlatformAdmin.knownNetworks`: a keyed hash of the network part of the address, IPv4 /24 or IPv6 /64, never the full address) | The last 5 networks for 30 days (Dev console: 3 for 14 days) | Dropped from the list | Updated at each successful sign-in; lets someone sign in from a usual network while attackers elsewhere trigger lockouts (auth/bruteForce.ts) |
| Domain events (event outbox: kind of event, ids; names or messages only until delivered) | 7 days after delivery; 30 days if delivery gave up | Deleted | Contents cleared as soon as delivered; hourly job; events not yet delivered are kept until they are |
| Webhook delivery records (event type, status, tries, response code and the first 500 characters of the answer; ids only, never a secret) | 30 days once finished | Deleted | Hourly job |
| API keys (name, scopes, a SHA-256 of the key) and webhook endpoints (address, events, the signing secret sealed with the city's key) | Keys: for the life of the account (a revoked key stays listed, unusable). Webhooks: until an administrator removes them | Deleted with the organization; a removed webhook is deleted with its delivery history | No personal information beyond who made them; every public API request made with a key is in the audit log (other requests aren't) |
| Public API Idempotency-Key records (the key, a SHA-256 of the request, the answer given) | 24 hours | Removed by the retention job; deleted with the organization | The stored answer is what the API returned (no SIN, bank, pay or health details, which the API never returns) |
| Audit log | For the life of the account | Deleted with the organization | Append-only while the account exists |
| Signed information and consent agreements (name, signature, choices, time, device address and browser) | For the life of the account: evidence of what each person was told | Deleted with the organization | The app can't change or delete them; FH can download a certificate per record |
| Payroll provider sends (period, file fingerprint, status, provider's reference) | With payroll records | Deleted with the organization | The file itself isn't kept, only its SHA-256 |
| Salaries, one-time pay items, court and CRA orders | With payroll records | Anonymized with the person | Same job as payroll |
| Incident reports | The city's retention (OHS and insurance) | Deleted with the organization, or on request | Narratives sealed with the city's key |
| Everything, after offboarding | Until the deletion date in the agreement (90 days by default); the city can download a full export until then | Deleted | `npm run tenant:purge`; FH's own invoices are kept 6 years (CRA) |

## Secure disposal

- **Database:** rows are deleted or overwritten in place, not flagged. Sealed values (SINs, T4A payees' included, bank
  accounts, incident narratives, documents and receipts, applicants' résumés) are encrypted with a per-record key wrapped by the
  city's own key in AWS KMS (`alias/flexcity-tenant-<id>`). After a purge, operations schedule that
  key for deletion (the purge script prints the command), which makes any remaining copy, backups
  included, unreadable (crypto-shredding).
- **Backups:** encrypted, kept 35 days, then expire; a deletion reaches every backup within 35 days.
- **Devices:** the app keeps only the class rosters, and for the timeclock the person's own clocked-in
  state, today's shifts and the facility list, on the device for offline use; punches made without
  signal wait on the phone (per person) until sent. It clears them and the sign-in at sign-out
  (after warning about any punch not sent yet). Downloaded files (exports, T4 and ROE files) are the city's to
  protect; the app reminds people that they contain SINs.
- **Logs:** application logs carry masked emails and error codes, not records' contents. Load balancer access logs do hold IP addresses (90 days), and audit log entries can hold IP addresses and the text of a change.
