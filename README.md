# ev-charging-reservation-system

Inspired by Tesla Superchargers, this is a scalable backend system for managing EV charging station reservations, real-time charger availability, charging session lifecycle, payments and billing, temporary reservation holds, and concurrent booking workflows.

Built with TypeScript, Node.js, Express.js, PostgreSQL, Prisma, Redis, Stripe, Docker, and RESTful APIs.

Developed by Phuong Khanh Tran

## Features

### Authentication & Authorization

- Public user registration and login with JWT authentication and bcrypt password hashing. Registration always creates a CUSTOMER; a `role` field is ignored
- Role-based route protection for ADMIN and CUSTOMER users, using the role stored in the database on every request; deleted users are refused
- User management is authorized against the role stored in the database. Customers can change only their own email and password (with `currentPassword`) and see only their own reservations; admins manage users but cannot change their own role; the last admin cannot be deleted or demoted
- Reading, updating, cancelling and deleting reservations is authorized against the role stored in the database. Customers reach only their own; only admins can update (`startTime`, `endTime`, `chargerId`, as ISO 8601) a CONFIRMED reservation with no charging session, and the station follows the charger
- Only the user who created a reservation hold can confirm it, admins included; the charger must belong to the station
- New passwords need at least 8 characters, at most 72 UTF-8 bytes and no NUL
- Authenticated `/me` endpoint for session validation
- Ownership checks on individual reservation, session, payment and notification routes. Authorization is **incomplete**: see below

### Security status: do not deploy

**Deployment is blocked until these are fixed.**

- Request validation now drops body fields a route's schema does not declare. Declared fields such as `role`, `userId` and times still need authorization and service-level checks.
- Data written through undeclared fields before that change (for example forged sessions, payments or password hashes) is not detected.
- A payment that fails or cannot be priced at check-out is recorded and, where uncertain, recovered with the same key; a refund whose outcome stays unknown needs an administrator, and lost notifications are not resent. Real Stripe charging does not work yet: no payment method is collected.
- Changing a password does not revoke tokens, and there is no logout or revocation: a stolen token works until it expires (1 day).
- Accounts that registered or promoted themselves as ADMIN keep that role until reviewed.

**Check existing pricing rules:** Partial pricing-rule updates no longer apply creation defaults to omitted fields. Rules already changed by that earlier bug (currency reset to USD, or a disabled rule reactivated) are not repaired: review each rule's `currency` and `isActive`.

### Charging Station & Charger Management

- Full CRUD operations for users, stations, chargers, and reservations
- Support for NACS and CCS charger connector types
- Charger power level support (LEVEL_2, DC_FAST)
- Charger status tracking (AVAILABLE, IN_USE, OUT_OF_SERVICE)
- Station metadata management including location and charger capacity

### Reservation Workflows

- Create, confirm, update, view, cancel, and delete reservations
- Temporary Redis-backed reservation holds before booking confirmation (return `holdKey` and `expiresInSeconds`; not stored in the database until confirmed)
- Transaction-safe reservation confirmation using Prisma transactions
- Reservation status tracking in the database (CONFIRMED, CANCELLED, COMPLETED)
- Customer reservation history support
- Block cancellation when an active charging session exists or when the reservation is already completed

### Charging Session Lifecycle

- Check in to a confirmed reservation within an allowed time window (15 minutes before to 15 minutes after the reservation start time by default)
- Check out of an active session to complete the reservation and trigger billing
- Session status tracking (ACTIVE, COMPLETED, ABORTED)
- Automatic charger status updates (AVAILABLE, IN_USE)
- Automatic background no-show processing every 5 minutes by default (via `NO_SHOW_PROCESS_INTERVAL_MINUTES`)
- Admin no-show processing endpoint for manual runs
- Admin abort for force-stopping active sessions without charging the customer

### Payments & Billing

- Admin CRUD for pricing rules with global, station, and power-level scopes
- Billing types: PER_MINUTE, PER_KWH, and FLAT
- Automatic payment creation on session check-out
- Cost estimation endpoint before booking
- Payment status tracking (PENDING, PAID, FAILED, REFUNDED)
- Admin refund support
- Mock payment provider for local development and tests
- Optional Stripe integration via environment configuration

### Notifications

