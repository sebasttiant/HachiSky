# hachisky-web

Base infrastructure for the HachiSky web app: Next.js 16 + TypeScript 7 +
Drizzle ORM + PostgreSQL 18, fully Docker-first.

## Prerequisites

- Docker and the Compose plugin (`docker compose`).
- Port `3100` free on `127.0.0.1` (configurable, see below). Port `3000` is
  intentionally not published — it is used by another project on this host.

## Local secret

Create `apps/web/.env` (git-ignored) before starting the stack:

```bash
(umask 077; printf 'POSTGRES_PASSWORD=%s\nBETTER_AUTH_SECRET=%s\n' \
  "$(openssl rand -hex 24)" "$(openssl rand -base64 32)" > apps/web/.env)
```

`BETTER_AUTH_SECRET` (at least 32 characters) signs the session cookies. The
`web` service refuses to start without it: a preflight
(`src/auth/check-auth-env-cli.ts`) exits `1` and logs
`web: auth configuration error: ... missing or invalid keys: BETTER_AUTH_SECRET`
(key names only, never values), so `up --wait` fails instead of serving a
broken app. The test profile and `up db` do not need it. Changing the secret
invalidates every existing session.

Never commit this file and never print its contents. `.env.example` documents
the shape without a real value.

## Starting the stack (without losing data)

From the repository root:

```bash
docker compose -p hachisky --project-directory apps/web -f apps/web/compose.yaml up -d --wait db web
```

This starts Postgres (`db`), runs pending migrations once (`migrate`, exits
after success), creates the default administrator on a fresh installation
(`init-admin`, exits after success; see "Default administrator"), then starts
the app (`web`) on
`http://127.0.0.1:${HACHISKY_WEB_PORT:-3100}`.

To stop the stack **without deleting data**:

```bash
docker compose -p hachisky --project-directory apps/web -f apps/web/compose.yaml stop
# or, to remove containers but keep the named volume:
docker compose -p hachisky --project-directory apps/web -f apps/web/compose.yaml down
```

**Never run `down -v` or `docker volume rm` against this project** — that
destroys the `pgdata` volume and all stored data. Locally there is no
backup/restore tooling (see Limitations); the VPS deploy takes a verified
backup before migrations (see "Deploy to the VPS").

`scripts/verify-persistence.sh` automates a `down` + `up` cycle and asserts
that the database identity, the `app_instance.installed_at` timestamp, and
the applied-migrations count are unchanged afterwards. It resolves the
published web address with `docker compose port web 3000` instead of
assuming a port, so it works the same whether `HACHISKY_WEB_PORT` is set or
not.

## Health check

`GET /api/health` reports both database connectivity and migration status:

| Condition | HTTP | Body |
| --- | --- | --- |
| Database reachable, migrations applied | 200 | `{"status":"ok","database":"ok","migrations":N}` |
| Database unreachable | 503 | `{"status":"error","database":"unavailable"}` |
| Migration count query fails | 503 | `{"status":"error","database":"ok","migrations":"unavailable"}` |
| Zero migrations applied | 503 | `{"status":"error","database":"ok","migrations":"pending"}` |

No response body includes error text. Known limitation: a migration count
`>= 1` only proves the migrator ran and committed at least one migration; it
does not compare the count against the local Drizzle journal, so it cannot
prove every expected migration has been applied.

## Port configuration

Set `HACHISKY_WEB_PORT` (in `apps/web/.env` or the shell environment) to
change which host port on `127.0.0.1` the app is published on. Default:
`3100`.

## Public origin and app environment

Two optional variables (in `apps/web/.env` or the shell environment) let
the same stack serve an HTTPS hostname behind a reverse proxy or tunnel.
Unset or empty, the rendered compose configuration is unchanged.

| Variable | Feeds | Default |
| --- | --- | --- |
| `HACHISKY_PUBLIC_ORIGIN` | `BETTER_AUTH_URL` of `web`, `init-admin` and `bootstrap-admin` | `http://127.0.0.1:${HACHISKY_WEB_PORT:-3100}` |
| `HACHISKY_APP_ENV` | `APP_ENV` of `migrate`, `web`, `init-admin` and `bootstrap-admin` | `development` |

- `HACHISKY_PUBLIC_ORIGIN` must be an origin only (scheme, host and optional
  port; no path, query or credentials). It is the single origin Better Auth
  trusts, so the browser must open exactly that origin.
