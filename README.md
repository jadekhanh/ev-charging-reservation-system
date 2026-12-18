# EV Charging Reservation System

Inspired by Tesla Superchargers, this is a TypeScript/Express backend for reserving EV chargers: real-time availability, short-lived booking holds,
charging sessions, payments with idempotent retries, and notifications. It is a portfolio project built to get the hard parts right: concurrent booking,
database-enforced integrity, authorization, and safe payment handling.

> **Status.** This is a code repository, not a hosted service. The API was deployed once to AWS as a **temporary, cost-limited demonstration** (mock payments,
> synthetic data) on 2026-12-17/18 and then **decommissioned. No endpoint is live.** Real payment processing is not supported.

Developed by Phuong Khanh Tran

## Engineering highlights

| Area | What it does | Details |
|---|---|---|
| Concurrency control | Booking, confirming and updating serialize on the charger's PostgreSQL row (fixed lock order Charger → Reservation → Session, bounded lock timeouts). Redis holds expire after 5 minutes, are removed by compare-and-delete, and every Redis call is time-bounded (failure answers 503 and books nothing) | [Booking concurrency](docs/engineering-design.md#booking-concurrency-and-holds) |
| Database integrity | PostgreSQL itself rejects overlapping reservations (GiST exclusion constraint), invalid intervals, a second active session on one charger, and edits to settled payment references (trigger). These exist in migration SQL, with preflight scripts for existing data | [Migrations](docs/operations.md#migrations-and-legacy-data) |
| Authorization | Roles come from the database on every request, never from the token. User and reservation services reload the acting user; admins cannot change their own role; the last admin cannot be removed | [Security model](docs/engineering-design.md#security-model-and-limitations) |
| Payment idempotency | Check-out records the amount owed in the same transaction. Charges use database-time claim leases, one idempotency key per attempt, a 23-hour replay window, reconciliation instead of guessing, scheduled recovery, audited admin actions and full refunds | [Billing and payments](docs/engineering-design.md#billing-and-payments) |
| Production-oriented server | Fail-fast production configuration, liveness and readiness probes, graceful shutdown, sanitized structured logging, request IDs, CORS and body limits, bounded timeouts | [Operations](docs/operations.md#production-configuration-and-process-lifecycle) |
| Release engineering | Multi-stage Docker images, native amd64 CI verification, a disposable-infrastructure image smoke test, publish to a private registry by digest, and an approval-gated deployment workflow (exercised once on a temporary instance that no longer exists) | [Container release](docs/operations.md#container-release) |

## Architecture

```mermaid
flowchart LR
  C[Client] --> A[Express 5 API<br/>auth, validation, rate limit]
  A --> S[Services<br/>business rules]
  S --> PG[(PostgreSQL via Prisma<br/>row locks, constraints)]
  S --> RD[(Redis<br/>5-minute holds)]
  S --> PP[Payment provider<br/>mock]
  J[In-process jobs<br/>no-show, payment recovery] --> S
```

Each feature is a module (`routes` → `controller` → `service`, plus Zod schemas). Services hold all database and Redis access and all business rules; responses use one
`{ success, data | message }` envelope. Details: [engineering-design.md](docs/engineering-design.md#architecture).

**Core workflow:** `POST /api/reservations/hold` → `POST /api/reservations/confirm` → `POST /api/sessions/check-in` → `POST /api/sessions/:id/check-out`
(records the payment obligation and makes one charge attempt) → payment and notifications.

| Prefix | Description |
|---|---|
| `/api/auth` | Register, login, current user |
| `/api/stations`, `/api/chargers`, `/api/users` | CRUD and nested routes |
| `/api/reservations` | Hold, confirm, view, update, cancel, delete |
| `/api/availability` | Available stations, nearby search, chargers, time slots |
| `/api/sessions` | Check-in, check-out, no-shows, abort |
| `/api/billing` | Pricing rules, estimates, payments, retries, refunds |
| `/api/notifications` | List and mark as read |

All routes need a JWT except register, login, the `/healthz` and `/readyz` probes and, when Swagger is enabled, `/api-docs` ([API overview](docs/engineering-design.md#api-overview)).

## Cloud deployment (temporary, decommissioned)

The release pipeline was exercised end to end on AWS: images built and smoke-tested on amd64 in GitHub Actions, published by digest to a private ECR repository, run with Docker Compose
(API, PostgreSQL, Redis, Caddy with a Let's Encrypt certificate) on one EC2 instance, and redeployed through an approval-gated workflow that uses GitHub OIDC and a single pinned SSM document.

![GitHub Actions publish run: verify, then approved publish, with image digests](docs/screenshots/ci-publish-success.png)

| Status | What |
|---|---|
| **Live-verified** | Image publish and pull by digest; HTTPS with a verified certificate; `/healthz` and `/readyz`; a 39-check production smoke test (39 passed); a graceful restart; one approval-gated same-release redeployment; resource snapshots under light load |
| **CI-verified** | Guard test suite (28 suites, 521 tests) and the image smoke test on native amd64 |
| **Mocked only** | The host deployment state machine, rollback eligibility and migration safeguards (257 offline checks) |
| **Not tested** | Deploying a different release, live rollback, migration-bearing deployments, load or capacity, zero-downtime deployment, real payments |

All project AWS and GitHub environment resources were deleted on 2026-12-18 and a read-only sweep of all 17 enabled regions confirmed nothing from the project remained.
**Final billed amounts and rotation of the DNS provider token are unconfirmed.** The workflows are on `main` and can be dispatched by hand, but the environments, IAM roles and registry they need no longer exist.
Full write-up with architecture diagram, screenshots and limitations: [docs/cloud-deployment.md](docs/cloud-deployment.md). Sanitized evidence: [docs/deployment/EVIDENCE.md](docs/deployment/EVIDENCE.md).

## Production Readiness & Known Limitations

This code has been hardened substantially, but it is **not recommended for production use as it stands**. Current material limitations:

- **Payments:** only the mock provider is supported. The Stripe client does not collect a payment method, so real charges cannot succeed, and production configuration refuses it.
- **Sessions and tokens:** no logout or token revocation; a password change revokes nothing; tokens last one day and carry no `iss` or `aud`.
- **Authorization:** users and reservations are authorized in services; elsewhere ownership checks live in controllers and are incomplete. Do not assume a route is ownership-safe.
- **Operations:** payments in review need an administrator and nobody is alerted; a notification lost after commit is never resent (no outbox); the first-admin script cannot verify the database server certificate.
- **Scale and availability:** designed and run as a single instance; rate limiting is in memory per instance; never load-tested; deployments recreate the app container (a short gap, not zero-downtime); no automated database backups.
- **Testing:** CI runs only the unit/guard suite; the integration suites run locally.

Vulnerabilities that were found and fixed are listed in [Historical vulnerabilities that were fixed](docs/engineering-design.md#historical-vulnerabilities-that-were-fixed). Data written before those fixes may need review:
see [Legacy data reviews](docs/operations.md#legacy-data-reviews). The full limitation list is in [Current material limitations](docs/engineering-design.md#current-material-limitations).

## Testing

Jest and Supertest, against an isolated disposable PostgreSQL and Redis (`npm run test:infra:up`, then `npm test`).

| Suite | Result | Basis |
|---|---|---|
| Guard (unit) tests | 28 suites, 521 passed | Read from CI logs of runs 49954728326 and 49999565170 |
| Integration tests | 23 suites, 385 passed | Historical developer report; no retained log, not independently verified |
| Offline deployment checks | 257 (101 + 114 + 42) | Mocked, no AWS |
| Production smoke test | 39 of 39 passed | Live on AWS, synthetic data |

Static declaration counts, the evidence sources and what the suites cover: [docs/operations.md](docs/operations.md#running-the-tests).

## Tech stack

- **Language and runtime:** TypeScript, Node.js 24
- **API:** Express 5, Zod validation, JWT (HS256) with bcrypt, role-based access control, express-rate-limit, Swagger UI (development only)
- **Data:** PostgreSQL 16 with Prisma ORM, raw SQL constraints and triggers in migrations; Redis 7 for short-lived holds
- **Payments and notifications:** mock payment provider (Stripe client present but not production-ready); mock email provider
- **Testing:** Jest, Supertest, a disposable Docker test stack
- **Containers and delivery:** Docker multi-stage builds, Docker Compose, GitHub Actions (amd64 verification, image publishing, approval-gated deployment), GitHub OIDC
- **AWS (temporary demonstration):** EC2, ECR, Systems Manager (Run Command and Parameter Store), IAM with permissions boundaries, CloudWatch metrics; Caddy with Let's Encrypt for HTTPS

## Quick start

Requires Node.js, Docker and Docker Compose. Full instructions and every environment variable: [docs/operations.md](docs/operations.md#local-setup).

```
cp .env.example .env.local        # set JWT_SECRET (for example: openssl rand -hex 32); do not name the file .env
npm install
docker compose --env-file .env.local up -d postgres redis
npx prisma generate
npm run db:migrate
npm run dev                       # http://localhost:5000 (the full Compose stack, with its own app container, uses 5001)
```

The development seed (`ALLOW_DEV_SEED=1 npm run db:seed`) wipes all tables and creates users that cannot log in; register through `POST /api/auth/register`.

## Documentation

| Document | Contents |
|---|---|
| [docs/engineering-design.md](docs/engineering-design.md) | Architecture, authorization and security model, fixed vulnerabilities, concurrency, session and billing rules, payment idempotency and refunds, data model |
| [docs/operations.md](docs/operations.md) | Setup, configuration, probes and shutdown, observability, migrations and legacy-data reviews, first administrator, container release, test evidence |
| [docs/cloud-deployment.md](docs/cloud-deployment.md) | The temporary AWS deployment: architecture, CI/CD, security, verification results, screenshots, lifecycle, limitations |
| [docs/deployment/EVIDENCE.md](docs/deployment/EVIDENCE.md) | Sanitized timeline, release provenance, measurements and decommission record |
| [deploy/aws-temp/RUNBOOK_DEPLOY.md](deploy/aws-temp/RUNBOOK_DEPLOY.md) | Historical operator runbook and manual recovery procedures for the deployment tooling |
| [CLAUDE.md](CLAUDE.md) | Contributor and agent guide: commands, architecture notes, safety rules |

Section names referenced elsewhere in the repository: **Release** and **Reservation overlap constraints** → [Migrations and legacy data](docs/operations.md#migrations-and-legacy-data) and [Container release](docs/operations.md#container-release);
**First administrator** → [docs/operations.md](docs/operations.md#first-administrator); **Production configuration** and **Observability** →
[docs/operations.md](docs/operations.md#production-configuration-and-process-lifecycle).
