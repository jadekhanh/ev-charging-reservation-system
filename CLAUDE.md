# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
docker compose --env-file .env.local up -d # Postgres (5432) + Redis (6379) + app (host port 5001); JWT_SECRET required, also for DB-only and `down`
npx prisma generate             # regenerate the Prisma client after any schema.prisma change
npm run db:migrate              # prisma migrate dev with .env.local (bare `npx prisma migrate dev` no longer finds DATABASE_URL)
ALLOW_DEV_SEED=1 npm run db:seed # tsx prisma/seed.ts. WIPES all tables first. Refuses unless NODE_ENV=development, exact local dev DB, and the shell opt-in
npm run dev                     # ts-node-dev on src/server.ts (needs .env.local; copy .env.example; defaults NODE_ENV=development)
npm run test:infra:up / :down   # isolated test Postgres (127.0.0.1:55432) + Redis (127.0.0.1:56379), project ev-charging-test
npm run test:guard              # infra-free guard unit tests (tests/unit, jest.guard.config.ts)
npm test                        # test:guard, then integration suites (needs the test stack up)
npx jest tests/reservations.test.ts                 # one file
npx jest tests/reservations.test.ts -t "overlapping" # one test by name
npm run build                   # production build: tsc -p tsconfig.build.json, src/ only, emits dist/
npm start                       # node dist/server.js (run npm run build first)
npm run bootstrap:admin         # operator-only first ADMIN; build first, see README (never run against a real DB without approval)
npx tsc                         # type-check only, src/ and tests/ (tsconfig.json has noEmit: true)
```

There is no linter configured.

**Known issue (unresolved):** the parallel guard run (`test:guard`) intermittently prints "A worker process has failed to exit gracefully and has been force exited". The guard tests still passed each time, targeted diagnostics were inconclusive, and no root cause is confirmed. Do not suppress it. The integration suites have been verified to shut down naturally (`--runInBand --detectOpenHandles`, no `forceExit`).

**Tests are destructive integration tests, now isolated.** Config comes only from the committed synthetic `.env.test` (tests refuse to run while `.env` or `prisma/.env` exists, because Prisma auto-loads them). `src/config/testTargets.ts` allowlists exactly one DB (`ev_test@127.0.0.1:55432/ev_charging_test`) and one Redis (`127.0.0.1:56379/0`); `env.ts`, `prisma.ts`, `globalSetup` and `tests/support/resetState.ts` (the only place tests wipe state) all validate it before connecting or deleting. `globalSetup` runs readiness checks and `prisma migrate deploy` against the test DB only. Start the stack with `npm run test:infra:up`. Most test files sign JWTs directly with `env.JWT_SECRET` via a local `createTestToken` helper; the user must exist in the database, and the stored role applies.

**Build configs:** `tsconfig.json` is the dev/test config (`noEmit: true`, includes `tests/`, `prisma/seed.ts`, `jest.config.ts`) and is used by `ts-jest` and the IDE. `tsconfig.build.json` extends it for production: `rootDir: src`, `outDir: dist`, `src/**/*` only. `tsc` does not delete stale files in `dist/`. The Dockerfile's `npm run build` + `npm run start` match this output. Swagger reads `./src/modules/**/*.routes.ts` at runtime, so `src/` must still ship with `dist/`.

**Env files:** private dev values live in `.env.local`, loaded by `src/config/loadDevEnv.ts` only when `NODE_ENV=development` (the opted-in seed also allows it unset). Existing variables win. Production uses injected variables only; `npm start` never reads a file unless `NODE_ENV=development`.

**JWT secret:** the current runtime configuration holds none; never commit one or add a fallback. `docker-compose.yml` requires `${JWT_SECRET:?...}` from the shell or `--env-file .env.local`; production injects it from a secret manager. Rotating it invalidates all tokens. Literal values remain in Git history, so treat them as compromised. The test stack (`docker-compose.test.yml`, `.env.test`) keeps its synthetic values.

## Architecture

Single Express 5 + TypeScript REST API: PostgreSQL via Prisma, Redis for reservation holds and locks. `src/server.ts` connects Redis, starts the in-process no-show scheduler (`src/jobs/noShowScheduler.ts`, a `setInterval` skipped when `NODE_ENV=test`) and the payment recovery scheduler (`src/jobs/paymentRecoveryScheduler.ts`, same pattern), then listens. `src/app.ts` builds the app without listening, and tests import it directly with Supertest.

### Module pattern
Each feature in `src/modules/<name>/` has `*.routes.ts` → `*.controller.ts` → `*.service.ts`, plus `*.schema.ts` (Zod):
- **Routes** chain `requireAuth`, `allowRole(...)` (`src/middleware/auth.middleware.ts`), `validateRequest(schema, "body"|"query"|"params")`, and `asyncHandler(controller)`. For bodies, `validateRequest` replaces `req.body` with the parsed data (undeclared fields are dropped; declared fields still need authorization). Query and params keep the older `Object.assign` merge. Express 5 re-parses `req.query` on each read, so query changes do not persist and controllers convert and pick fields themselves. Params are not sanitized by replacement; no current route validates params. Swagger docs come from JSDoc on the route files.
- **Controllers** handle HTTP concerns and read `req.user` (typed in `src/types/express.d.ts`). Ownership checks also live here, where they exist. The exceptions are users and reservation read/update/cancel/delete (including the station, charger and user listings): those routes have no `allowRole`, and the service takes an `Actor` (id only) and reloads the role from the database (`src/utils/actor.ts`). Keep it that way.
- **Services** hold all Prisma/Redis access and business rules. They signal errors by throwing `ApiError(status, message)` (`src/utils/ApiError.ts`). `src/middleware/error.middleware.ts` maps `ApiError` plus Prisma P2002→409 and P2025→404. Responses are `{ success, data | message }`.
- `prisma` and `redis` are singletons from `src/config/`. All env access goes through `src/config/env.ts`, which throws at import if a required var is missing.

### Reservation → session → payment lifecycle (spans several modules)
1. **Hold** (`reservations.service.ts#createReservationHold`): inside a locking transaction on the charger, checks for overlapping reservations and Redis holds, then `SET NX EX 300` of `hold:{chargerId}:{startISO}:{endISO}`. Holds live **only in Redis**. There is no HOLD status in the DB.
2. **Confirm** (`confirmReservation`): the hold is found by charger and times, so times must match exactly. Only its creator may confirm it (no ADMIN bypass); conflicting `userId`/`stationId` are 409, and the reservation is built from the stored value. Under the charger lock it re-reads the hold (must be byte-identical), rechecks station and overlaps and creates a CONFIRMED reservation. After commit the hold is compare-and-deleted and the user notified, both best-effort. Refused attempts write nothing to Redis.
3. **Check-in** (`sessions.service.ts#checkInSession`): owner only. Window from `checkInWindow.ts`, charger AVAILABLE; arriving before the start is refused while an earlier booking on the charger can still check in. Sets the charger IN_USE and creates an ACTIVE `ChargingSession`.
4. **Check-out** (`checkOutSession`, owner or ADMIN): one transaction frees the charger (only if IN_USE, so OUT_OF_SERVICE stays), marks reservation and session COMPLETED and records the payment obligation (`billing.service.ts#createPaymentObligation`). The booked interval stays blocked. **After commit** it notifies (best-effort) and `chargeObligation` makes one charge attempt.
5. **No-show / abort**: `processNoShowReservations` cancels overdue CONFIRMED reservations, one locked transaction each; only the committing processor notifies, so several instances are safe without a leader. Admin abort cancels the reservation and frees the charger without payment.