- In-app and email notifications for reservation, session, and payment events
- Notification types: reservation confirmed, no-show, check-in, check-out, payment paid, payment refunded
- Each notification includes user id, type, channel, status, title, body, is read, metadata, sent at, and read at; email delivery also uses recipient email (`to`), subject (same as title), and body
- Customer inbox endpoints list and mark in-app notifications only (one row per event; email delivery records remain in the database for admin audit)
- Admin endpoint to list all notifications
- Mock notification provider for local development and tests

### Availability & Scheduling

- Search available stations within requested date/time ranges
- Search nearby available stations by latitude, longitude, and radius using the Haversine formula
- Search available chargers at a station based on overlapping reservation and Redis hold logic
- Optional filtering by connector type (NACS, CCS) and power level (LEVEL_2, DC_FAST)
- Generate available charger time slots for a specific date
- Automatic filtering of unavailable chargers with conflicting reservations or active holds

### Booking Concurrency and Holds

- Temporary Redis-backed reservation holds before booking confirmation
- Automatic expiration of inactive reservation holds after 5 minutes
- Holding, confirming and updating a booking take turns on the charger's PostgreSQL row, and PostgreSQL itself rejects overlapping reservations
- Every reservation that is not `CANCELLED` blocks its time slot

#### Failure behavior

| Situation | Response |
| --- | --- |
| Charger still locked by another request after 3 seconds | 409 |
| Redis fails or does not answer within 1 second | 503, nothing booked |
| Hold cleanup or notification fails after a reservation is saved | 201; the hold expires on its own, and the notification is lost |

A Redis deadline limits how long a request waits, not whether the command runs. A hold write that timed out is followed by one removal of that exact value. If Redis cannot be reached for that removal, a stray hold can block the slot for up to 5 minutes. It can never cause a double booking.

**Deploying this change:** stop every old instance before starting new ones. Older versions lock in Redis, newer ones in PostgreSQL, so they do not exclude each other.

### Session rules

- A charger has at most one active session, enforced by PostgreSQL.
- Check-in closes 15 minutes (`NO_SHOW_GRACE_MINUTES`) after the start. If another session still held the charger then, the customer gets that long again from when it was freed, never past the booked end.
- A customer blocked this way is cancelled with a "charger unavailable" notice, not a no-show. The same applies if the charger is out of service when the reservation is processed.
- **Not supported:** out-of-service periods are not recorded. An outage that ended before processing does not extend the deadline, and the customer receives a no-show notice.
- Ending a session leaves an `OUT_OF_SERVICE` charger out of service.
- Only a check-in can mark a charger `IN_USE`. During a session it cannot be marked `AVAILABLE` or moved, and it cannot change station while it has future bookings.
- Several instances may process no-shows at once; each reservation is cancelled once. A notification that fails after the change is saved is lost.

**Before migrating existing data** (`20261214000000_add_one_active_session_per_charger`), run the read-only `scripts/preflight-active-sessions.sql` with `psql`. Its first query must return no rows; resolve any by hand. Apply the migration before starting the new version. If it fails (Prisma may report only `current transaction is aborted`), confirm the index does not exist, fix the data, then `npx prisma migrate resolve --rolled-back 20261214000000_add_one_active_session_per_charger`.

### Billing rules

Check-out records what is owed in the same transaction that completes the session, then tries to charge it once.