- `HACHISKY_APP_ENV=production` requires an `https` origin. With an `http`
  origin, or with `HACHISKY_PUBLIC_ORIGIN` unset, `init-admin` exits 1
  (`configuration_error`) and the `web` preflight exits 1 naming
  `BETTER_AUTH_URL`, never its value.
- The `test` profile always keeps `APP_ENV=test` and never receives the
  public origin.
- Behind a TLS-terminating proxy the app still receives plain HTTP: cookies
  (`__Secure-` prefix, `Secure`) and the origin check follow the configured
  `https` origin, not the internal request scheme (see "Auth cookies").

## Tunnel mode (VPS production)

On the VPS the stack runs behind a remotely managed Cloudflare Tunnel with
**no published host port**. Apply the overlay on top of the base file:

```bash
docker compose -p hachisky --project-directory apps/web \
  -f apps/web/compose.yaml -f apps/web/compose.tunnel.yaml up -d --wait
```

Requires Compose >= 2.24.4 (`ports: !reset []`).

```text
Cloudflare edge ──(outbound tunnel)── cloudflared ──edge──► caddy:8080 ──app-net──► web:3000 ──► db
```

- `web` loses its `127.0.0.1:${HACHISKY_WEB_PORT}:3000` mapping; `db`
  never had one. Nothing listens on the host.
- `cloudflared` (`cloudflare/cloudflared`, pinned by tag and digest) runs
  `tunnel --no-autoupdate run` from a token only: no `config.yml`, no
  credentials file. Read-only root filesystem, all capabilities dropped,
  `no-new-privileges`, uid 65532, `restart: unless-stopped`. It is on the
  internal `edge` network (shared with caddy only) and on `tunnel-egress`
  (its only way out); it cannot resolve or reach `web` or `db`. Its health
  check is `cloudflared tunnel ready` against metrics bound to the
  container's loopback.
- `caddy` (official image, pinned by tag and digest; `Caddyfile` mounted
  read-only) serves plain HTTP on `:8080`, with the same hardening (uid
  65532, read-only, no capabilities). It forwards everything, including
  `/api/health`, to `web:3000` with:
  - `Host` and `X-Forwarded-Host` set to the host of
    `HACHISKY_PUBLIC_ORIGIN`, and `X-Forwarded-Proto: https`;
  - `X-Forwarded-For` **overwritten** with one address: `Cf-Connecting-Ip`
    when the peer is a private-range proxy (cloudflared), otherwise the
    peer address. Client-supplied values are never appended;
  - `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`,
    `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors
    'none'`, `Referrer-Policy: strict-origin-when-cross-origin`; `Server`
    and `X-Powered-By` removed;
  - a 2 MB request body limit (413 above it), above the app's largest
    upload (1 MiB image plus envelope), which keeps its own 413.
  A `HACHISKY_PUBLIC_ORIGIN` that is not exactly `https://<host>` makes
  caddy answer 503, so its health check fails and cloudflared never starts.

Keys (in an explicit `production.env` on the VPS, mode 600; never commit
values or rely on an ambient `.env`):

| Key | Tunnel mode |
| --- | --- |
| `POSTGRES_PASSWORD` | Required (as in the base stack). |
| `BETTER_AUTH_SECRET` | Required by `web` and `init-admin` preflights. |
| `HACHISKY_PUBLIC_ORIGIN` | Required: `https://<subdomain>.ilasesorias.com`. Rendering fails naming it when unset. |
| `CLOUDFLARE_TUNNEL_TOKEN` | Required: the tunnel's connector token. Rendering fails naming it when unset. |
| `HACHISKY_APP_ENV` | Optional; defaults to `production` in tunnel mode. |

Cloudflare dashboard (Zero Trust → Networks → Tunnels → the tunnel →
Public hostnames): add the public hostname (the host of
`HACHISKY_PUBLIC_ORIGIN`) with service type `HTTP` and URL `caddy:8080`.
No other hostname or service is needed; there is no Cloudflare Access
policy, HachiSky's own login is the only gate.

Before `up`, refuse any published port:

```bash
apps/web/scripts/assert-no-published-ports.sh -p hachisky --project-directory apps/web \
  -f apps/web/compose.yaml -f apps/web/compose.tunnel.yaml
```

