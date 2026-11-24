# DPDP Act 2023: student data in CodeLens

Engineering material for counsel's review, **not legal advice**. Phase 15 built the product
side of each point; the decisions marked "counsel" need a qualified person, and the sign-off at
the end is what closes Phase 15's compliance gate.

## Roles

The college decides why and how student data is processed, so it is the **Data Fiduciary**.
CodeLens processes it on the college's behalf, so CodeLens is a **Data Processor**. Each college
(org) needs a processing agreement with CodeLens before real student data is used.

## Personal data inventory

| Data                                                 | Where                                                                                           | Sent to a third party                               | Kept                                                  |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------- | ----------------------------------------------------- |
| Student name, student reference (email or roll no.)  | `Submission`, cohort CSV exports                                                                | No; webhooks send ids and scores only               | Until deleted or erased                               |
| Git author names                                     | Project manifest (emails not stored)                                                            | No                                                  | Until deleted                                         |
| Student source code                                  | Work folder during the run; uploaded zip, AST index, static outputs, viva code window, AI cache | AI provider (summaries, review, viva) when AI is on | Org's retention window (default 30 days, 0–365)       |
| Short evidence snippets (≤ 12 lines, secrets masked) | `static/evidence.json`                                                                          | No                                                  | Until the report is deleted                           |
| Viva answers and grades                              | `VivaQuestion`                                                                                  | AI provider (grading) when AI is on                 | Until deleted                                         |
| Evaluator and admin accounts                         | `User`, `Session`, `AuditLog`                                                                   | Google (sign-in)                                    | Until removed; audit entries until the org is deleted |
| Student accounts                                     | `User` (role student), `Session`                                                                | Google (sign-in)                                    | Until erased                                          |
| Request logs                                         | Log store                                                                                       | Log host, if any                                    | **Decide** (proposed 30 days)                         |

Not stored: evaluator `.env` values in plaintext (envelope-encrypted, never logged), viva and
share link tokens (hash only; redacted from request logs), session tokens (hash only).

## What the product does (built in Phase 15)

- **Notice:** viva pages, student share links and "My reports" show who processes the data,
  retention, whether AI is used, and the college's contact (Settings → Contact for student data
  questions).
- **Lawful basis:** recorded per org in Settings (consent or legitimate use). The college decides.
- **Minimisation:** evaluators see only cohorts they belong to; reports are filtered per audience
  on the server; source is removed after the retention window.
- **Minors:** a cohort can be marked "some students may be under 18"; AI then never sees those
  students' code or answers. Orgs can also turn AI off entirely.
- **Rights:** access (student view of their own reports), correction (evaluator edits name and
  student reference), erasure (Settings → Erasure request: submissions, reports and the student
  account go; audit entries keep a stable pseudonym), grievance (contact on every student page).
- **Cross-border:** AI providers process outside India. Production keeps AI stages off until the
  provider's zero-data-retention terms are confirmed (`AI_ZERO_DATA_RETENTION=confirmed`).
- **Accountability:** append-only audit log of who viewed and changed scores, reports, access and
  data, exportable as CSV.

## Checklist for counsel

- [ ] Processing agreement template (outline below) reviewed and finalised
- [ ] Notice text (in `apps/web/src/student/PrivacyNotice.tsx`) approved, in the languages needed
- [ ] Lawful basis guidance for colleges: when consent is needed and when legitimate use applies
- [ ] **Students under 18:** confirm the approach (verifiable parental consent, or no AI and
      minimal processing for those cohorts); today's default is AI off for flagged cohorts
- [ ] Cross-border transfer to AI providers: acceptable under the Act and the DPDP Rules, and
      what the agreement must say
- [ ] Breach notification deadlines in the DPDP Rules confirmed (runbook below uses placeholders)
- [ ] Log retention decided
- [ ] Audit entries kept until the org is deleted (minimum 1 year): acceptable

## Breach response runbook

1. **Contain:** revoke sessions (remove or re-role affected users), rotate the key provider key
   and `AUTH_COOKIE_SECRET`, revoke share links, take the API off the network if needed.
2. **Assess:** from the audit log and infrastructure logs, find which orgs, which students and
   which data were affected, and when.
3. **Tell each affected college promptly** (they are the fiduciary): what happened, which data,
   which students, what was done, and a contact. Deadline: **[counsel to confirm]**.
4. **Support the college's notices** to the Data Protection Board and to students, within the
   deadlines in the DPDP Rules **[counsel to confirm]**.
5. **Record** the incident, decisions and notices; review and fix the cause.

## Processing agreement outline (draft for counsel)

Parties and roles (college as fiduciary, CodeLens as processor); purpose (evaluating student
projects); categories of data and students (inventory above); instructions (process only for
the college); sub-processors (hosting, Google sign-in, AI provider, with countries); security
measures (`docs/security.md`); retention and deletion (source window, deletion and erasure on
request, return or deletion at the end of the contract); assistance with rights requests and
breaches (runbook above); audits; liability; governing law.

## Sign-off

| Item            | Reviewed by | Date | Notes |
| --------------- | ----------- | ---- | ----- |
| Checklist above |             |      |       |