- The price uses the rules in force at check-out, and is stored with the rate and usage it came from. Later rule changes do not alter it.
- The most specific rule wins (station and power, station, power, global); among equals, the newest.
- A session that cannot be priced is stored as `REQUIRES_REVIEW` with a reason (`NO_PRICING_RULE`, `MISSING_ENERGY`, `AMOUNT_OUT_OF_RANGE`) and no amount. Check-out returns 200 and the charger is freed.
- A zero rate, or zero kWh, costs 0: recorded as `PAID` without contacting the provider, and not refundable.
- A charge is claimed first (a database-time lease), then sent to the provider outside any transaction, then recorded only by the worker still holding the claim. Every attempt of a payment uses the same idempotency key (`ev-pay:{paymentId}:g{generation}`) and the same amount and currency.
- A definitive card decline leaves `FAILED`. Anything uncertain (timeout, network error, server error, in-progress request) is **not** a decline: it leaves `PENDING` with its claim held until the lease expires, after which `recoverPayment` replays the same key. A local timeout does not cancel what the provider may already be doing.
- Stripe keeps idempotency keys for at least 24 hours, so a key is never replayed more than 23 hours after the first attempt. After that the provider is only searched; only exactly one matching successful charge (same payment, generation, amount, currency) marks it `PAID`. Anything else becomes `REQUIRES_REVIEW` with reason `PROVIDER_OUTCOME_UNKNOWN`, and never a new charge. Stripe search can lag, so "not found" proves nothing.
- Payments written before keyed charging (`PENDING`, `FAILED`, legacy rows with no snapshot) are never charged or retried automatically.
- A background job (`PAYMENT_RECOVERY_INTERVAL_SECONDS`, default 60; `PAYMENT_RECOVERY_BATCH_SIZE`, default 20, at most 100) retries payments left `PENDING` by an uncertain charge, with the same idempotency key. Retries back off (about 90s, then 2, 4, 8 minutes) and stop after 5 attempts per generation, when the payment moves to `REQUIRES_REVIEW` (`PROVIDER_OUTCOME_UNKNOWN`). Several instances may run it; claims keep them apart.
- Administrators (`POST /api/billing/payments/:id/retry`, `POST .../resolve`, `GET .../events`): **retry** gives a definitively declined (`FAILED`) payment a new generation, so a new key, up to 5 generations. A payment whose outcome is unknown is never retried with a new key. **Resolve** `PAID` marks an unknown outcome paid only if the provider confirms that exact charge (payment, generation, amount, currency, succeeded). **Resolve** `PRICE` prices an unpriced payment from the usage it recorded (once; a zero price needs no provider), and `WAIVE` settles it at zero. There is no "not charged" resolution. Every action writes an audit event in the same transaction; events cannot be edited but can be deleted by anyone with table access, so they are not tamper-proof.
- **Refunds** (`POST /api/billing/payments/:id/refund`, admin, optional `{note}`; full refunds only). Only a `PAID`, keyed (`chargeProtocol` 1), priced payment with a charge reference and an amount above zero is eligible, up to 3 refund generations. The request atomically moves it to `REFUND_PENDING` with a `REFUND_REQUESTED` event, then makes one attempt with key `ev-refund:{paymentId}:r{refundGeneration}`. Responses: 200 `REFUNDED`; 202 `REFUND_PENDING` (outcome uncertain); 409 (ineligible, in progress, or definitively rejected, with the reason; the payment is `PAID` again and the next request uses a new key).
- Only a verified succeeded refund becomes `REFUNDED`. A Stripe refund still `pending` is **not** refunded: it stays `REFUND_PENDING` and recovery replays the same key (5 attempts per generation, same backoff, 23h replay window, then only a reconciliation search). Webhooks are not implemented. A payment returns to `PAID` only after a definitive rejection (failed or canceled refund, no charge reference, or `charge_not_refundable` / `refund_disputed_payment`). Timeouts, network and server errors, `charge_already_refunded`, `resource_missing` and conflicts never do. Exhausted, conflicting or unresolved refunds become `REQUIRES_REVIEW` with reason `REFUND_OUTCOME_UNKNOWN`; the scheduler never touches them again.
- **Resolve** `REFUNDED` (`{outcome, providerReference, note}`) settles a `REFUND_OUTCOME_UNKNOWN` review only if the provider confirms that refund (payment, original charge, generation, amount, currency, succeeded). There is no "not refunded" resolution. Charge actions (retry, resolve `PAID`/`PRICE`/`WAIVE`) refuse refund reviews.
- The original charge reference and the pricing snapshot are never changed by a refund. Database triggers keep a refunded payment final and freeze `stripePaymentIntentId` and `stripeRefundId` once set (a refund id is also unique).
- **Not covered by the refund workflow:** legacy and pre-keyed `PAID` payments (no `chargeProtocol`, no snapshot, or no charge reference) are refused with 409. Refund them at the provider by hand and record it outside this system; an administrator must reconcile them. Nobody is alerted when a refund needs review.
- The mock provider replays by idempotency key and refund key from process memory. That proves in-process behaviour only, not idempotency across processes or restarts; the real guarantee is Stripe's.