It renders the merged configuration of every profile as JSON and exits `0`
when nothing publishes a port, `1` naming each service that publishes ports
or uses the host network, `2` when rendering fails (Compose names the
missing variable). It prints service names only, never configuration
values. With no arguments it checks the tunnel pair next to it.

The local stack (`-f compose.yaml` alone) is unchanged and still publishes
`127.0.0.1:${HACHISKY_WEB_PORT:-3100}`.

### Prepare the VPS checkout (no services started)

From the repository root, create the explicit environment file. The setup
script generates the database and auth secrets without printing them, writes
mode `0600`, and leaves the Cloudflare and optional GitHub tokens blank:

```bash
apps/web/scripts/deploy/setup-env.sh \
  --output apps/web/production.env \
  --origin https://hachisky.ilasesorias.com
```

Edit only the blank token keys, then run the read-only preflight:

```bash
apps/web/scripts/deploy/preflight.sh \
  --env-file apps/web/production.env \
  --repo-root "$PWD"
```

Preflight requires Linux, Docker Compose 2.24.4+, at least 8 GiB free disk
and 2 GiB RAM, a clean `main` equal to `origin/main`, an HTTPS subdomain of
`ilasesorias.com`, and the existing Compose volume identity
`hachisky_pgdata`. It renders the tunnel configuration, runs the zero-port
guard, and refuses a volume used by another Compose project. It does not
build, pull, start, migrate, or print secret values. Keep the VPS firewall
closed except for SSH; Cloudflare Tunnel uses an outbound connection.

The safe key-only example is `production.env.example`. Production changes
continue through pull requests and required CI; do not edit the checkout
live on the VPS.

### Deploy to the VPS

```bash
apps/web/scripts/deploy/deploy.sh \
  --env-file apps/web/production.env \
  --repo-root "$PWD"
```

The deploy requires the `Verify on Node 26 (Docker)` check to be green for
the exact `origin/main` commit before it fast-forwards the checkout, runs
the preflight, and refuses to build with less than 8 GiB free for Docker or
without `docker buildx`. Those refusals leave the checkout fast-forwarded
but change no image, service, volume or database. It builds
`hachisky-web:sha-<commit>` on the VPS in an ephemeral Buildx builder that
it removes after the build and on every exit (or reuses an existing image
for the commit), stops serving,
takes and verifies a `pg_dump` backup when the database has tables (an empty
database is a first run with nothing to back up), migrates, runs
`init-admin`, starts the tunnel stack with `--wait` (cloudflared's
healthcheck proves the current tunnel connection), and smoke-checks internal
and public health, security headers and the zero-port guard. Every run past the build
writes a receipt to `apps/web/deploy-receipts/`. On failure it restores the
previous image only when the applied-migration count did not change;
otherwise serving stays stopped for a manual restore. After success it keeps
the newest 3 commit images (plus the running and rollback images), 7 backups
and 30 receipts, and never prunes globally or removes data volumes. Details,
rollback and restore commands: `docs/deployment/vps-cloudflare-tunnel.md`.

## Running tests

Tests run only inside the disposable `test` profile, against a disposable,
non-persistent `db-test` service (tmpfs-backed, no volume, isolated
`test-net` network):

```bash
docker compose -p hachisky --project-directory apps/web -f apps/web/compose.yaml --profile test build
docker compose -p hachisky --project-directory apps/web -f apps/web/compose.yaml --profile test run --rm test
```

To also typecheck and lint in the same container:

```bash
docker compose -p hachisky --project-directory apps/web -f apps/web/compose.yaml --profile test run --rm test \
  sh -c 'pnpm typecheck && pnpm lint && pnpm test && pnpm build'
```

### Test runner notes

- `pnpm test` runs `node --test` **without** `--conditions=react-server`.
  That condition was removed because it makes `react-dom/server` throw and
  hides client hooks such as `useState`, which prevented rendering real
  components in tests. No source module depends on the `react-server`
  export condition or on `server-only`, and the whole suite passes without
  it. The suite keeps covering the database layer (connection, migrations,
  health, pool limits), pure formatting and navigation logic, and renders
  `WorkdayPreview` to static markup to assert it cannot submit.
