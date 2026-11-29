# Phase 15: Auth, roles, privacy, compliance

Source: [PRD.md](../PRD.md) (CodeLens — PRD & Execution Plan, v1 MERN), "Privacy and compliance", "Security and sandboxing", and the items [security.md](../security.md) and [Phase 14](phase-14-report.md) leave for this phase. Tick each box when it's done.

**Status: built; compliance gate open.** Everything below marked done is implemented and tested (integration suite). Gates 1, 3, 4 and 5 pass; gate 2 passes for the routes that hold student data (see below); gate 6 needs counsel. Real Google sign-in has only been tested with Google faked: it needs an OAuth client (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`). The DPDP section is an engineering checklist for counsel, not legal advice.

Legend: **P0** must ship · **P1** should ship · **P2** stretch

---

## Checklist

### Fix first (found in the audit)

- [x] **P0** Request logs stop recording viva and share tokens from URLs
- [x] **P0** Audit entries survive when an evaluation is deleted
- [x] **P0** Viva grade overrides are audited, like score overrides
- [x] **P0** Production refuses AI stages until the provider's zero-data-retention is confirmed

### Roles: org admin, evaluator, student; role-based access on every route

- [x] **P0** Sign-in with Google Workspace (see [Google SSO](#google-sso)) and server-side sessions
- [x] **P0** Every request runs as the signed-in user's org; `DEFAULT_ORG_ID` is removed outside development
- [x] **P0** One policy table decides what each role can do; every route declares its policy
- [x] **P0** A test fails when a route has no policy and isn't on the public list
- [x] **P0** Admins invite, change roles and remove users
- [x] **P0** Evaluators see only the cohorts they belong to (plus their own one-off evaluations)
- [x] **P0** Students see only their own reports, in the student view
- [ ] **P1** Rate limits shared across API processes (Redis), per user instead of per IP (not built)

### Audit log: who viewed and changed scores

- [x] **P0** Every audit entry records the acting user
- [x] **P0** Score, viva, rubric, share, export, webhook, user and deletion actions are logged
- [x] **P0** Report views are logged (one entry per user per report per 30 minutes)
- [x] **P0** Audit entries can't be edited or deleted through the app or the app's database role
- [x] **P1** Admin audit page with filters and CSV export

### Source retention 30 days default (configurable to 0); reports kept until deleted

- [x] **P0** Org setting `sourceRetentionDays`, default 30, range 0–365
- [x] **P0** Daily retention job removes source and source-derived artefacts past the window
- [x] **P0** Reports, scores and short evidence snippets stay until someone deletes them
- [x] **P0** Delete an evaluation, a submission, a cohort, or a student's data (erasure request)
- [ ] **P1** Backups state their window, so deleted data is gone from backups within it (deployment)

### Secrets encrypted with KMS

- [x] **P0** Envelope encryption: a data key per secret, wrapped by a KMS key
- [x] **P0** Covers evaluator `.env` values and webhook signing secrets
- [x] **P0** Existing `v1:` values still open; a script re-wraps them as `v2:`
- [x] **P0** Production refuses the local key provider
- [ ] **P1** The API can only encrypt; only the worker can decrypt (KMS roles at deployment)

### DPDP Act 2023 review for student data

- [ ] **P0** Personal data inventory (below) reviewed and kept current (written in [dpdp.md](../dpdp.md); review by counsel pending)
- [ ] **P0** Data processing agreement template for colleges (CodeLens as processor) (outline drafted in [dpdp.md](../dpdp.md) for counsel)
- [x] **P0** Notice shown to students on viva and student report pages, with the college's grievance contact
- [ ] **P0** Under-18 handling decided with counsel (built: cohorts can be marked, which turns AI off for them; the decision is counsel’s)
- [x] **P0** Breach response runbook
- [ ] **P0** Counsel sign-off recorded in this doc

### Google SSO (first sign-in method, decided 2026-11-24)

- [x] **P0** Google sign-in through OIDC (authorization code flow with PKCE)
- [x] **P0** Only invited emails or the org's allowed Workspace domains can sign in
- [x] **P0** No passwords are stored anywhere
- [ ] **P1** Email sign-in links for invited users at colleges without Google Workspace (not built)
- [ ] **P2** Microsoft Entra ID through the same OIDC code (not built)

**Exit gate 15:**

**Gate status (2026-11-25):**

- **1. No open routes: passes.** `tests/integration/routes.int.test.ts` walks Express's route stack: every route outside the public routers has a policy, and each refuses a request without a session.
- **2. Isolation: passes for student data.** Cohorts, submissions and evaluations (and the report, score, viva, evidence, PDF, share and delete routes built on them) go through one scope; cross-org and cross-cohort users get 404 (`access`, `evaluations-api`, `report`, `cohorts` tests). Roles are checked against the policy table for staff, admin-only and student routes. Not every route has its own cross-org case.
- **3. Accountability: passes.** Route-written entries always name the user (`accountability`, `scoring`, `viva`, `access` tests); system entries (retention, link views) have no actor by design.
- **4. Retention: passes.** `retention.int.test.ts`: windows of 1 day and 0, report still renders, viva code kept only while a link can be answered.
- **5. Keys: passes.** `secrets.test.ts` (production refuses the local provider; Cloud KMS wraps only the data key) and `secrets.int.test.ts` (every v1 value opens after re-wrapping to v2).
- **6. Compliance: open** until counsel signs off [dpdp.md](../dpdp.md).

1. **No open routes:** an automated test walks every registered API route and proves each one rejects a request with no session, except the public list (`/health`, `/auth/*`, `/shared/:token`, `/viva/:token…`).
2. **Isolation:** for every route, a user from another org gets 404, and each role gets exactly what the policy table allows.
3. **Accountability:** every score, viva, rubric, share, export and deletion action in the integration suite leaves an audit entry with an actor.
4. **Retention:** with the window set to 0 and to 1 day, the retention job leaves no source, zip, AST index or full viva code in storage or the database, and the report still renders.
5. **Keys:** a production start with the local key provider fails; all secrets in a test database open after migration to `v2:`.
6. **Compliance:** counsel signs off the DPDP checklist.

---

## Current status

| Plan item  | Exists today                                                                                                        | Gap                                                                                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Roles      | `User` with `role` (`admin`, `evaluator`, `student`) and one seeded admin. Viva and share links use secret tokens.  | No sign-in, sessions or role checks. Every route uses `DEFAULT_ORG_ID`. The API must stay on `127.0.0.1`.                                                 |
| Audit log  | `AuditLog` table. Score overrides, rubric changes, cohort rubrics and shares are logged. Shared-link view counts.   | `actorId` is always empty. Viva overrides, exports, webhooks, `.env` values and evaluator views aren't logged. Entries are deleted with their evaluation. |
| Retention  | The work folder and sandbox volumes are removed when a run ends.                                                    | Uploaded zips, AST indexes, static outputs, evidence snippets and up to 20,000 characters of code per viva question are kept forever. No delete routes.   |
| Secrets    | AES-256-GCM with one `ENV_ENCRYPTION_KEY` for `.env` values and webhook secrets. Sealed values are versioned `v1:`. | Key lives in `.env`, no rotation, API and worker share one key.                                                                                           |
| DPDP       | Evaluator values never logged; reports audience-filtered; links expire.                                             | No inventory, notice, processor agreement, erasure flow or breach runbook. AI zero-data-retention still unconfirmed (Phase 9).                            |
| Google SSO | None                                                                                                                | Everything: it is the first sign-in method                                                                                                                |

### Problems found in the code

1. **Secret tokens in request logs.** `pino-http` logs every request URL, and the redaction list in `packages/server/src/logger.ts` covers headers and bodies, not URLs. So `/viva/<token>` and `/shared/<token>` are written to logs in full. Anyone with log access can open a student's viva or a shared report.
2. **Audit entries are deleted with their evaluation.** `AuditLog.evaluation` uses `onDelete: Cascade`. Once deletion exists, deleting a report would erase the record of who changed its scores.
3. **Viva grade overrides aren't audited.** `apps/api/src/routes/viva.ts` writes no `AuditLog` entry, although an override changes the Understanding score.
4. **Nothing can be deleted.** There's no delete route for evaluations, submissions or cohorts, so "kept until deleted" and an erasure request aren't possible yet.
5. **Source copies outlive the run.** The work folder is removed, but the zip upload (reused for re-runs), `ast-index/*`, `static/*`, evidence snippets and `VivaQuestion.code` stay.
6. **Student code and answers go to the AI provider.** Viva grading sends student answers and code to the provider. Groq is the development default, and Phase 9's zero-data-retention item is still open.
7. **`User.email` is unique across all orgs,** so one person can't belong to two colleges. Acceptable for V1 if stated.
8. **Probably already fixed:** security.md says the worker should use the org from the evaluation's row, not the queue job. The pipeline already reads `evaluation.submission.orgId`. Confirm that no handler uses the job's org, then close the item.

---

## Roles and access

### Sign-in and sessions

- **Method:** Google sign-in, described in [Google SSO](#google-sso). No passwords.
- **Sessions:** an opaque random token in an `HttpOnly`, `Secure`, `SameSite=Lax` cookie. Only its hash is stored in a `Session` table, so admins can revoke sessions. 12-hour idle timeout, 7-day maximum.
- **CSRF:** state-changing requests must carry an `Origin` header that matches the app, on top of `SameSite`.
- **Development:** a `DEV_LOGIN` user switcher, refused when `NODE_ENV=production`, so local runs and the benchmark keep working.

### Policy

One table in `packages/shared` maps actions to roles. A `requireAuth` middleware sets `req.auth = { userId, orgId, role }`, and each route declares `policy('<action>')`. Handlers take the org from `req.auth`, never from config.

| Action                                            | Admin | Evaluator                          | Student                     |
| ------------------------------------------------- | ----- | ---------------------------------- | --------------------------- |
| Create evaluations, re-run, set `.env` values     | ✓     | ✓ (own cohorts)                    | ✗                           |
| Read full report, evidence, viva content          | ✓     | ✓ (own cohorts)                    | ✗                           |
| Override scores, viva grades, weights             | ✓     | ✓ (own cohorts)                    | ✗                           |
| Create and revoke share links, export PDF and CSV | ✓     | ✓ (own cohorts)                    | ✗                           |
| Create cohorts, add members                       | ✓     | Create; add members to own cohorts | ✗                           |
| Read own report (student audience)                | –     | –                                  | ✓ (own submissions only)    |
| Take a viva                                       | –     | –                                  | ✓ (by link, as today)       |
| Users, roles, org default rubric, webhooks        | ✓     | ✗                                  | ✗                           |
| Retention setting, deletions, erasure requests    | ✓     | Delete own evaluations             | Request erasure (via admin) |
| Audit log                                         | ✓     | Entries for own cohorts            | ✗                           |

**Cohort membership.** A new `CohortMember` table (`cohortId`, `userId`). Evaluators see cohorts they belong to and one-off evaluations they created. This keeps faculty out of other classes' student data, which the DPDP minimisation principle favours.

**Students.** A student signs in with Google using the email the college recorded as `studentRef`. They see only the student view of their own submissions. Viva links keep working without sign-in, as today.

**Route test.** A test walks Express's router stack and fails on any route with no policy that isn't on the public list. This is what makes "every route" checkable instead of a promise.

## Google SSO

**Flow.** `GET /auth/google` starts the OIDC authorization code flow with PKCE, a `state` value and a `nonce`, held in a short-lived signed cookie. `GET /auth/google/callback` exchanges the code, verifies the ID token (signature from Google's published keys, issuer, audience, expiry, nonce), and requires `email_verified`. Scopes are `openid email profile` only.

**Who gets in.**

- **Invited user:** an admin invites an email with a role (`Invite` table). The first Google sign-in with that exact email creates the `User` and marks the invite accepted.
- **Allowed domain:** an org may list Workspace domains (checked with the ID token's `hd` claim, not the email suffix). New users from those domains join as evaluators only if the admin turned that on; otherwise they still need an invite.
- **Student:** a verified email that matches a submission's `studentRef` in the org signs in as a student, seeing only those submissions.
- **Anyone else:** refused with a message to ask their college admin. No account is created.

**Account linking.** The Google subject id (`sub`) is stored on the user (`User.googleSub`, unique) and is the identity from then on. A changed email at Google doesn't move the account.

**First admin.** A command (`npm run org:create -- --name … --admin <email>`) creates an org and invites its first admin, replacing the seeded local admin in production.

**Config.** `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (from the secret manager in production), `APP_ORIGIN` for the redirect URI. Without them, production refuses to start. Development keeps `DEV_LOGIN`.

**Signing out and removal.** Sign-out revokes the session. Removing a user or changing their role revokes all their sessions at once.

**Not needed for sign-in:** Google Classroom access. Grade push asks for Classroom scopes separately, per teacher, in a later phase.

## Audit log

- **Actor:** `actorId` is set from `req.auth` everywhere it is written today, and on `Score.overriddenById` and `VivaQuestion.overriddenById`.
- **New actions:** `viva.grade_override`, `viva.grade_override_removed`, `export.csv`, `export.pdf`, `evaluation.created`, `evaluation.deleted`, `env.set`, `webhook.created`, `webhook.deleted`, `user.invited`, `user.role_changed`, `user.removed`, `retention.purged`, `retention.setting_changed`, `erasure.completed`, `auth.signed_in`.
- **Views:** `report.viewed` when a signed-in user opens a report or its evidence, at most once per user per report per 30 minutes. Shared-link views keep their count and add an entry without an actor.
- **Kept on deletion:** change `AuditLog.evaluation` to `onDelete: SetNull` and add `subject` (a small JSON snapshot such as submitter name and evaluation id), so the history still reads after deletion.
- **Append-only:** the app has no update or delete path for audit entries. A migration revokes `UPDATE` and `DELETE` on `AuditLog` from the app's database role, or adds a trigger that refuses them.
- **Erasure:** an erasure request replaces the student's name in audit snapshots with a stable pseudonym instead of deleting the entries.

## Retention and deletion

**What counts as source** (removed after `sourceRetentionDays`, counted from the evaluation's finish):

| Kept until the window ends                                      | Kept until the report is deleted                              |
| --------------------------------------------------------------- | ------------------------------------------------------------- |
| Uploaded zip (`{org}/uploads/…/source.zip`)                     | Scores, findings, features, endpoints, verdict, audit entries |
| `ast-index/*`, `static/import-graph.json`, other static outputs | Evidence snippets of at most 12 lines, already masked         |
| `VivaQuestion.code` (the numbered code window)                  | Viva questions, expected answers, student answers, grades     |
| AI cache entries for that commit                                | Logs and API traces (already redacted), PDFs                  |

**Window of 0.** Source is removed when the run finishes. Viva code is kept only until the viva is graded or its link expires, because grading reads it. Without it, grading falls back to the question and expected answer, and the report says so.

**After removal.** Re-running a URL submission clones again. A zip submission needs a new upload, and the report says so.

**Job.** A daily `retention` job on the reports queue purges each evaluation past its window, sets `Evaluation.sourcePurgedAt`, and writes one `retention.purged` audit entry per run with counts. It is idempotent and safe to run twice.

**Deletion routes.** `DELETE /evaluations/:id`, `/submissions/:id` and `/cohorts/:id` remove database rows and the storage prefix (artefacts, PDFs, shares). Audit entries stay, as above. An admin-only erasure request (`POST /org/erasure` with a `studentRef`) deletes every submission for that student and confirms with a count.

## Secrets with KMS

- **Envelope encryption:** each secret gets a fresh AES-256-GCM data key, and the data key is wrapped by a KMS key. The stored format is `v2:<keyId>:<wrapped key>:<iv>:<ciphertext>`.
- **Providers:** a `KeyProvider` interface in `packages/server` with `local` (development; the key from `ENV_ENCRYPTION_KEY`) and `gcp-kms` (Cloud KMS in `asia-south1`, Mumbai, matching the Google Cloud staging plan). AWS KMS can be added later behind the same interface.
- **Migration:** `v1:` values still open. A `secrets:rewrap` script turns them into `v2:` and reports counts.
- **Least privilege (P1):** the API's role may only generate data keys (encrypt), and the worker's role may decrypt. A compromised API host then can't read `.env` values.
- **Production:** the API and worker refuse to start with the local provider when `NODE_ENV=production`, like the existing `runc` rule.
- **Out of scope:** database, S3 and AI keys move to a secret manager as a deployment task, not code.

## DPDP Act 2023 review

**Roles.** The college decides why and how student data is processed, so it is the Data Fiduciary. CodeLens processes on its behalf, so it is a Data Processor. Each org needs a processing agreement.

**Personal data inventory**

| Data                                           | Where                                            | Sent to a third party                 | Retention                 |
| ---------------------------------------------- | ------------------------------------------------ | ------------------------------------- | ------------------------- |
| Student name, `studentRef` (email or roll no.) | `Submission`, CSV exports, webhooks (ids only)   | No (webhooks send ids and scores)     | Until deleted             |
| Git author names                               | Manifest (`git` signals; emails not stored)      | No                                    | Until deleted             |
| Student source code                            | Work folder, zip, AST index, viva code, snippets | AI provider (summaries, review, viva) | Source window             |
| Viva answers and grades                        | `VivaQuestion`                                   | AI provider (grading)                 | Until deleted             |
| Evaluator accounts                             | `User`, `Session`, `AuditLog`                    | Google (sign-in)                      | Until removed             |
| Request logs                                   | Log store                                        | Log host, if any                      | Decide (proposed 30 days) |

**Checklist for counsel**

- **Notice:** a short notice on viva and student report pages: what is processed, why, by whom, retention, and the college's grievance contact. The org enters the contact.
- **Lawful basis:** consent or a legitimate use the college relies on. The college decides; the product records which in org settings.
- **Students under 18:** first-year students can be 17, and the Act requires verifiable parental consent for children. Proposed: the org confirms its cohort is 18+, or marks the cohort as including minors, which turns off AI processing for it.
- **Cross-border:** AI providers process outside India. State this in the notice and the processing agreement. Production uses only a provider with zero data retention.
- **Rights:** access (student view), correction (name and `studentRef` by the evaluator), erasure (above), grievance (contact on every student page).
- **Breach:** a runbook to tell the affected college promptly with what happened, which data and which students, so the college can notify the Data Protection Board and the students within the deadlines in the DPDP Rules. Counsel confirms the deadlines.
- **Safeguards:** [security.md](../security.md) is the reference, updated by this phase.

## Database

One migration:

- `Session`: `id`, `userId`, `tokenHash` (unique), `createdAt`, `lastSeenAt`, `expiresAt`, `revokedAt?`, `ip?`, `userAgent?`.
- `Invite`: `id`, `orgId`, `email`, `role`, `invitedById`, `expiresAt`, `acceptedAt?`.
- `User.googleSub` (unique, nullable until first sign-in); `Organization.settings` gains `allowedDomains` and `domainJoin`.
- `CohortMember`: `cohortId`, `userId`, unique together.
- `AuditLog`: `evaluation` to `onDelete: SetNull`; add `subject Json?`.
- `Evaluation.sourcePurgedAt`; `Organization.settings` gains `sourceRetentionDays`, `lawfulBasis`, `grievanceContact`, `aiAllowed`.
- `Cohort.includesMinors` (default false).
- `User.email` stays unique for V1.

## Build order

Each step is one reviewable PR.

1. **Fix first:** token redaction in logs, audit `SetNull`, viva override audit, production AI guard.
2. **Google sign-in and sessions:** OIDC flow, `Session`, `Invite`, `User.googleSub`, first-admin command, dev login.
3. **Policy:** `requireAuth`, policy table, org from session, route inventory test, cross-org tests.
4. **Cohort membership and student access.**
5. **Audit:** actors everywhere, new actions, views, append-only, admin page.
6. **Retention and deletion:** job, routes, erasure.
7. **KMS:** key provider, `v2:` format, re-wrap script, production guard.
8. **DPDP:** notice, org settings, minors flag, runbook, inventory review, counsel sign-off.
9. **Web:** sign-in page, user management, audit page, retention setting, role-aware menus.
10. **Gate:** the six exit checks; then the API may listen beyond `127.0.0.1` behind TLS.

## Decisions to confirm

**Decided 2026-11-24:** Google SSO is the first sign-in method, with no passwords. Email sign-in links are a P1 fallback for colleges without Google Workspace. Students get accounts (student view of their own submissions). The cloud key provider is Google Cloud KMS, used at deployment; development uses the local provider.

| Decision                   | Proposed default                                       | Why it matters                                                                      |
| -------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| Evaluator visibility       | Only cohorts they belong to                            | Whole-org access is simpler but shows every class's student data to every evaluator |
| Student accounts           | Yes, matched on `studentRef` email, student view only  | Without them students only see what a link shares                                   |
| Snippets kept after purge  | Up to 12 lines, masked                                 | Reports keep their evidence; full source still goes                                 |
| Audit retention            | Until the org is deleted, minimum 1 year               | Needed to answer disputes about grades                                              |
| KMS provider               | Google Cloud KMS in `asia-south1` (decided 2026-11-24) | Matches the Google Cloud staging plan; AWS can be added later                       |
| AI for cohorts with minors | Off                                                    | Avoids sending minors' data abroad until counsel decides                            |
| Log retention              | 30 days                                                | Logs hold request metadata about students                                           |

## Not in this phase

- Hosting, TLS termination, managed Postgres, Redis and S3 (deployment).
- Microsoft sign-in beyond the OIDC groundwork, and SCIM user sync.
- Direct Google Classroom grade push (needs SSO first; follows this phase).
- Password accounts and their two-factor authentication. Google handles both for SSO users.
- Data residency guarantees for AI providers, which depend on provider contracts.