**Migrating existing data** (`20261215000000` and `20261215000100`):

1. Stop the application. The old version cannot read the new status.
2. Run the read-only `scripts/preflight-payment-obligations.sql` with `psql`. Its first query must return no rows. The other two list unbilled sessions and unsettled payments for a person to review; no migration or job changes or charges them.
3. Run `npx prisma migrate deploy`, then start the new version.

If the second migration fails it is one transaction, so nothing from it remains (the enum value from the first stays, which is harmless). Fix the cause, run `npx prisma migrate resolve --rolled-back 20261215000100_add_payment_obligation_snapshot`, then deploy again.

**Migrating for payment claims** (`20261216000000` and `20261216000100`):

1. Stop the application, so no old instance charges without keys while the new one runs.
2. Run the read-only `scripts/preflight-payment-claims.sql` with `psql`. It blocks nothing; it lists `PENDING` and `FAILED` payments written before keyed charging. A charge may already have reached the provider without a key for any of them: check the provider (by payment id in the intent metadata, or the amount and time) before any manual action.
3. Run `npx prisma migrate deploy`, then start the new version. Existing rows get a null `chargeProtocol` and are never claimed.

**Migrating for refunds** (`20261218000000` and `20261218000100`):

1. Stop the application.
2. Run the read-only `scripts/preflight-payment-refunds.sql` with `psql`. Duplicate `stripeRefundId` values block the migration and must be reviewed by a person. It also lists `PAID` payments the refund workflow will refuse and existing `REFUNDED` rows (which become final).
3. Run `npx prisma migrate deploy`, then start the new version.

If the second migration fails it is one transaction, so nothing from it remains. Fix the cause, run `npx prisma migrate resolve --rolled-back 20261218000100_add_payment_refunds`, then deploy again.

The second migration is one transaction; if it fails nothing from it remains (the enum value from the first stays, which is harmless). Fix the cause, run `npx prisma migrate resolve --rolled-back 20261216000100_add_payment_claims`, then deploy again.

**Migrating for payment recovery** (`20261217000000`):

1. Run the read-only `scripts/preflight-payment-recovery.sql` with `psql`. It blocks nothing. It lists the keyed `PENDING` payments the recovery job will start retrying after deploy (same keys, at most 5 attempts), those older than 23 hours (they are only reconciled, never replayed), review counts, and declined payments admin retry will refuse.
2. Run `npx prisma migrate deploy`, then start the new version. The migration is one transaction that adds a nullable column and the `PaymentEvent` table; no row is updated, so a failure leaves nothing behind. After fixing the cause run `npx prisma migrate resolve --rolled-back 20261217000000_add_payment_recovery` and deploy again.

**Stuck payments:** a `PENDING` payment is retried by the recovery job. `REQUIRES_REVIEW` with `PROVIDER_OUTCOME_UNKNOWN` is not: look the charge up at the provider, then use `resolve` with `PAID` and its charge id. If it was never charged, nothing in this system can prove that; contact whoever owns the provider account rather than creating a charge by hand. Nobody is alerted when a payment reaches review.

### Validation, Middleware & API Infrastructure

- Zod-based request validation for request body, query params, and route params
- Centralized error handling middleware
- Global API rate limiting middleware
- RESTful API architecture with modular route/controller/service organization
- Swagger API docs at `/api-docs`
- Dockerized PostgreSQL and Redis infrastructure

## API Overview

All routes except `POST /api/auth/register` and `POST /api/auth/login` require a JWT in the `Authorization: Bearer <token>` header.

| Prefix               | Description                                                 |
| -------------------- | ----------------------------------------------------------- |
| `/api/auth`          | Register, login, current user                               |
| `/api/stations`      | Station CRUD and nested charger/reservation routes          |
| `/api/chargers`      | Charger CRUD and nested reservation routes                  |
| `/api/users`         | User CRUD and nested reservation routes                     |
| `/api/reservations`  | Hold, confirm, view, update, cancel, delete                 |
| `/api/availability`  | Available stations, nearby search, chargers, and time slots |
| `/api/sessions`      | Check-in, check-out, no-shows, abort                        |
| `/api/billing`       | Pricing rules, cost estimates, payments, refunds            |
| `/api/notifications` | List notifications, mark as read                            |