**Payment obligations.** Each completed session has one `Payment` (`sessionId` unique) with a snapshot: rule id, billing type, rate, currency, duration, stored kWh, amount, `snapshotAt`. Pricing (`pricing.utils.ts#priceSession`) uses rules current at check-out: station+power → station → power → global, then newest, then lowest id. Unpriceable sessions are `REQUIRES_REVIEW` with `reviewReason` and null amount (nothing resolves them yet; `PROVIDER_OUTCOME_UNKNOWN` is the same status for a charge whose outcome could not be established). Zero rate or zero kWh is 0: stored PAID, no provider call, not refundable; any other amount is at least 1 cent. Check-out still returns 200 whatever the charge does. **Charge claims (Step 4b, `billing.service.ts`):** `chargeObligation` and `recoverPayment` both go through `runAttempt`: (1) `claimPayment`, one raw UPDATE using database time (`clock_timestamp()`, 90s lease) that wins only for a PENDING, priced (`snapshotAt`), keyed (`chargeProtocol = 1`), non-zero payment with no live claim; (2) the provider call, outside any transaction, with a 20s local timeout; (3) `finalizeClaim`, conditional on `claimToken` and PENDING, so a stale worker changes nothing and does not notify (only the committing PAID transition notifies). The idempotency key is `ev-pay:{paymentId}:g{chargeGeneration}`, identical on every attempt, sent with the same amount/currency. Provider results are PAID, DECLINED (card error or unpayable intent only: FAILED), UNKNOWN (timeout, network, 5xx, rate limit, rejected request, in-progress, unsettled intent, provider throw, local timeout: PENDING, claim kept until it expires, never a decline) and CONFLICT (key reused with other parameters: REQUIRES_REVIEW with `PROVIDER_OUTCOME_UNKNOWN`). The replay window is 23h from `firstAttemptAt`, enforced inside the claim: past it the claim is `reconcileOnly` and no charge is started or replayed; `reconcileCharge` pays only for exactly one search result matching payment id, generation, amount, currency and `succeeded`, and anything else (none, several, mismatch, search failure) is REQUIRES_REVIEW, never a new charge. Rows with `chargeProtocol` NULL (written before 4b, legacy, zero-cost, review) are never claimable: a 4a-era PENDING row may already have been charged without a key. **Recovery (Step 4c).** The claim itself enforces, atomically and by database time, that a payment is due (`nextAttemptAt`, set by each claim to the later of lease end and a 60s·2^(n-1) backoff capped at 30 min; an unattempted obligation is due 2 min after `snapshotAt`) and has attempts left (`MAX_ATTEMPTS` = 5 per generation, the inline check-out attempt included). The inline first attempt bypasses the due time only while `attemptCount` is 0; everything later needs the schedule. `processDuePayments({limit})` (limit capped at 100; `PAYMENT_RECOVERY_BATCH_SIZE`, `PAYMENT_RECOVERY_INTERVAL_SECONDS`) first exhausts, then recovers due payments one at a time with failures isolated; selection is only a hint, the claim decides, so any number of instances may run it with no leader, and the scheduler skips a tick while its previous run is still going. `exhaustPayments` moves PENDING keyed payments with 5 attempts and no live claim to REQUIRES_REVIEW (`PROVIDER_OUTCOME_UNKNOWN`) in one transaction with an EXHAUSTED event (single-winner UPDATE, so one event). A stale worker that finishes after exhaustion changes nothing; the payment stays in review for a person. **Admin actions** (`retryPayment`, `resolvePayment`; ADMIN routes, role re-read from the database inside the transaction, Payment row locked `FOR NO KEY UPDATE`, state re-checked, conditional UPDATE and `PaymentEvent` insert in the same transaction, provider calls only before or after): `POST /api/billing/payments/:id/retry` only for FAILED, keyed (`chargeProtocol` 1) payments under `MAX_GENERATIONS` (5): generation+1, attempts reset, intent id cleared, then one inline attempt; an unknown outcome never gets a new key and pre-keyed FAILED rows are refused. `POST .../resolve`: `PAID` (unknown outcome only; `verifyCharge` must confirm payment id, generation, amount, currency and `succeeded` before the transaction, and the row is re-checked inside), `PRICE` (unpriced rows: prices the recorded `durationMinutes`/`kwhDelivered` with the rules now in force, sets only amount, currency and rule fields, once, never touching usage or `snapshotAt`; non-zero becomes PENDING and is charged once inline, zero is PAID with no provider call) and `WAIVE` (zero, PAID, note required). There is deliberately no "not charged" outcome: absence from search, elapsed time and an admin's word do not prove a charge never happened. `GET .../events` lists the audit trail. `PaymentEvent` rows are written with the change they record; a trigger blocks UPDATE, but DELETE (and table-owner access) remains possible, so the trail is an operational record, **not tamper-proof**. Refunds are Step 4d. The mock provider replays by key from process memory only: its tests prove in-process behaviour, never cross-process idempotency. Claim columns and their CHECKs (`Payment_claim_*`) are SQL-only and not in `paymentSelect`. Rows with null `snapshotAt` are legacy: never charged automatically. CHECK constraints and the snapshot trigger exist only in migration SQL. Real Stripe charging does not work (no payment method is collected). After a schema change run `npx prisma generate`.

