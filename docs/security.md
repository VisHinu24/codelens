# Security notes

What protects the host from evaluated (untrusted) projects, what was fixed after the
2026-11-09 review, and what is left for later.

## In place

- **Sandbox:** gVisor (`runsc`), no Linux capabilities, read-only filesystem, no network
  (except the npm proxy during install), memory/CPU/process limits, wall-clock deadline.
  With `NODE_ENV=production` the worker refuses `runc` unless `SANDBOX_ALLOW_RUNC=true`.
- **Ingest:** zip paths can't escape the folder, symlinks are dropped, size limits apply. Git
  clones ignore host git config and credentials, with no submodules or local file access.
- **Host-side tools never load project config:**
  - ESLint ignores the project's config.
  - `npm audit` runs in an empty temp folder holding only `package.json` and `package-lock.json`,
    with empty npm user/global config and a minimal environment. A project `.npmrc` can't set
    a proxy, turn off TLS checks or expand host secrets into an auth token.
- **Secrets at rest** (evaluator `.env` values, webhook signing secrets): envelope encryption, a
  fresh data key per value wrapped by a key provider (`v2:`). Google Cloud KMS in production;
  the API and worker refuse to start in production with the local provider. `.env` values reach
  the sandbox via stdin, never on a command line. The key once published in `.env.example` is
  refused; `npm run secrets:rewrap` moves old `v1:` values to `v2:`.
- **Queue jobs:** evaluation and org ids are format-checked (they end up in folder paths and
  storage keys); a malformed job fails without retries.
- **Sign-in (Phase 15):** Google only in production (OIDC code flow with PKCE, state and nonce;
  ID token signature, issuer, audience, expiry and verified email checked). Only invited emails,
  allowed Workspace domains (`hd` claim) or students recorded on a submission get in. Sessions are
  random tokens in `HttpOnly` `SameSite=Lax` cookies (`Secure` over https), only the hash stored,
  12 h idle and 7 day limit, revoked on sign-out, role change or removal. Production refuses to
  start without Google, `AUTH_COOKIE_SECRET` and an https `APP_ORIGIN`, or with `DEV_LOGIN`.
- **Access:** every API route declares an action from one policy table (`packages/shared/src/policy.ts`)
  and runs as the signed-in user's org; a test walks every registered route and fails on any
  without a policy. Public: `/health`, `/auth/*`, `/shared/:token`, `/viva/:token…`. Evaluators see
  only their cohorts and their own one-off evaluations; students only their own reports, in the
  student view. State changes from another site (`Origin` / `Sec-Fetch-Site`) are refused.
- **Audit log:** who viewed and changed scores, reports, access and data, with the acting user.
  A database trigger makes it append-only for every role (no edits, deletes or truncation).
- **Retention and deletion:** source and source-derived files go after the org's window
  (default 30 days, 0 = at the end of the run); evaluations, submissions and cohorts can be
  deleted, and erasure requests pseudonymise audit snapshots. See [dpdp.md](dpdp.md).
- **Logs:** viva and share link tokens are redacted from request URLs.
- **AI:** production keeps AI stages off until the provider's zero data retention is confirmed;
  orgs can turn AI off, and cohorts with students under 18 never send data to AI.
- **Exposure:** the API listens on `127.0.0.1` by default (`API_HOST`) and limits new
  evaluations and re-runs per client IP (`API_WRITE_LIMIT_PER_MIN`, default 20/min). Postgres,
  Redis and S3 in `docker-compose.yml` are bound to `127.0.0.1`.
- **Reports:** what each audience receives is decided on the server (`packages/report`). Logs,
  API traces, viva content and environment values never reach a shared link, and evidence shown
  to evaluators has passwords, tokens, hashes and keys masked.
- **Shared links:** 32 random bytes, only the hash stored, expiring and revocable. Unknown,
  expired and revoked links answer the same 404.
- **Exports:** CSV cells that a spreadsheet would run as formulas are neutralised. PDFs are printed
  with JavaScript off and all network blocked; diagrams are drawn in strict mode and sanitised.
- **Webhooks:** https on port 443 only, no redirects, signed with HMAC, secret encrypted at rest.
  Every resolved address must be public, checked again at connection time.

## Later

| When       | What                                                                                                      |
| ---------- | --------------------------------------------------------------------------------------------------------- |
| Deployment | The API may listen beyond `127.0.0.1` only behind TLS, with Google sign-in configured (the gate is met).  |
| Deployment | Managed Postgres/Redis/S3 with real credentials; Redis with a password (`requirepass`) and TLS.           |
| Deployment | Database, S3 and AI keys from a secret manager; KMS roles: the API may only encrypt, the worker decrypts. |
| Deployment | Run the worker on a host with gVisor only; no `SANDBOX_ALLOW_RUNC`.                                       |
| Deployment | Backups with a stated window, so deleted data leaves backups within it.                                   |
| Later      | Rate limit shared across API processes (Redis) and per user instead of per IP.                            |
| Later      | Email sign-in links for colleges without Google Workspace; Microsoft Entra ID over the same OIDC code.    |
| Counsel    | DPDP checklist in [dpdp.md](dpdp.md) signed off before real student data is used.                         |