### Example end-to-end flow

```
POST /api/auth/login
GET  /api/availability/nearby?latitude=...&longitude=...&radiusKm=10&startTime=...&endTime=...
GET  /api/availability/chargers?stationId=...&startTime=...&endTime=...
POST /api/reservations/hold
POST /api/reservations/confirm
POST /api/sessions/check-in
POST /api/sessions/:id/check-out
GET  /api/billing/payments/me
GET  /api/notifications/me
```

Interactive docs: `/api-docs`

## Database

Seed database includes: 1 admin, 5 customers, 5 stations, multiple chargers per station, 2 confirmed reservations, and 3 pricing rules

### Stations

Each station has the following fields:

- name
- address
- city
- state
- zip code
- latitude
- longitude
- chargers

### Users

Each user has the following fields:

- email
- password hash
- role: ADMIN or CUSTOMER

### Chargers

Each charger has the following fields:

- station id
- connector type: NACS or CCS
- power level: LEVEL_2 or DC_FAST
- status: AVAILABLE, IN_USE, or OUT_OF_SERVICE

### Reservations

Each reservation has the following fields:

- user id
- station id
- charger id
- start time
- end time
- status: CONFIRMED, CANCELLED, or COMPLETED (temporary holds before confirmation are stored in Redis, not in the database)

### Charging Sessions

Each charging session has the following fields:

- reservation id
- user id
- charger id
- station id
- started at
- ended at
- kwh delivered
- status: ACTIVE, COMPLETED, or ABORTED

### Pricing Rules

Each pricing rule has the following fields:

- station id (optional)
- power level (optional)
- billing type: PER_MINUTE, PER_KWH, or FLAT
- rate in cents
- currency
- is active

### Payments

Each payment has the following fields:

- session id
- user id
- reservation id
- amount in cents
- currency
- status: PENDING, PAID, FAILED, REFUND_PENDING, REFUNDED, or REQUIRES_REVIEW
- Stripe payment intent id (optional)
- Stripe refund id (optional)

### Notifications

Each notification has the following fields:

- user id
- type: RESERVATION_CONFIRMED, RESERVATION_NO_SHOW, SESSION_CHECKED_IN, SESSION_CHECKED_OUT, PAYMENT_PAID, or PAYMENT_REFUNDED
- channel: IN_APP or EMAIL
- status: PENDING, SENT, or FAILED
- title
- body (event message, formatted date/time, and formatted payment amount for billing notifications)
- is read
- metadata (optional JSON: `occurredAt`, plus `reservationId`, `sessionId`, `paymentId`, `amountCents`, and `currency` depending on notification type)
- sent at (optional)
- read at (optional)

## Testing

The project includes a total of 59 automated API and integration tests using Jest and Supertest which cover:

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

## Tech Stack

- Language & Runtime: TypeScript, Node.js
- Backend Framework: Express.js, RESTful APIs
- Database: PostgreSQL
- ORM: Prisma ORM for schema handling, database access, and transaction-safe booking
- Caching & Locking: Redis for temporary reservation holds; PostgreSQL row locks for booking concurrency
- Payments: Stripe SDK with mock provider fallback
- Notifications: mock provider for email delivery
- Authentication & Authorization: JWT authentication, bcrypt password hashing, role-based access control
- Validation & Middleware: Zod request validation, centralized error handling, not-found handling, global rate limiting
- API Docs: Swagger UI at `/api-docs`
- Testing: Jest and Supertest
- Infrastructure: Docker and Docker Compose for PostgreSQL, Redis, and backend environment setup

## Run Instructions

### Create `.env.local` file in project root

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

Use `PAYMENT_PROVIDER="stripe"` with a valid `STRIPE_SECRET_KEY` to enable real Stripe charges instead of the mock provider.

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

### Terminal 1 — start infrastructure

```
docker compose --env-file .env.local up -d
```

To stop containers:

```
docker compose --env-file .env.local down
```

Compose interpolates the whole file before running a command, so `JWT_SECRET` is required even to start only the databases or to tear down.

### Terminal 2 — set up database and run server