**Check-in deadline** (one function for check-in and no-show): start + grace; if another session held the charger in that window, freed time + grace, capped at the booked end. A blocked customer, or one whose charger is OUT_OF_SERVICE at processing time, is cancelled with a "charger unavailable" notice (type `RESERVATION_NO_SHOW`, metadata `reason`), not a no-show. **Unsupported:** out-of-service periods are not stored, so an outage that ended before processing neither extends the deadline nor prevents a no-show notice.

**Charger updates** lock the charger: only check-in sets IN_USE; with an ACTIVE session it cannot be set AVAILABLE or moved (OUT_OF_SERVICE is allowed); a station move with future bookings is 409.

**One ACTIVE session per charger** is a partial unique index that exists only in migration SQL (`schema.prisma` cannot express it). Run `scripts/preflight-active-sessions.sql` before applying it to existing data.

**Booking concurrency.** The only charger lock is the Charger row (`FOR NO KEY UPDATE`, `src/utils/chargerRowLock.ts`). Lock order: Charger (ascending id) → Reservation → ChargingSession. Hold, confirm and update use `runLockingTransaction` (lock_timeout 3s, statement 5s, transaction 10s), re-read state after locking, and use `tx` for every query (a second pool connection could starve). A charger lock timeout is 409; other lock timeouts are not mapped. Cancel and delete lock only the reservation row because they only free slots; anything that takes a slot must lock the charger. One overlap rule: every status but CANCELLED blocks.