- `src/work/WorkdayPreview.test.ts` registers an in-process loader that
  compiles `.tsx` with the SWC build bundled inside Next
  (`next/dist/build/swc`, a Next.js internal, not a public API) and stubs
  CSS Modules. No extra dependency is installed, but a Next.js upgrade may
  move or change that internal and break the test. `next` is pinned to an
  exact version in `package.json`; when upgrading it, run the suite and fix
  the loader (or replace it with a public transform) before merging.

Clean up the disposable test database afterwards:

```bash
docker compose -p hachisky --project-directory apps/web -f apps/web/compose.yaml --profile test stop db-test
docker compose -p hachisky --project-directory apps/web -f apps/web/compose.yaml --profile test rm -f db-test
```

## Database migrations

Migrations are generated with Drizzle Kit and applied by
`src/db/migrate.ts`. To generate a new migration after changing
`src/db/schema/`, run `pnpm db:generate` inside a container that has
dependencies installed (never on the host). Migrations are applied
automatically by the `migrate` service on stack startup, or manually with
`pnpm db:migrate`. The migrator uses its own single-connection pool
without the request pool's 4 s `query_timeout`/`statement_timeout` (only the
2 s connect timeout is kept), so slow migrations such as index builds are
not cancelled.

On success, the migrator logs only `migrations before=N after=M`. On
failure, it logs `Migration failed (code=<SQLSTATE>)` (or `code=unknown`
when no 5-character alphanumeric SQLSTATE is available) — never the raw
error message, which can embed table names, column names, or literal
values.

## Default administrator

Every fresh installation starts with the administrator
**`admin@ilasesorias.com`** (name and job title "Administrador"). It is
created at startup by the one-shot `init-admin` service, which runs after
`migrate` and before `web` (`web` does not start unless it succeeds).

On the first start:

1. `init-admin` generates a random 32-character password (no `0`, `O`, `1`,
   `l`, `I`) with `node:crypto`.
2. It writes the password to a temporary file in `apps/web/secrets/` (file
   `0600`, directory `0700`) **before** the account exists, creates the
   admin through the same locked bootstrap as the CLI below, marks it
   must-change-password, and renames the file to
   `apps/web/secrets/initial-admin-password`.
3. It prints one line, never the password:
   `default-admin: created; password in secrets/initial-admin-password`.

Read the password from the host (from the repository root):

```bash
cat apps/web/secrets/initial-admin-password
```

Sign in at `http://127.0.0.1:3100` with that email and password. The app
then requires a new password before anything else (the same forced change as
a user created from Configuración → Usuarios). After changing it, delete the
file: `rm apps/web/secrets/initial-admin-password`.

The directory is git-ignored and excluded from the Docker build context. It
is a bind mount (`./secrets:/run/hachisky-secrets:Z`; `:Z` gives it a
private SELinux label). The container runs as `node` (uid 1000), so the
host directory must be writable by uid 1000. If Docker would create it as
root, create it yourself first: `mkdir -m 700 apps/web/secrets`.

**Idempotent.** If the installation already has a bootstrap record or any
administrator, `init-admin` prints `default-admin: already initialized`,
exits `0` and changes nothing: no file, no password reset. Existing
installations keep their administrators. One exception: if
`admin@ilasesorias.com` exists as an admin and has no `user_security` row,
the next start inserts `must_change_password = true` and prints
`default-admin: repaired the missing forced password change`. It does not
reset the password or rewrite the file. The following start is a no-op.

| Exit | Meaning |
|------|---------|
| 0 | Created, already initialized (nothing done), or the missing forced-change row was repaired |
| 1 | Configuration error (database or auth environment, e.g. empty `BETTER_AUTH_SECRET`), unusable secrets directory, or an error before anything was written |
| 3 | `password_file_exists`: `initial-admin-password` exists but the database is not initialized (for example it was recreated). Nothing is done; the file is never overwritten. Move or delete it, then start again |
| 4 | Inconsistent: the bootstrap stopped part-way (reasons as in "Admin bootstrap"). The final file is not written. If an account may already use the generated password, the temporary file `initial-admin-password.<random>.tmp` is kept (`0600`) as the only copy; otherwise it is removed. Users are not deleted and passwords are not reset. A missing forced-change row for the default admin is repaired on the next start (exit 0). Otherwise follow "Manual recovery procedure" |

The stdin CLI below remains for manual bootstraps (for example an install
started before this step existed, or a different first administrator).

## Admin bootstrap