```
npx prisma generate
npm run db:migrate
ALLOW_DEV_SEED=1 npm run db:seed
npm run dev
```

### Reservation overlap constraints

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

### First administrator

Public registration only creates customers. The supported way to create the first ADMIN is an operator script, not an API. It is not the only way an account can become ADMIN until the gaps under "Security status" are fixed. Apply migrations first. It refuses if any ADMIN already exists (including the seeded one) or the email is taken, and it never changes an existing user.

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

### Run backend tests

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

## Cloud deployment (temporary demonstration)

This API was deployed once to AWS as a **temporary, cost-limited demonstration** (mock payments, synthetic data); it is **not a permanently hosted service**: the infrastructure was decommissioned on 2026-12-18 and no endpoint is live. The "Security status: do not deploy" gaps above still apply. Setup: images built and smoke-tested on amd64 in GitHub Actions and published by digest to a private ECR repository; one EC2 instance running Docker Compose (API, PostgreSQL, Redis, Caddy with a Let's Encrypt certificate); an approval-gated deployment workflow using GitHub OIDC and a single pinned SSM document; CloudWatch basic metrics plus read-only host checks.

- **Live-verified:** image publish and pull by digest, HTTPS with a verified certificate, `/healthz` and `/readyz`, a 39-check production smoke test (39 passed), a graceful restart, one approval-gated same-release redeployment, and resource snapshots (light load only).
- **Mocked only:** the host deployment state machine, blocking states, rollback eligibility and migration safeguards (offline tests).
- **Not tested:** deploying a different release, live rollback, migration-bearing deployments, zero-downtime deploys, load or capacity, real payments.

Details, architecture diagram, screenshots and limitations: [docs/cloud-deployment.md](docs/cloud-deployment.md). Sanitized timeline and measurements: [docs/deployment/EVIDENCE.md](docs/deployment/EVIDENCE.md). Operations: [deploy/aws-temp/RUNBOOK_DEPLOY.md](deploy/aws-temp/RUNBOOK_DEPLOY.md).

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

## Release (container images and migrations)

Images: `docker build .` produces the runtime image (last stage, Node 24 on Debian slim, user `node`, `node dist/server.js`, no Prisma CLI, no dev tooling). `--target migrate` produces the migration image (Prisma CLI, schema, migrations). The Prisma engine is platform specific and is generated inside the build stage, so build for the platform you deploy to: native arm64 on Apple Silicon for local work, and an amd64 builder (or `--platform linux/amd64`, emulated and slow) for an amd64 cloud host. `--ignore-scripts` is used for every `npm ci`, which disables all install scripts; the build verifies the generated artifacts (`dist`, the Prisma client and engine) instead, and `scripts/verify-runtime-deps.js` checks the runtime image.

**Platform verification status.** Verified on both linux/arm64 (local: image build, `scripts/smoke-image.sh run`, Node 24 guard suite in a clean `node:24-bookworm-slim` container, isolated integration suite) and linux/amd64 (native runner). Native linux/amd64 verification passed on 2026-12-16 (Task 07, Step 7.A, `.github/workflows/amd64-verify.yml`): commit `3eb7554`, GitHub Actions run 49954728326 (https://github.com/jadekhanh/ev-charging-reservation-system/actions/runs/49954728326), one attempt, 3m 42s total. Runner x86_64, 4 vCPU, 15983 MiB RAM. Serial guard suite passed (54 s); `scripts/smoke-image.sh run` passed (142 s). Runtime image 391600256 bytes, migrate image 642058658 bytes; runtime Node v24.24.0, non-root UID 1000; cleanup and verdict passed. Observed container memory peaks during the smoke run: app 46 MiB, PostgreSQL 29 MiB, Redis 4 MiB. **This sampling is not proof of EC2 capacity**: it is a short idle smoke run on a 16 GiB runner, not a load test, and says nothing about an instance's memory, swap or CPU credits. Non-blocking maintenance backlog: GitHub warns that the v4 actions used by the workflow run on deprecated Node 20; upgrade them later. The temporary push trigger was removed, so the workflow is `workflow_dispatch` only (dispatchable once it is on the default branch). The amd64 acceptance criterion is met for the images as built at that commit; rebuild and re-verify after changes to the Dockerfile, dependencies or the smoke script.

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