**Redis.** All reservation Redis calls go through `boundedRedis` (1s, then 503). That bounds the wait, not the command: a sent command may still run. A timed-out hold `SET` is followed by one compare-and-delete of the same value, which runs after it on the same connection; if Redis is unreachable the stray hold lasts its TTL. `hasOverlappingHold` reads only key names (`src/utils/holdKey.ts` validates them) and uses `KEYS`, acceptable while short-lived holds are nearly all Redis stores; SCAN or an index is deferred.

Availability queries (`availability.service.ts`) must account for both DB reservations (non-cancelled) and Redis holds. Nearby search uses raw SQL Haversine in `src/utils/geo.utils.ts`.

### Side effects
Most state changes call a `notify*` helper in `notifications.service.ts`. Each creates an IN_APP row and an EMAIL row, and email goes through a mock provider that just logs. Payments use `payment.provider.ts`: mock by default, Stripe only when `PAYMENT_PROVIDER=stripe` and `STRIPE_SECRET_KEY` are set.

### Schema changes
Edit `prisma/schema.prisma`, run `npm run db:migrate -- --name <name>`, and, if you add models, update the `deleteMany` order (children before parents) in both `prisma/seed.ts` and `tests/support/resetState.ts`.

`Reservation_positive_duration` (CHECK) and `Reservation_no_overlap` (GiST exclusion: same charger, `[)` `tsrange`, every status but CANCELLED) exist only in migration SQL; `schema.prisma` cannot express them and `db push` omits them. The migration needs `btree_gist` (database `CREATE`, provider allowlisting, shadow database too). Before applying it to existing data, run the read-only `scripts/preflight-reservation-constraints.sql`; never auto-repair rows. After a failed apply, confirm neither constraint exists, then `prisma migrate resolve --rolled-back`. Verify schema drift only against explicitly disposable database and shadow targets. See README "Reservation overlap constraints".

`src/utils/dbErrors.ts` maps only `Reservation_no_overlap` violations to 409, by matching Prisma's message (no error code exists); `tests/reservationConstraints.test.ts` pins that shape, so rerun it after a Prisma upgrade. `confirmReservation` retries once, in a new locking transaction, only when its insert itself deadlocked. Old Redis-locking instances and new ones do not exclude each other: deploy stop-then-start.

## Authorization: intended vs. implemented