HachiSky has no public sign-up. The first administrator is created once by a
one-shot CLI that runs Better Auth's own `createUser` server-side (the HTTP
admin endpoints are not exposed, see "Signing in"). Roles are only `admin`
and `staff`.

### Running it

1. Make sure `apps/web/.env` has a `BETTER_AUTH_SECRET` (see "Local
   secret"; never print it). Without it the CLI exits `1`. If your `.env`
   predates it, append one:

   ```bash
   (umask 077; printf 'BETTER_AUTH_SECRET=%s\n' "$(openssl rand -base64 32)" >> apps/web/.env)
   ```

2. Start the database and run the CLI through the `ops` profile. The password
   is read from **stdin only**; it is rejected as an argument and ignored as an
   environment variable. Email, full name and job title are arguments (all
   required):

   ```bash
   read -rs -p 'Admin password: ' ADMIN_PASSWORD; echo
   printf '%s' "$ADMIN_PASSWORD" | docker compose -p hachisky --project-directory apps/web \
     -f apps/web/compose.yaml --profile ops run --rm -T bootstrap-admin \
     --email owner@example.test --name "Full Name" --job-title "Agency owner"
   unset ADMIN_PASSWORD
   ```

   The password must be 8 to 128 characters. One trailing line ending is
   stripped. The service waits for a healthy database and applied migrations.
   Output is a single status line (for example `bootstrap-admin: created`);
   it never contains the password, SQL or an error message.

### Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Admin created and bootstrap record committed |
| 2 | Bootstrap record already exists (checked first, even if that admin is banned); nothing done |
| 4 | Inconsistent state; manual intervention required; nothing is deleted or repaired |
| 1 | Usage or configuration error (bad arguments, weak password, missing or invalid environment, database unreachable before any write) |

Exit `4` covers: an admin exists without a bootstrap record (never adopted, even
if complete), a user already holds the target email, `createUser` failed, the
postcondition failed (not exactly one admin, or not exactly one credential
account for it), or the lock connection was lost.

### How it works and what it does NOT guarantee

Steps: (1) open a dedicated connection, `BEGIN`, take a transaction-scoped
advisory lock; (2) refuse with `2` if `admin_bootstrap` has a row; (3) refuse
with `4` if any admin exists or the target email is taken; (4) call
`auth.api.createUser` with role `admin` and the job title; (5) verify exactly
one admin, the created one, with exactly one credential account; (6) insert the
`admin_bootstrap` row and `COMMIT` on the lock connection.

- **No atomicity.** Step 4 runs on pool connections, outside the lock
  transaction. The user row, the credential account and the bootstrap record
  are three separate commits. Better Auth itself creates the user and then the
  credential account in two writes.
- **No exclusion after lock loss.** The lock is held by the connection. If that
  connection dies, the lock is released and another run can proceed. The
  interrupted run then exits `4` either way: the lock-loss check fires first
  when the loss was noticed, otherwise the postcondition sees two admins. Any
  admin the other run already created persists (covered by a test).
- Nothing is ever deleted or repaired automatically. `--recover` is **not
  implemented**.

### What each fault leaves persisted

| Fault | Exit | `user` | credential `account` | `admin_bootstrap` | Next run |
| --- | --- | --- | --- | --- | --- |
| Interruption between the user and its credential account | 4 | admin row exists | missing | none | 4 (admin without record) |
| Interruption after complete creation, before the record | 4 | complete admin | present | none | 4 (admin without record) |
| Lock connection lost before the record | 4 | complete admin | present | none | 4 |
| Lock lost before creation while another run finishes | 4 for the stale run, 0 for the other | two admins | two | one (the other run's) | 2 |
| Record already exists | 2 | unchanged | unchanged | unchanged | 2 |

### Manual recovery procedure (documented only)

Do this with the owner; there is no tool for it. Never run destructive SQL
against the persistent `hachisky` database without a decision and a copy of
what you are about to change (there is no backup tooling yet).

1. Stop and read the exit status. Do not re-run the CLI hoping it fixes itself.
2. Inspect the state with **read-only** SQL:

   ```bash
   docker compose -p hachisky --project-directory apps/web -f apps/web/compose.yaml exec db \
     psql -U hachisky -d hachisky -c \
     "select id, email, role, banned, created_at from \"user\" order by created_at;" -c \
     "select user_id, provider_id, account_id from account order by created_at;" -c \
     "select * from admin_bootstrap;"
   ```

3. Decide with the owner which case applies. A partial admin (no credential
   account), a banned admin, or a second admin **still blocks the CLI** (exit
   `4`, "admin without record"), because the CLI counts every user with the
   `admin` role. Nothing here is automatic and no tool changes these rows.
   - **Complete single admin, no record** (for example after an interruption
     before the record): the owner may record it with
     `scripts/record-bootstrap-admin.sql`. It runs in one transaction, takes
     the same advisory lock key as the CLI, and inserts the
     `admin_bootstrap` row only when the given user id has the `admin` role,
     is not banned, is the only admin, has exactly one `credential` account and
     no record exists. If the insert does not affect exactly one row it raises an error
     and nothing is written.

     ```bash
     docker compose -p hachisky --project-directory apps/web \
       -f apps/web/compose.yaml exec -T db \
       psql -U hachisky -d hachisky -v ON_ERROR_STOP=1 -v admin_id='<user id>' -f - \
       < apps/web/scripts/record-bootstrap-admin.sql
     ```

     Afterwards the CLI exits `2`. Running it a second time fails (a record
     already exists) and changes nothing. A banned sole admin is refused too:
     decide with the owner whether to unban it by hand first.
   - **Two admins, or an admin that is not legitimate:** the owner decides
     which one is legitimate and must demote or remove the other **by hand,
     only with owner approval**. Demoting keeps the row and its history:

     ```sql
     -- run in a transaction; check that exactly 1 row is updated, else ROLLBACK
     BEGIN;
     UPDATE "user" SET role = 'staff' WHERE id = '<user id>' AND role = 'admin';
     -- expect: UPDATE 1
     COMMIT;
     ```

     Removing a partial user is a hand-written `DELETE` reviewed by the owner
     first (copy the rows out beforehand; there is no backup tooling).
   - **Admin without a credential account:** there is no tool to add one.
     Either the owner approves removing the partial user (see above) and
     bootstraps again, or demotes it as above.
4. **Delete protection.** `admin_bootstrap.admin_user_id` is
   `ON DELETE RESTRICT`. While the record exists, deleting the bootstrap admin
   fails with SQLSTATE `23001` (`update or delete on table "user" violates
   RESTRICT setting of foreign key constraint
   "admin_bootstrap_admin_user_id_user_id_fk" on table "admin_bootstrap"`).
   That is intended: demote the account (`role = 'staff'`) or ban it
   instead of deleting it. Removing the record itself is a separate,
   owner-approved manual step.
5. The state is consistent when there is one legitimate admin, one credential
   account and one record. Bootstrapping from scratch needs an explicit
   owner-approved manual cleanup of the partial rows first.

`--recover` is **not implemented**; this procedure is documentation only.

## Auth cookies

Cookie behavior is derived from the protocol of `BETTER_AUTH_URL` (`https`
means secure cookies, `http` means not) and set explicitly, never left to
library defaults. `APP_ENV` only adds a guard: `loadAuthEnv` rejects
`production` with an `http` URL.

| Attribute | HTTPS URL (production) | HTTP URL (development / test) |
| --- | --- | --- |
| Session cookie name | `__Secure-better-auth.session_token` | `better-auth.session_token` |
| `useSecureCookies` | `true` | `false` |
| `Secure` | yes | no |
| `HttpOnly` | yes | yes |
| `SameSite` | `Lax` | `Lax` |
| `Path` | `/` | `/` |
| `Domain` | none (host-only) | none (host-only) |
| Cross-subdomain cookies | disabled | disabled |
| Custom `cookiePrefix` | none | none |
| Session cookie cache | disabled (revocation and bans apply on the next request) | disabled |

`BETTER_AUTH_URL` must be an origin (no path, query or credentials) and
`BETTER_AUTH_SECRET` at least 32 characters. Both are read only by the
auth-aware processes (`web` and `bootstrap-admin`).

## Signing in

### Local flow

1. Create `apps/web/.env` with `POSTGRES_PASSWORD` and `BETTER_AUTH_SECRET`
   (see "Local secret").
2. Start the stack (see "Starting the stack"). The `web` service receives
   `BETTER_AUTH_URL=http://127.0.0.1:${HACHISKY_WEB_PORT:-3100}` unless
   `HACHISKY_PUBLIC_ORIGIN` is set (see "Public origin and app environment").
3. On a fresh installation, sign in as `admin@ilasesorias.com` with the
   password from `apps/web/secrets/initial-admin-password` (see "Default
   administrator"). Otherwise use the administrator created earlier.
4. Open **`http://127.0.0.1:3100`** (not `localhost`). Better Auth trusts
   only the `BETTER_AUTH_URL` origin for cookie-bearing requests; from
   `http://localhost:3100` the browser sends `Origin: http://localhost:3100`
   and sign-out (and any POST that carries the session cookie) is rejected
   with `403`.

### Exposed auth endpoints

`app/api/auth/[...all]/route.ts` mounts Better Auth behind an allowlist
(`src/auth/http.ts`). Only these exact method + path pairs reach it:

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/auth/sign-in/email` | Sign in with email and password |
| `POST` | `/api/auth/sign-out` | Delete the session row and clear the cookie |
| `GET` | `/api/auth/get-session` | Read the current session |

Everything else, including `sign-up/email`, password reset, account linking
and every `/admin/*` endpoint, answers `404` before Better Auth sees the
request (public sign-up is also disabled in the config). Server code keeps
using `auth.api.*` directly (the bootstrap CLI does). An allowlist is used
instead of Better Auth's `disabledPaths` so an endpoint added by an upgrade
or a plugin stays unreachable until it is listed on purpose.

### Sessions

- Lifetime 7 days (`session.expiresIn`), sliding: once a session is more than
  one day old (`session.updateAge`), the next authenticated request moves its
  expiry back to 7 days and re-sends the cookie (`Max-Age=604800`).
- The session cookie cache stays disabled, so a sign-out, a revoked session
  or a ban takes effect on the next request.
- Sign-out deletes the session row in the database and clears the cookie.

### Rate limiting

Better Auth's limiter runs inside the HTTP handler (not for server-side
`auth.api.*` calls). It is enabled explicitly (its default depends on
`NODE_ENV`), with in-memory storage:

| Rule | Window | Max requests per client IP |
| --- | --- | --- |
| `POST /api/auth/sign-in/email` (every attempt, successful or not) | 300 s | 10 |
| Any other auth endpoint | 60 s | 100 |

Over the limit the handler answers `429` with an `X-Retry-After` header (in
seconds).

- **Storage:** memory, per process. Correct for the single `web` container;
  counters reset when the container restarts and would not be shared if the
  app were scaled to several instances (then use Better Auth's `database` or
  secondary storage).
- **Client IP:** read from `X-Forwarded-For` only. With no reverse proxy in
  front, `next start` sets that header from the TCP peer address only when
  the client did not send one. From the host, every browser reaches the
  container through the Docker bridge gateway, so all local clients share
  one bucket.
- **Known limitation (no trusted proxy yet):** a client can send its own
  `X-Forwarded-For` value and get a fresh bucket per value, bypassing the
  per-IP limit. A header with several addresses is not trusted; Better Auth
  then uses one shared bucket for all such requests. Fix when a reverse proxy
  is added: have it overwrite `X-Forwarded-For` and configure
  `advanced.ipAddress.trustedProxies`.

## Deployment conditions

Recorded conditions, not implemented yet. Meet them before exposing the app
publicly:

1. **Trusted proxy boundary.** The sign-in rate limit keys on
   `X-Forwarded-For` (see "Rate limiting"), which a client can set itself.
   A reverse proxy that overwrites that header must sit in front of the app
   before it is reachable from the internet. Tunnel mode (see "Tunnel
   mode") provides it: caddy overwrites the header with one address, and
   `web` publishes no port that could bypass caddy.
2. **Health check scope.** `GET /api/health` answers `200` for any positive
   migration count (see "Health check"). It does not certify that the schema
   is up to date; a deploy must check the migrator's own result.

## Limitations

- No local backup/restore tooling — `pgdata` is a plain Docker volume with
  no automated snapshotting. The VPS deploy backs up only before migrations;
  there is no scheduled backup or off-host copy yet.
- The production `runtime` image keeps devDependencies and the full source
  tree instead of a slimmed, production-only install, to keep this
  infrastructure delivery simple. Revisit before a real production deploy.
- Only the `amd64` architecture has been validated for the pinned base
  images.
