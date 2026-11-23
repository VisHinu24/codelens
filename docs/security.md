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
- **Evaluator `.env` values:** encrypted at rest and passed into the sandbox via stdin, never on a
  command line. `ENV_ENCRYPTION_KEY` is empty in `.env.example`, and the key that was once
  published there is refused.
- **Queue jobs:** evaluation and org ids are format-checked (they end up in folder paths and
  storage keys); a malformed job fails without retries.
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

| When            | What                                                                                                     |
| --------------- | -------------------------------------------------------------------------------------------------------- |
| Phase 15 (auth) | Login and per-org access checks on every route. Until then the API must not be exposed beyond localhost. |
| Phase 15 (auth) | Keep `/shared/*` and `/viva/*` as the only routes reachable without a login.                             |
| Phase 15        | Rate limit shared across API processes (Redis) and per user instead of per IP.                           |
| Deployment      | Managed Postgres/Redis/S3 with real credentials; Redis with a password (`requirepass`) and TLS.          |
| Deployment      | `ENV_ENCRYPTION_KEY` from a secret manager / KMS instead of `.env`.                                      |
| Deployment      | Run the worker on a host with gVisor only; no `SANDBOX_ALLOW_RUNC`.                                      |
| Worker          | Use the org from the evaluation's database row, not the one in the queue job.                            |