**Intended:** ADMIN can access everything. A CUSTOMER may only read or modify their own reservations, sessions, payments and notifications.

**Implemented:** roles are enforced per route with `allowRole`, except user management and reservation access (service layer). Every role used, in `allowRole` or a service, comes from the database. Elsewhere ownership checks are ad hoc in controllers and **incomplete**. Known gaps, verified in code:
- Public registration always creates CUSTOMER. The supported way to create the first ADMIN is the operator script (`npm run bootstrap:admin`, see README; advisory lock key `724301, 1`); it rejects certificate-verification URL parameters. Admins can also grant ADMIN through the users API.
- User writes take the same advisory lock as bootstrap and check actor, stored password hash and last admin inside that transaction. Deleting a user with related records returns 409.
- New passwords go through `src/utils/password.ts` (min 8, max 72 bytes, no NUL). The error handler logs only name, code, method and path for `/api/auth`, `/api/users` and body-parser errors.
- `requireAuth` verifies HS256 only, requires `userId` and `exp`, and loads `req.user` from the database (deleted user 401, database failure 500). The token's role claim is still issued but ignored. Still open: password changes revoke no tokens, there is no logout or revocation, no `iss`/`aud`, and session and billing writes do not recheck the role inside their transactions. Admins self-registered or self-promoted keep their role until reviewed.
- `PUT /api/reservations/:id` is ADMIN only: `startTime`, `endTime`, `chargerId` (anything else is 400), CONFIRMED with no session, station derived from the charger. It locks the source and target charger rows, then the reservation row, and answers 409 if the reservation changed charger while waiting. Update, cancel and delete re-read actor and state after locking.
- Session operations lock Charger → Reservation → Session and re-read actor and state. Known limits: a notification lost after commit is never resent (no outbox), including no-show notices; review payments (including exhausted retries) need an administrator, nobody is alerted, and pre-keyed PENDING or FAILED payments are never recovered automatically, and concurrent refunds are unguarded until 4d; availability hides IN_USE chargers even for future slots; no overstay fees; confirm is not replayable.
- Hold creation and confirmation require the actor to exist. Stored holds carry a random `holdId` so compare-and-delete cannot remove an identical replacement (holds written before it lack one; they live 5 minutes).
- `prisma/seed.ts` stores plain strings, not bcrypt hashes, as `passwordHash`, so seeded users cannot log in.

Do not assume a route is ownership-safe; read its controller.

Partial pricing-rule updates no longer apply creation defaults to omitted fields. Rules already changed by that earlier bug (currency reset to USD, or a disabled rule reactivated) are not repaired: review each rule's `currency` and `isActive`. In `billing.schema.ts`, keep defaults out of the shared fields: Zod retains them through `.partial()`.

**Deployment is blocked** until these gaps are resolved (Task 04).

## Development Workflow
- Read the relevant routes, controller, service and tests before proposing changes.
- Make small, focused changes; no unrelated refactoring.
- Preserve existing API contracts (paths, request shapes, the `{ success, data | message }` envelope, status codes) unless explicitly told otherwise.
- Add a regression test in `tests/` for every bug fix.
- Report exactly which tests were run and their results; never claim untested behaviour works.
- Update this file when commands, env vars or architecture change.

## Safety Rules
- `npm test` wipes only the allowlisted test stack; `.env.test` overrides any shell `DATABASE_URL`/`REDIS_URL`. Wipe test state only through `resetState()` (`tests/support/resetState.ts`), and never loosen `src/config/testTargets.ts` to reach another target.
- `npm run db:seed` wipes the local dev database. It requires `ALLOW_DEV_SEED=1`, `NODE_ENV=development` and the exact dev target.
- Do not run independent integration test processes concurrently: they share one database and Redis. `maxWorkers: 1` only serialises a single Jest process.
- Limitation: the `prisma migrate deploy` step in `tests/support/globalSetup.ts` has no timeout.
- Never print, log or commit secrets or `.env.local`. Read `.env.example` for variable names.
- Never provision cloud resources or incur costs without explicit approval.
- Never commit, push or merge without explicit approval.
- Use `PAYMENT_PROVIDER=mock` and synthetic data for deployment exercises.
- In findings and reports, label what was verified (read or run) versus assumed.
