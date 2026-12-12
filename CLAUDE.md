# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
docker compose up -d            # start Postgres (5432) + Redis (6379); also builds/starts the app container on host port 5001
npx prisma generate             # regenerate the Prisma client after any schema.prisma change
npx prisma migrate dev          # apply migrations locally / create a new one after schema edits
npm run db:seed                 # tsx prisma/seed.ts. WIPES all tables first
npm run dev                     # ts-node-dev on src/server.ts (needs .env; copy .env.example)
npm test                        # jest --runInBand (all suites)
npx jest tests/reservations.test.ts                 # one file
npx jest tests/reservations.test.ts -t "overlapping" # one test by name
npm run build                   # production build: tsc -p tsconfig.build.json, src/ only, emits dist/
npm start                       # node dist/server.js (run npm run build first)
npx tsc                         # type-check only, src/ and tests/ (tsconfig.json has noEmit: true)
```

There is no linter configured.

**Tests are destructive integration tests.** Every suite's `beforeEach` runs `redis.flushDb()` and `prisma.<model>.deleteMany()` on every table, against whatever `DATABASE_URL`/`REDIS_URL` point to. They need live Postgres + Redis, and `tests/setup.ts` connects Redis. Never run them against a shared or remote database. Most test files sign JWTs directly with `env.JWT_SECRET` via a local `createTestToken` helper.

**Build configs:** `tsconfig.json` is the dev/test config (`noEmit: true`, includes `tests/`, `prisma/seed.ts`, `jest.config.ts`) and is used by `ts-jest` and the IDE. `tsconfig.build.json` extends it for production: `rootDir: src`, `outDir: dist`, `src/**/*` only. `tsc` does not delete stale files in `dist/`. The Dockerfile's `npm run build` + `npm run start` match this output. Swagger reads `./src/modules/**/*.routes.ts` at runtime, so `src/` must still ship with `dist/`.

## Architecture

Single Express 5 + TypeScript REST API: PostgreSQL via Prisma, Redis for reservation holds and locks. `src/server.ts` connects Redis, starts the in-process no-show scheduler (`src/jobs/noShowScheduler.ts`, a `setInterval` skipped when `NODE_ENV=test`), then listens. `src/app.ts` builds the app without listening, and tests import it directly with Supertest.

### Module pattern
Each feature in `src/modules/<name>/` has `*.routes.ts` → `*.controller.ts` → `*.service.ts`, plus `*.schema.ts` (Zod):
- **Routes** chain `requireAuth`, `allowRole(...)` (`src/middleware/auth.middleware.ts`), `validateRequest(schema, "body"|"query"|"params")`, and `asyncHandler(controller)`. Swagger docs come from JSDoc on the route files.
- **Controllers** handle HTTP concerns and read `req.user` (typed in `src/types/express.d.ts`). Ownership checks also live here, where they exist.
- **Services** hold all Prisma/Redis access and business rules. They signal errors by throwing `ApiError(status, message)` (`src/utils/ApiError.ts`). `src/middleware/error.middleware.ts` maps `ApiError` plus Prisma P2002→409 and P2025→404. Responses are `{ success, data | message }`.
- `prisma` and `redis` are singletons from `src/config/`. All env access goes through `src/config/env.ts`, which throws at import if a required var is missing.

### Reservation → session → payment lifecycle (spans several modules)
1. **Hold** (`reservations.service.ts#createReservationHold`): takes a 5s Redis lock `lock:{chargerId}`, checks DB for overlapping CONFIRMED reservations and Redis for overlapping holds (`src/utils/reservationHolds.ts`, which scans `hold:{chargerId}:*`), then stores `hold:{chargerId}:{startISO}:{endISO}` with a 300s TTL. Holds live **only in Redis**. There is no HOLD status in the DB.
2. **Confirm** (`confirmReservation`): the hold key is rebuilt from the request body, so times must match exactly. A `$transaction` re-checks overlaps and creates a CONFIRMED reservation, then the hold is deleted.
3. **Check-in** (`sessions.service.ts#checkInSession`): allowed only from `CHECK_IN_EARLY_MINUTES` before start to `NO_SHOW_GRACE_MINUTES` after. A transaction sets the charger to IN_USE and creates an ACTIVE `ChargingSession`.
4. **Check-out** (`checkOutSession`): a transaction frees the charger and marks the reservation and session COMPLETED. **Afterwards** (outside the transaction) `billing.service.ts#createPaymentForSession` picks a pricing rule (`pricing.utils.ts#findMatchingPricingRule`: station+power → station → power → global) and charges via `paymentProvider`.
5. **No-show / abort**: `processNoShowReservations` cancels CONFIRMED reservations past the grace period with no session. Admin abort cancels and frees the charger without payment.

Availability queries (`availability.service.ts`) must account for both DB reservations (non-cancelled) and Redis holds. Nearby search uses raw SQL Haversine in `src/utils/geo.utils.ts`.

### Side effects
Most state changes call a `notify*` helper in `notifications.service.ts`. Each creates an IN_APP row and an EMAIL row, and email goes through a mock provider that just logs. Payments use `payment.provider.ts`: mock by default, Stripe only when `PAYMENT_PROVIDER=stripe` and `STRIPE_SECRET_KEY` are set.

### Schema changes
Edit `prisma/schema.prisma`, run `npx prisma migrate dev --name <name>`, and update `prisma/seed.ts` and the `deleteMany` cleanup order in tests if you add models (children before parents).

## Authorization: intended vs. implemented

**Intended:** ADMIN can access everything. A CUSTOMER may only read or modify their own reservations, sessions, payments and notifications.

**Implemented:** roles are enforced per route with `allowRole`. Ownership checks are ad hoc in controllers and **incomplete**. Known gaps, verified in code:
- `POST /api/auth/register` accepts `role`, so anyone can self-register as ADMIN (`auth.schema.ts`, `auth.service.ts#registerUser`).
- `PUT /api/reservations/:id` passes the body straight to `updateReservation`. A customer can change `userId`, `chargerId` and times, and there is no overlap re-check.
- `confirmReservation` does not verify that the hold belongs to the confirming user.
- `prisma/seed.ts` stores plain strings, not bcrypt hashes, as `passwordHash`, so seeded users cannot log in.

Do not assume a route is ownership-safe; read its controller.

## Development Workflow
- Read the relevant routes, controller, service and tests before proposing changes.
- Make small, focused changes; no unrelated refactoring.
- Preserve existing API contracts (paths, request shapes, the `{ success, data | message }` envelope, status codes) unless explicitly told otherwise.
- Add a regression test in `tests/` for every bug fix.
- Report exactly which tests were run and their results; never claim untested behaviour works.
- Update this file when commands, env vars or architecture change.

## Safety Rules
- Run `npm test` and `npm run db:seed` only after confirming `DATABASE_URL` and `REDIS_URL` point to an isolated local dev or test instance. Both wipe data.
- Never print, log or commit secrets or `.env`. Read `.env.example` for variable names.
- Never provision cloud resources or incur costs without explicit approval.
- Never commit, push or merge without explicit approval.
- Use `PAYMENT_PROVIDER=mock` and synthetic data for deployment exercises.
- In findings and reports, label what was verified (read or run) versus assumed.
