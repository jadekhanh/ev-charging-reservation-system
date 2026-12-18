# Engineering design

Detailed design of the EV charging reservation API: architecture, authorization and security model, concurrency control,
database integrity, session and billing rules, payment idempotency and recovery, data model and API surface. Setup,
configuration, migrations and release procedures are in [operations.md](operations.md); the temporary AWS deployment is in
[cloud-deployment.md](cloud-deployment.md). Contributor and agent conventions are in [../CLAUDE.md](../CLAUDE.md).

Contents: [Architecture](#architecture) · [Security model and limitations](#security-model-and-limitations) ·
[Domain features](#domain-features) · [Booking concurrency and holds](#booking-concurrency-and-holds) ·
[Session rules](#session-rules) · [Billing and payments](#billing-and-payments) ·
[API infrastructure](#api-infrastructure) · [API overview](#api-overview) · [Data model](#data-model)

## Architecture

A single Express 5 and TypeScript REST API with PostgreSQL (through Prisma) and Redis. Each feature lives in `src/modules/<name>/` as
`*.routes.ts` → `*.controller.ts` → `*.service.ts` plus Zod schemas. Routes chain authentication, role checks, request validation and
an async error wrapper; controllers handle HTTP concerns; **services hold all database and Redis access and all business rules** and signal
errors with a typed `ApiError`. Responses use one envelope: `{ success, data | message }`. Configuration is read only through
`src/config/env.ts`, which fails at import when a required variable is missing.

- **Redis** holds short-lived reservation holds only; PostgreSQL is the source of truth for everything else.
- **Background jobs** (no-show processing and payment recovery) run in-process on a repeating-job helper with no overlapping runs. They are safe on
  several instances because every unit of work is claimed with row-level locks or database-time leases.
- **Lifecycle:** the process is `starting`, then `ready`, then `draining`. `/healthz` (liveness) and `/readyz` (bounded PostgreSQL and Redis checks) are
  mounted first; every other route answers 503 unless the instance is ready. SIGTERM and fatal errors run one idempotent shutdown.
- **Scale:** this is a single-process design that has been run on one small instance. Nothing here has been load-tested, and the rate limiter is in memory (per instance).

## Security model and limitations

### How authorization works (implemented)
- Public user registration and login with JWT authentication and bcrypt password hashing. Registration always creates a CUSTOMER; a `role` field is ignored
- Role-based route protection for ADMIN and CUSTOMER users, using the role stored in the database on every request; deleted users are refused
- User management is authorized against the role stored in the database. Customers can change only their own email and password (with `currentPassword`) and see only their own reservations; admins manage users but cannot change their own role; the last admin cannot be deleted or demoted
- Reading, updating, cancelling and deleting reservations is authorized against the role stored in the database. Customers reach only their own; only admins can update (`startTime`, `endTime`, `chargerId`, as ISO 8601) a CONFIRMED reservation with no charging session, and the station follows the charger
- Only the user who created a reservation hold can confirm it, admins included; the charger must belong to the station
- New passwords need at least 8 characters, at most 72 UTF-8 bytes and no NUL
- Authenticated `/me` endpoint for session validation
- Ownership checks on individual reservation, session, payment and notification routes. Authorization is **incomplete**: see [Security model](#security-model-and-limitations)

- **Role source.** Every role used in `allowRole` or in a service comes from the database, never from the token's role claim (which is still issued but ignored).
- **Services own authorization where it matters most.** User management and reservation read, update, cancel and delete routes carry no `allowRole`; their services take an actor id and reload the role from the database. Elsewhere, roles are enforced per route and ownership checks live in controllers.
- **Token handling.** HS256 only; `userId` and `exp` are required; tokens expire after one day.
- Reservation updates are ADMIN-only and limited to `startTime`, `endTime` and `chargerId` on a CONFIRMED reservation with no session; session operations lock Charger → Reservation → Session and re-read the actor and state.

### Current material limitations
These are real limitations of the code as merged. The first group was confirmed in source during this documentation pass; the rest are taken from the
project's own review notes in [CLAUDE.md](../CLAUDE.md) and were not re-audited line by line.

- **Confirmed in source:** there is no logout or token revocation, a password change does not revoke tokens (a stolen token works until it expires after one day), tokens carry no `iss` or `aud`, rate-limiter state is in memory (per instance and reset on restart), and no outbox exists, so a notification lost after commit is never resent.
- **Documented, not re-audited:** ownership checks outside users and reservations are ad hoc in controllers and incomplete, so do not assume a route is ownership-safe; session and billing writes do not re-check the role inside their transactions; administrators who self-registered or self-promoted before the fixes below keep their role until reviewed.
- **Payments:** only the mock provider is supported. Payments that need review (`REQUIRES_REVIEW`, including exhausted retries and unknown refund outcomes) need an administrator and nobody is alerted. Payments written before keyed charging, and legacy `PAID` payments, are never recovered or refunded automatically.
- **Audit trail:** `PaymentEvent` rows are written with the change they record and a trigger blocks UPDATE, but DELETE (and table-owner access) remains possible, so the trail is an operational record, **not tamper-proof**.
- **Behavioral limits:** availability hides `IN_USE` chargers even for future slots; there are no overstay fees; reservation confirm is not replayable; out-of-service periods are not stored; the hold overlap check uses Redis `KEYS` (acceptable only while holds stay few; SCAN or an index is deferred).
- **Operator script TLS:** the first-admin script cannot be told to verify the server certificate (see [operations.md](operations.md#first-administrator)).
- **Test data:** the development seed produces users that cannot log in.

### Historical vulnerabilities that were fixed
Each item below was addressed in the commit shown; they are listed so reviewers know what changed, not because they are still open. The last two rows are hardening work rather than single defects. Data written *before* a fix may still need review (see [Legacy data reviews](operations.md#legacy-data-reviews)).

| Issue | Fix (commit) |
|---|---|
| Hard-coded JWT signing secret | Secret must be supplied externally and has no default (`801be3d`); production validation rejects weak, placeholder and known-leaked values. Literal values remain in Git history and must be treated as public |
| Public registration accepted a caller-supplied role | Registration always creates CUSTOMER and ignores `role` (`b9fc1fd`) |
| Undeclared request-body fields reached services (mass assignment) | Validation now drops undeclared fields (`08bea3d`); declared fields still need authorization checks |
| User and reservation routes authorized from the token's role claim | Services now load the actor and its stored role from the database (`492b4a8`, `6085045`, `f2cc71e`) |
| Any user could confirm another user's reservation hold | Only the hold's creator may confirm it, admins included (`cc9ae83`) |
| Partial pricing-rule updates applied creation defaults to omitted fields | Fixed (`b187c54`); rules already changed by the bug are not repaired automatically |
| Booking, session-transition and no-show concurrency | Reworked around PostgreSQL row locks and database constraints (`b6158a8`, `40fa97a`, `c85957c`) |
| Payment recording and charge safety | Payment obligations persisted atomically with check-out; claims, idempotency keys, recovery and refunds added (`1a7c091`, `8697b4c`, `10e476b`, `0f0d94d`) |

## Domain features

### Charging stations and chargers
- Full CRUD operations for users, stations, chargers, and reservations
- Support for NACS and CCS charger connector types
- Charger power level support (LEVEL_2, DC_FAST)
- Charger status tracking (AVAILABLE, IN_USE, OUT_OF_SERVICE)
- Station metadata management including location and charger capacity

### Reservation workflows
- Create, confirm, update, view, cancel, and delete reservations
- Temporary Redis-backed reservation holds before booking confirmation (return `holdKey` and `expiresInSeconds`; not stored in the database until confirmed)
- Transaction-safe reservation confirmation using Prisma transactions
- Reservation status tracking in the database (CONFIRMED, CANCELLED, COMPLETED)
- Customer reservation history support
- Block cancellation when an active charging session exists or when the reservation is already completed

### Charging session lifecycle
- Check in to a confirmed reservation within an allowed time window (15 minutes before to 15 minutes after the reservation start time by default)
- Check out of an active session to complete the reservation and trigger billing
- Session status tracking (ACTIVE, COMPLETED, ABORTED)
- Automatic charger status updates (AVAILABLE, IN_USE)
- Automatic background no-show processing every 5 minutes by default (via `NO_SHOW_PROCESS_INTERVAL_MINUTES`)
- Admin no-show processing endpoint for manual runs
- Admin abort for force-stopping active sessions without charging the customer

### Availability and scheduling
- Search available stations within requested date/time ranges
- Search nearby available stations by latitude, longitude, and radius using the Haversine formula
- Search available chargers at a station based on overlapping reservation and Redis hold logic
- Optional filtering by connector type (NACS, CCS) and power level (LEVEL_2, DC_FAST)
- Generate available charger time slots for a specific date
- Automatic filtering of unavailable chargers with conflicting reservations or active holds

### Notifications
- In-app and email notifications for reservation, session, and payment events
- Notification types: reservation confirmed, no-show, check-in, check-out, payment paid, payment refunded
- Each notification includes user id, type, channel, status, title, body, is read, metadata, sent at, and read at; email delivery also uses recipient email (`to`), subject (same as title), and body
- Customer inbox endpoints list and mark in-app notifications only (one row per event; email delivery records remain in the database for admin audit)
- Admin endpoint to list all notifications
- Mock notification provider for local development and tests

## Booking concurrency and holds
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

## Session rules
- A charger has at most one active session, enforced by PostgreSQL.
- Check-in closes 15 minutes (`NO_SHOW_GRACE_MINUTES`) after the start. If another session still held the charger then, the customer gets that long again from when it was freed, never past the booked end.
- A customer blocked this way is cancelled with a "charger unavailable" notice, not a no-show. The same applies if the charger is out of service when the reservation is processed.
- **Not supported:** out-of-service periods are not recorded. An outage that ended before processing does not extend the deadline, and the customer receives a no-show notice.
- Ending a session leaves an `OUT_OF_SERVICE` charger out of service.
- Only a check-in can mark a charger `IN_USE`. During a session it cannot be marked `AVAILABLE` or moved, and it cannot change station while it has future bookings.
- Several instances may process no-shows at once; each reservation is cancelled once. A notification that fails after the change is saved is lost.

Migration safeguards for the one-active-session constraint are in [operations.md](operations.md#migrations-and-legacy-data).

## Billing and payments

### Payment features
- Admin CRUD for pricing rules with global, station, and power-level scopes
- Billing types: PER_MINUTE, PER_KWH, and FLAT
- Automatic payment creation on session check-out
- Cost estimation endpoint before booking
- Payment status tracking (`PENDING`, `PAID`, `FAILED`, `REFUND_PENDING`, `REFUNDED`, `REQUIRES_REVIEW`; see [Billing rules](#billing-and-payments))
- Admin refund support
- Mock payment provider for local development and tests
- A Stripe client exists but is **not production-ready**: it creates and confirms a PaymentIntent without collecting a payment method, so a real charge cannot succeed. The mock provider is the only supported provider, and production configuration refuses Stripe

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

**Stuck payments:** a `PENDING` payment is retried by the recovery job. `REQUIRES_REVIEW` with `PROVIDER_OUTCOME_UNKNOWN` is not: look the charge up at the provider, then use `resolve` with `PAID` and its charge id. If it was never charged, nothing in this system can prove that; contact whoever owns the provider account rather than creating a charge by hand. Nobody is alerted when a payment reaches review.

Migration steps and pre-migration checks for the payment migrations are in [operations.md](operations.md#migrations-and-legacy-data).

## API infrastructure
- Zod-based request validation for request bodies and query parameters (the middleware also supports route params, but no route validates them today)
- Centralized error handling middleware
- Global API rate limiting middleware
- RESTful API architecture with modular route/controller/service organization
- Swagger UI at `/api-docs` in development and test only (off in production unless `ENABLE_SWAGGER=true`); no routes carry annotations yet, so the served specification has a title and no paths
- Dockerized PostgreSQL and Redis infrastructure

## API overview
All routes require a JWT in the `Authorization: Bearer <token>` header, except `POST /api/auth/register`, `POST /api/auth/login`, the probes `GET /healthz` and `GET /readyz`, and (when enabled) `/api-docs`.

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

Interactive docs: `/api-docs` (development and test only; the specification currently lists no paths).

## Data model
The development seed (`ALLOW_DEV_SEED=1 npm run db:seed`, which wipes all tables first) creates 1 admin, 5 customers, 5 stations, multiple chargers per station, 2 confirmed reservations and 3 pricing rules. It stores plain strings, not bcrypt hashes, as `passwordHash`, so **seeded users cannot log in**; create a usable account through `POST /api/auth/register` or the operator bootstrap script.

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
