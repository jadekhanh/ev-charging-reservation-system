# Operations guide

Setup, configuration, migration safeguards, legacy-data reviews, first-administrator procedure, container release and test procedures.
Design and security details are in [engineering-design.md](engineering-design.md); the temporary AWS deployment is in
[cloud-deployment.md](cloud-deployment.md) and its operator runbook in [../deploy/aws-temp/RUNBOOK_DEPLOY.md](../deploy/aws-temp/RUNBOOK_DEPLOY.md).

Contents: [Local setup](#local-setup) · [Running the tests](#running-the-tests) · [Production configuration and process lifecycle](#production-configuration-and-process-lifecycle) ·
[Observability and edge hygiene](#observability-and-edge-hygiene) · [Migrations and legacy data](#migrations-and-legacy-data) ·
[Legacy data reviews](#legacy-data-reviews) · [First administrator](#first-administrator) · [Container release](#container-release)

## Local setup

### Create `.env.local` in the project root
Do not name it `.env`: Prisma auto-loads `.env`, which would leak development values into tests (the test suite refuses to run while it exists). `.env.local` is loaded only when `NODE_ENV=development`; production must inject its variables.

```
PORT=5000
DATABASE_URL="postgresql://postgres:password@localhost:5432/ev_charging_db"
REDIS_URL="redis://localhost:6379"
JWT_SECRET=""  # required: generate your own, see "JWT secret"
NODE_ENV="development"
PAYMENT_PROVIDER="mock"
NO_SHOW_GRACE_MINUTES=15
CHECK_IN_EARLY_MINUTES=15
NO_SHOW_PROCESS_INTERVAL_MINUTES=5
PAYMENT_RECOVERY_INTERVAL_SECONDS=60
PAYMENT_RECOVERY_BATCH_SIZE=20

# Optional Stripe integration
# STRIPE_SECRET_KEY="sk_test_..."
```

`PAYMENT_PROVIDER="stripe"` selects the Stripe client, which is **not production-ready**: it does not collect a payment method, so charges cannot succeed, and production configuration refuses it. Use `mock` (the default).

### JWT secret
The current runtime configuration contains no JWT secret and has no default (`.env.test` holds a synthetic, test-only value). Generate a different secret for each environment with `openssl rand -hex 32`.

- **Local Node server:** set `JWT_SECRET` in `.env.local`.
- **Docker Compose:** `docker-compose.yml` requires `JWT_SECRET` and takes it from the shell or `--env-file .env.local` (the shell wins).
- **Production:** inject it from your platform's secret manager. Never put it in the repository or the image.
- **Rotation:** replace the value everywhere it is used, then restart (for Compose, `up -d` recreates the app container). All existing tokens stop working, so users must log in again.
- **Git history:** earlier commits contain literal JWT secret values. Removing them from current files does not remove them from history, so treat them as public: never reuse them, and rotate any environment that used one.

### Install dependencies
```
npm install
```

### Start infrastructure (terminal 1)
```
docker compose --env-file .env.local up -d postgres redis
```

This starts only PostgreSQL and Redis, so the Dockerized backend does not run alongside `npm run dev`. Running `up -d` with no service names starts the full stack, including the backend container on host port 5001.

To stop containers:

```
docker compose --env-file .env.local down
```

Compose interpolates the whole file before running a command, so `JWT_SECRET` is required even to start only the databases or to tear down.

### Set up the database and run the server (terminal 2)
```
npx prisma generate
npm run db:migrate
ALLOW_DEV_SEED=1 npm run db:seed
npm run dev
```

The local server (`npm run dev`) listens on `PORT` (5000 in the example above). When the application runs inside Docker Compose, the container's port 5000 is published on host port **5001**.
The seed wipes all tables and its users cannot log in (see [engineering-design.md](engineering-design.md#data-model)).

## Running the tests
Tests are destructive, so they run against their own disposable PostgreSQL (`127.0.0.1:55432`) and Redis (`127.0.0.1:56379`), never the development services above. Settings come from the committed `.env.test` (synthetic values only). Requires Docker, and no `.env` or `prisma/.env` file may exist.

```
npm run test:infra:up     # start the test containers and wait until healthy
npm test                  # guard tests, then integration tests (applies migrations to the test database)
npm run test:infra:down   # remove the test containers and network; test data is discarded
```

`npm run test:guard` runs only the guard tests and needs no containers. Do not run two integration test processes at once: they share one database and Redis. The migration step has no timeout, so interrupt it with `Ctrl + C` if it hangs.

To stop backend:

```
Ctrl + C
```

### Test evidence: what is recorded and how it was established
Counts come from different sources; do not treat them as one number.

| Suite | Count | Basis |
|---|---|---|
| Guard (unit) tests, no containers | 28 suites, **521 passed** | **Independently read** from the CI logs of runs [49954728326](https://github.com/jadekhanh/ev-charging-reservation-system/actions/runs/49954728326) (commit `3eb7554`) and [49999565170](https://github.com/jadekhanh/ev-charging-reservation-system/actions/runs/49999565170) (commit `4a44744`), both on native linux/amd64 |
| Integration tests (isolated PostgreSQL and Redis) | 23 suites; **385 passed** | **Historical developer report** from local runs. No log was kept in the repository or in CI, so this count is not independently verified here |
| Test declarations (static) | 306 `it`/`test` calls in 23 integration files; 249 in 28 guard files | Counted from source on 2026-12-18. Parameterized `.each` tables expand at runtime, so these are declarations, not executed totals |
| Offline deployment checks (mocked) | 257 = 101 + 114 + 42 | Recorded when the deployment tooling was built. The 42-check static suite was re-run on 2026-12-18 during documentation review (42 passed); the other two were not re-run |
| Live production smoke test on AWS (synthetic data, mock payments) | 39 of 39 passed | Observed 2026-12-17; see [cloud-deployment.md](cloud-deployment.md) |

CI runs only the guard suite. No source, test, migration, Dockerfile or dependency change has been made since the CI-verified commit `4a44744`; the integration suites were not re-run for this documentation work.

Coverage areas of the test suites:

- Authentication flows: registration, login, duplicate users, invalid credentials, and protected `/me` route
- Role-based authorization for admin and customer routes
- Station CRUD operations and request validation
- Reservation workflows: hold, confirm, view, cancel, and admin delete
- Ownership checks to prevent customers from accessing or canceling other users' reservations
- Redis-backed reservation hold conflict prevention
- Concurrency tests for simultaneous booking attempts on the same charger/time slot
- Availability tests for available chargers, available stations, nearby geo search, time-slot generation, overlapping reservations, Redis holds, connector/power-level filters, invalid query parameters, and unauthenticated requests
- Charging session lifecycle tests: check-in, check-out, no-shows, ownership checks, and active-session cancellation blocking
- Billing tests: pricing rule creation, cost estimation, payment on check-out, admin refunds, refund claims, recovery, review and database protections, and payment claims, leases, idempotency, scheduled recovery and admin retry/resolve (fake provider, fake Stripe client and the process-local mock only; no network)
- Notification tests: list, mark as read, ownership checks, and event-triggered notifications

## Production configuration and process lifecycle
**Startup validation.** With `NODE_ENV=production` the process refuses to start (listing variable names and rules, never values) unless: `JWT_SECRET` is at least 32 characters with 12 distinct characters, is not a placeholder and does not match the fingerprint list of known-leaked secrets (`src/config/compromisedSecrets.ts`, SHA-256 digests only); `DATABASE_URL`/`REDIS_URL` are well-formed, include the required parts and are not the isolated test targets; `PAYMENT_PROVIDER=mock` is set explicitly and `STRIPE_SECRET_KEY` is unset (real Stripe is not production-ready); scheduler and shutdown settings are within bounds. These checks reject weak and known values only. They cannot prove a secret is strong: generate it randomly (`openssl rand -base64 48`) and keep it in the platform's secret store. `NODE_ENV` must be set for `npm start`.

**Probes.** `GET /healthz` is liveness (no dependency work, 200 in every state). `GET /readyz` is 200 only while the instance is ready and PostgreSQL (`SELECT 1`) and Redis (`PING`) each answer within `READINESS_TIMEOUT_MS`; otherwise 503 (also while starting and draining). Each dependency has at most one outstanding probe operation, which is released only when that operation settles. All other routes answer 503 while starting or draining.

**Shutdown.** SIGTERM/SIGINT mark the instance unready, stop both schedulers (a running tick is awaited), drain HTTP, then close Redis and Prisma and exit 0. A second signal is ignored. After `SHUTDOWN_TIMEOUT_MS` (keep it below the platform's termination grace period) connections are cut and the exit code is 1; abandoned charge/refund attempts are covered by the claim lease and idempotency keys. Fatal errors (`uncaughtException`, `unhandledRejection`, startup failure) run the same shutdown with exit code 1.

**Proxy and rate limits.** `TRUST_PROXY` is off by default and accepts only a hop count (1-10), never `true`, `*`, lists or CIDRs. A hop count is safe only on a controlled network path: every request must pass through exactly that many trusted proxies, and they must overwrite or sanitize `X-Forwarded-For`. If the app is directly reachable, or a proxy appends to a client-supplied header, clients can choose their own rate-limit key; leave it unset in that case. Login (failed attempts, 10 per 15 min per IP) and registration (10 per hour per IP) have stricter limits (`AUTH_LOGIN_LIMIT`, `AUTH_REGISTER_LIMIT`). Limiter state is in memory: it is per instance, so with N instances the effective limit is N times higher and resets on restart. Schedulers may run on every instance; the row-level claims and locks keep that correct.

**Timeouts and pools.** `REQUEST_TIMEOUT_MS`, `HEADERS_TIMEOUT_MS`, `KEEP_ALIVE_TIMEOUT_MS` bound HTTP connections (request timeout covers receiving the request, not handler time). Redis uses a 5s connect timeout, capped reconnect backoff and no offline queue. Size the Prisma pool through the database URL (`connection_limit`, `pool_timeout`, `connect_timeout`) to fit the managed database's connection limit.

## Observability and edge hygiene
**Request IDs.** Every response carries `X-Request-Id`, a fresh server-generated UUID. A client-sent `X-Request-Id` is never read, echoed or logged. Error response bodies are unchanged; use the header to find the log lines.

**Logs.** One JSON object per line (`ts`, `level`, `event`, plus a few fields) on stdout, errors on stderr. The logger accepts only known event names and a closed set of fields whose values are checked at runtime (method, route template, status, duration, request ID, a known error class name, a known error code, a verified `src/…:line` location, controlled reasons and labels). There is no field for messages, headers, cookies, bodies, queries, URLs, IPs or user data, and error messages are never logged, because they can quote arguments and connection strings. Each request logs one `request` line (or `request_aborted` if the connection closed first) with the route as a template such as `/api/reservations/:id`, or `unmatched`; health probes are not logged and access logs are on unless `ACCESS_LOG=false`, and off under `NODE_ENV=test` unless `ACCESS_LOG=true` (targeted tests opt in). Mock emails log only that one was handled, never recipient, subject or body. Constant-message logs inside the billing, reservation and session services are still plain text (safe, not yet structured).

**CORS.** `CORS_ORIGINS` is a comma-separated list of exact canonical origins (`https://host[:port]`, lowercase, no path, query or default port; production requires https; at most 20). Production with no list allows no cross-origin browser access. Outside production, `http(s)://localhost` and `127.0.0.1` on any port are also allowed. Credentials are never enabled, `Origin: null` never matches, and `Vary: Origin` is sent on every response. Preflights answer 204 before the rate limiter. Requests refused by the lifecycle gate (starting or draining) happen before CORS and may lack CORS headers; that only affects browsers told to retry later.

**Swagger.** `/api-docs` is on in development and test, off in production unless `ENABLE_SWAGGER=true` (which logs a startup warning). When off, the module is not even loaded.

**Body limit.** JSON bodies are limited to 100 kb. Larger bodies get `413 Request body too large`, malformed JSON `400 Invalid JSON`, unsupported encodings `415`; none echo the body. These were `500` before. Unknown routes answer a fixed `Route not found` (no path or query). The rate limiter now runs before the body is read.

## Migrations and legacy data

General rules: run the matching read-only `scripts/preflight-*.sql` against the intended database before migrating existing data; never auto-repair rows;
stop every old application instance before applying a migration that its code cannot read; Prisma migrations are forward-only, so rolling back an image is
safe only against a schema that image supports (otherwise restore the backup taken before the migration, which the project never automates).
When a migration fails it is recorded as failed (`P3009`): confirm what it left behind, fix the cause, run `prisma migrate resolve --rolled-back <name>`, then migrate again.

### One active session per charger (`20261214000000_add_one_active_session_per_charger`)
**Before migrating existing data** (`20261214000000_add_one_active_session_per_charger`), run the read-only `scripts/preflight-active-sessions.sql` with `psql`. Its first query must return no rows; resolve any by hand. Apply the migration before starting the new version. If it fails (Prisma may report only `current transaction is aborted`), confirm the index does not exist, fix the data, then `npx prisma migrate resolve --rolled-back 20261214000000_add_one_active_session_per_charger`.

### Reservation overlap constraints (`20261213000000_add_reservation_overlap_constraints`)
Migration `20261213000000_add_reservation_overlap_constraints` makes PostgreSQL reject a reservation that ends at or before its start, or that overlaps another non-`CANCELLED` reservation on the same charger. Intervals are half-open, so back-to-back bookings are allowed.

**Preflight.** On a database that already holds data, run the read-only check before migrating. Both queries must return no rows. Resolve any row by hand; nothing repairs data automatically. Use `psql` with the connection for the intended database:

```
psql -h <host> -p <port> -U <user> -d <database> -f scripts/preflight-reservation-constraints.sql
```

**Permissions.** The migration runs `CREATE EXTENSION btree_gist`. This needs `CREATE` on the database (PostgreSQL 13+), and managed providers may require the extension to be allowed first. A shadow database needs the same.

**Locking.** Adding the constraints blocks access to `Reservation` while the index builds. The migration gives up after 5 seconds if it cannot get the lock.

**If it fails.** Prisma may report only `current transaction is aborted`, which hides the cause; run the preflight or read the PostgreSQL log. The migration is one transaction, so no constraint is left behind, but Prisma records it as failed and refuses later migrations (`P3009`). Confirm that neither constraint exists, fix the cause, run `npx prisma migrate resolve --rolled-back 20261213000000_add_reservation_overlap_constraints` with `DATABASE_URL` set to that database, then migrate again.

**Prisma limits.** `schema.prisma` cannot express these constraints. `prisma db push` does not create them, and they exist only in the migration SQL.

**Checking schema drift.** Only ever point this at disposable databases made for the purpose, never a development, shared or production database, because Prisma resets the shadow database:

```
npx prisma migrate diff --from-migrations prisma/migrations \
  --to-schema-datamodel prisma/schema.prisma \
  --shadow-database-url "<disposable shadow database URL>" --exit-code
```

### Payment obligations (`20261215000000`, `20261215000100`)
**Migrating existing data** (`20261215000000` and `20261215000100`):

1. Stop the application. The old version cannot read the new status.
2. Run the read-only `scripts/preflight-payment-obligations.sql` with `psql`. Its first query must return no rows. The other two list unbilled sessions and unsettled payments for a person to review; no migration or job changes or charges them.
3. Run `npx prisma migrate deploy`, then start the new version.

If the second migration fails it is one transaction, so nothing from it remains (the enum value from the first stays, which is harmless). Fix the cause, run `npx prisma migrate resolve --rolled-back 20261215000100_add_payment_obligation_snapshot`, then deploy again.

### Payment claims (`20261216000000`, `20261216000100`)
**Migrating for payment claims** (`20261216000000` and `20261216000100`):

1. Stop the application, so no old instance charges without keys while the new one runs.
2. Run the read-only `scripts/preflight-payment-claims.sql` with `psql`. It blocks nothing; it lists `PENDING` and `FAILED` payments written before keyed charging. A charge may already have reached the provider without a key for any of them: check the provider (by payment id in the intent metadata, or the amount and time) before any manual action.
3. Run `npx prisma migrate deploy`, then start the new version. Existing rows get a null `chargeProtocol` and are never claimed.

The second migration is one transaction; if it fails nothing from it remains (the enum value from the first stays, which is harmless). Fix the cause, run `npx prisma migrate resolve --rolled-back 20261216000100_add_payment_claims`, then deploy again.

### Payment recovery (`20261217000000`)
**Migrating for payment recovery** (`20261217000000`):

1. Run the read-only `scripts/preflight-payment-recovery.sql` with `psql`. It blocks nothing. It lists the keyed `PENDING` payments the recovery job will start retrying after deploy (same keys, at most 5 attempts), those older than 23 hours (they are only reconciled, never replayed), review counts, and declined payments admin retry will refuse.
2. Run `npx prisma migrate deploy`, then start the new version. The migration is one transaction that adds a nullable column and the `PaymentEvent` table; no row is updated, so a failure leaves nothing behind. After fixing the cause run `npx prisma migrate resolve --rolled-back 20261217000000_add_payment_recovery` and deploy again.

### Refunds (`20261218000000`, `20261218000100`)
**Migrating for refunds** (`20261218000000` and `20261218000100`):

1. Stop the application.
2. Run the read-only `scripts/preflight-payment-refunds.sql` with `psql`. Duplicate `stripeRefundId` values block the migration and must be reviewed by a person. It also lists `PAID` payments the refund workflow will refuse and existing `REFUNDED` rows (which become final).
3. Run `npx prisma migrate deploy`, then start the new version.

If the second migration fails it is one transaction, so nothing from it remains. Fix the cause, run `npx prisma migrate resolve --rolled-back 20261218000100_add_payment_refunds`, then deploy again.

## Legacy data reviews
Fixes do not repair data written before them. These reviews need a person; none is automated.

| Data | Why it may need review | What to do |
|---|---|---|
| Rows written through undeclared request-body fields before validation dropped them (for example forged sessions, payments or password hashes) | The change is not detectable after the fact | Review recent writes and credentials in any environment that ran older code |
| ADMIN accounts that registered or promoted themselves before registration ignored `role` | They keep the role until reviewed | List administrators and demote any that should not hold the role |
| Pricing rules changed by the old partial-update bug | Currency may have been reset to USD or a disabled rule reactivated; not repaired | Review each rule's `currency` and `isActive` |
| JWT secrets that appear in Git history | Treat them as public | Never reuse them; rotate any environment that used one (see [JWT secret](#jwt-secret)) |
| `PENDING` or `FAILED` payments written before keyed charging | A charge may already have reached the provider without a key | Run `scripts/preflight-payment-claims.sql` and check the provider before any manual action |
| `PAID` payments with no `chargeProtocol`, snapshot or charge reference | The refund workflow refuses them (409) | Refund at the provider by hand and reconcile outside this system |
| Reservations that overlap or have an invalid interval; more than one active session on a charger | Would block the integrity migrations | Run `scripts/preflight-reservation-constraints.sql` and `scripts/preflight-active-sessions.sql` first |

## First administrator
Public registration only creates customers and ignores any `role` field. The supported way to create the **first** ADMIN is this operator script, not an API; afterwards an existing administrator can grant ADMIN through the users API (administrators cannot change their own role, and the last administrator cannot be deleted or demoted). Apply migrations first. It refuses if any ADMIN already exists (including the seeded one) or the email is taken, and it never changes an existing user.

Run `npm run build`, then type the password into a subshell, so it never appears in shell history and is discarded when the subshell ends, whether the script succeeds, fails or is interrupted:

```
(
  unset ADMIN_PASSWORD   # never fall back to an inherited value
  printf 'Admin password: '
  IFS= read -rs ADMIN_PASSWORD || exit 1
  echo
  [ -n "$ADMIN_PASSWORD" ] || exit 1
  export ADMIN_PASSWORD
  NODE_ENV=development ALLOW_ADMIN_BOOTSTRAP=1 \
  CONFIRM_DB_TARGET=localhost:5432/ev_charging_db/public \
  ADMIN_EMAIL=admin@example.com npm run bootstrap:admin
)
```

If interrupting the prompt leaves your terminal not echoing, run `stty echo`.

- The password needs at least 12 characters (Unicode code points) and at most 72 UTF-8 bytes.
- `CONFIRM_DB_TARGET` is `host:port/database/public` and must match `DATABASE_URL`, which may carry only `schema=public` and `sslmode`.
- Opt-in, confirmation and credentials are read from the shell only; the only value ever taken from `.env.local` is `DATABASE_URL` (in development). It refuses to run while `.env` or `prisma/.env` exists, or with `DEBUG` set.
- **Production:** run `npm run bootstrap:admin` as a one-off job with `NODE_ENV=production` and the variables injected by your platform. Remove the job and its injected credentials afterwards, including after a failure.
- **TLS limitation:** only `sslmode=disable`, `prefer` or `require` is accepted. `verify-ca`, `verify-full`, `sslaccept` and `sslcert` are rejected, so the script cannot be told to verify the server certificate. Do not rely on it across an untrusted network. TLS connections are untested.
- After a connection failure, check whether the admin was created before retrying.
- A PostgreSQL advisory lock (key `724301, 1`) stops two bootstrap runs creating two admins. The users API takes the same lock for its writes; direct SQL does not. The database-name check cannot prove which server answered.

## Container release
Images: `docker build .` produces the runtime image (last stage, Node 24 on Debian slim, user `node`, `node dist/server.js`, no Prisma CLI, no dev tooling). `--target migrate` produces the migration image (Prisma CLI, schema, migrations). The Prisma engine is platform specific and is generated inside the build stage, so build for the platform you deploy to: native arm64 on Apple Silicon for local work, and an amd64 builder (or `--platform linux/amd64`, emulated and slow) for an amd64 cloud host. `--ignore-scripts` is used for every `npm ci`, which disables all install scripts; the build verifies the generated artifacts (`dist`, the Prisma client and engine) instead, and `scripts/verify-runtime-deps.js` checks the runtime image.

**Platform verification status.** Verified on both linux/arm64 (local: image build, `scripts/smoke-image.sh run`, Node 24 guard suite in a clean `node:24-bookworm-slim` container, isolated integration suite) and linux/amd64 (native runner). Native linux/amd64 verification passed on 2026-12-16 (Task 07, Step 7.A, `.github/workflows/amd64-verify.yml`): commit `3eb7554`, GitHub Actions run 49954728326 (https://github.com/jadekhanh/ev-charging-reservation-system/actions/runs/49954728326), one attempt, 3m 42s total. Runner x86_64, 4 vCPU, 15983 MiB RAM. Serial guard suite passed (54 s); `scripts/smoke-image.sh run` passed (142 s). Runtime image 391600256 bytes, migrate image 642058658 bytes; runtime Node v24.24.0, non-root UID 1000; cleanup and verdict passed. Observed container memory peaks during the smoke run: app 46 MiB, PostgreSQL 29 MiB, Redis 4 MiB. **This sampling is not proof of EC2 capacity**: it is a short idle smoke run on a 16 GiB runner, not a load test, and says nothing about an instance's memory, swap or CPU credits. Non-blocking maintenance backlog: GitHub warns that the v4 actions used by the workflow run on deprecated Node 20; upgrade them later. The temporary push trigger was removed, so the workflow is `workflow_dispatch` only. Since PR #1 was merged the workflow files are on `main`, so it can be dispatched manually (it uses no AWS access). The amd64 acceptance criterion is met for the images as built at that commit; rebuild and re-verify after changes to the Dockerfile, dependencies or the smoke script.

Production Compose: `docker-compose.prod.yml` with an untracked env file (see `.env.production.example`). Secrets are URL-safe hex (`openssl rand -hex 24`) because they are embedded in URLs. Validate with `docker compose -f docker-compose.prod.yml --env-file .env.production config -q`; **never run `config` without `-q`, it prints the resolved secrets.** Values are visible to anyone who can run `docker inspect` on the host (environment variables); the Redis password is kept off the command line but not off the container environment.

Release order (the old application and every other database writer must be stopped before the final backup, because the migration is not assumed backward compatible):

1. Build and tag the images (`APP_IMAGE`, `MIGRATE_IMAGE`); keep the previous tags. Run `scripts/smoke-image.sh run` on a machine with Docker headroom.
2. Stop the old app and any other writers (`docker compose ... stop app`).
3. Take the final backup (`pg_dump`; not automated here).
4. Run the read-only `scripts/preflight-*.sql` for each pending migration; never auto-repair rows.
5. `docker compose -f docker-compose.prod.yml --env-file .env.production --profile release run --rm migrate` (`... run --rm migrate migrate status` to inspect; the service name is first, then the Prisma command). A second run applies nothing.
6. Only after the migration succeeded: `docker compose ... up -d app`; check `/readyz` and the logs.

If a migration fails, the app stays stopped. Follow the recovery steps above (`... run --rm migrate migrate resolve --rolled-back <name>` after confirming the state), or restore the backup. Rolling back to an older image is safe only against a schema that image supports: migrations are forward-only, so otherwise restore the backup taken in step 3.

Smoke test: `scripts/smoke-image.sh run` builds both images with per-run tags and runs the flow above on disposable infrastructure (Compose project `ev-charging-smoke`, synthetic secrets, unique tags left in place). It refuses to start if any smoke container, network or volume exists, takes a lock against concurrent runs, compares the resolved Compose configuration and live containers to the generated values exactly, scans every layer of the images and of canary builds for secrets, and removes only resources that verify as its own project. `scripts/smoke-image.sh down` removes a leftover project under the same checks. It never prunes and never removes images.

### Release workflows after PR #1
The three workflow files (`amd64-verify.yml`, `publish-images.yml`, `deploy-ec2.yml`) are `workflow_dispatch` only and are now on `main`, so GitHub lists them as active and
they can be started by hand. The AWS-facing environments, variables, IAM roles, OIDC provider, SSM document and registry that `publish-images` and `deploy-ec2` depend on were deleted on
2026-12-18, so those two cannot succeed. `amd64-verify` uses no AWS access. Recreating the temporary infrastructure would require restoring the corresponding security and
approval controls (protected environments with a required reviewer, scoped OIDC roles with a permissions boundary and the pinned SSM document) as described in the runbook; none of that exists today.
