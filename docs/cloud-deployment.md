# Cloud deployment (temporary AWS demonstration)

This API was deployed once to AWS to prove that the release pipeline works end to end: build and smoke-test the images in CI,
publish them by digest to a private registry, run them on a single EC2 instance behind HTTPS, and redeploy through an
approval-gated workflow. **It was a temporary, cost-limited demonstration with mock payments and synthetic data, not a
permanently hosted service.** The instance was configured to terminate itself after 72 hours, and **all of the temporary infrastructure was
decommissioned on 2026-12-18** (see [Lifecycle](#8-temporary-lifecycle-and-cost)). No endpoint from this deployment is live. Nothing here claims production readiness, high availability or
load-tested performance.

How to read the labels used throughout:

| Label | Meaning |
|---|---|
| **LIVE** | Observed on the real AWS instance or in a real GitHub Actions run |
| **MOCKED** | Covered only by offline tests that use fake `docker`, AWS or SSM commands |
| **UNVERIFIED** | Designed or assumed, but never observed |

A sanitized timeline and measurements are in [deployment/EVIDENCE.md](deployment/EVIDENCE.md).

## 1. Architecture

```mermaid
flowchart LR
  Dev[Developer push] --> V[GitHub Actions: verify<br/>guard tests + image smoke test, amd64]
  V --> P[GitHub Actions: publish<br/>environment approval]
  P -->|OIDC role, push by digest| ECR[(Private ECR repository<br/>immutable tags)]
  D[GitHub Actions: deploy-ec2<br/>manual start + environment approval] -->|OIDC role| SSM[AWS Systems Manager<br/>one pinned document]
  SSM -->|verifies host file hashes, then runs| Host
  ECR -->|pull by digest, instance role| Host
  PS[SSM Parameter Store<br/>SecureString secrets] -->|instance role| Host
  subgraph Host[One EC2 instance: Amazon Linux 2023, t3.small, Docker Compose]
    Caddy[Caddy: TLS, ports 80/443] --> App[API container]
    App --> PG[(PostgreSQL)]
    App --> RD[(Redis)]
  end
  U[HTTPS client] -->|DuckDNS name| Caddy
```

| Component | Role |
|---|---|
| EC2 (t3.small, 20 GB encrypted gp3, default VPC) | One instance; security group allowed only inbound 80 and 443; IMDSv2 required |
| Docker Compose | Four services: API, PostgreSQL 16, Redis 7, Caddy. Only Caddy publishes ports. Memory limits 512 MiB (API, PostgreSQL) and 128 MiB (Caddy, Redis); API runs as a non-root user with a read-only root filesystem and all capabilities dropped |
| ECR | Private repository holding two images (API runtime and migration), pulled by digest; tags immutable, scan on push |
| Caddy and DNS | Free DuckDNS name pointing at the instance's public address (no Elastic IP); Caddy obtained a production Let's Encrypt certificate and redirects HTTP to HTTPS |
| PostgreSQL and Redis | Containers on a private Docker network with named volumes; no published ports |
| Secrets | SSM Parameter Store SecureStrings read by the instance role at configuration time |

## 2. CI/CD

Three workflows ([`.github/workflows/`](../.github/workflows)). `publish-images` and `deploy-ec2` each have two jobs on purpose: the job that runs repository code has no AWS
access, and the job that touches AWS runs behind a protected environment. `amd64-verify` has a single job and uses no AWS access.

1. **`amd64-verify`**: native linux/amd64 verification of the images (guard suite plus the disposable-infrastructure image smoke test).
2. **`publish-images`**: `verify` (no AWS, no `id-token`) builds and smoke-tests, then `publish` (environment with a required
   reviewer) loads the saved archive, checks hashes and image IDs, assumes an IAM role through GitHub OIDC and pushes. No stored AWS keys.
3. **`deploy-ec2`**: `validate` (no AWS) checks the pinned release manifest, asks the GitHub API that the recorded publish run
   succeeded for that commit, and runs the offline test suites. `deploy` (environment with a required reviewer) assumes a separate
   OIDC role and starts **one** pinned SSM document on the one instance, then checks HTTPS from the runner.

Design choices:
- **Immutable digests.** [`deploy/aws-temp/release.json`](../deploy/aws-temp/release.json) pins the commit, the publish run and both
  manifest digests. The workflow has no digest inputs; ECR tags alone are not treated as proof that CI verified an image.
- **No arbitrary remote shell from CI.** The deploy role can start only the custom document `ev-temp-deploy` (version and content
  hash pinned in the workflow variables). Before running anything the document checks the sha256, owner and mode of the installed
  host script, both Compose files and the Caddyfile. Its parameters are pattern-validated.
- **Concurrency.** A workflow concurrency group plus a host-side lock.
- **Triggers.** Both publish and deploy ran through a temporary `push` trigger that was removed afterwards; the committed workflows are
  `workflow_dispatch` only. GitHub starts such workflows only from the default branch; they reached `main` with PR #1, so they can now be dispatched by hand, but see the next point.
- **Workflows today.** `publish-images` and `deploy-ec2` can no longer succeed: the protected environments and their variables, the OIDC roles and provider, the SSM document, the permissions boundary, the registry and the instance were deleted on 2026-12-18. Recreating the infrastructure would require restoring the approval gate (required reviewer, no admin bypass, branch rule), the scoped OIDC roles with their boundary and the pinned SSM document first; none of that exists now. `amd64-verify` needs no AWS.
- Action versions are pinned by commit SHA. They run on the deprecated Node 20 runtime (warnings visible in the screenshots); this is a known, non-blocking backlog item.

## 3. Security controls

Implemented (configuration read from the repository; runtime effect LIVE where stated in section 6):
- GitHub OIDC with exact `aud` and environment `sub` conditions; every project IAM role has a permissions boundary; the deploy role cannot run `AWS-RunShellScript`, edit documents, read parameters or use IAM/KMS (checked by **policy simulation, 33 cases**, which is not a runtime test).
- Secrets only in Parameter Store and the host's mode-600 environment file; never in git, workflow variables, command text or logs. After an image pull the registry credential is removed from the host.
- Production configuration validation (the process refuses weak or placeholder secrets, requires `PAYMENT_PROVIDER=mock`), Swagger off, fixed 404/413/400 messages, sanitized structured logs, rate limits keyed correctly behind one trusted proxy hop (see [operations.md](operations.md#production-configuration-and-process-lifecycle)).
- Encrypted root volume (AWS-managed key), IMDSv2 required with hop limit 1.

Honest limits:
- The current limitations listed in the [README](../README.md#production-readiness--known-limitations) and [engineering-design.md](engineering-design.md#current-material-limitations) still apply (for example no token revocation, ad hoc ownership checks, no real payment method). That is why only mock payments and synthetic data were used.
- The host's SSH daemon listened on port 22; only the security group (80/443) kept it unreachable, and the instance had no key pair. Access was through SSM.
- Anyone able to send an SSM command as root on the host can read what the host holds; the secrets were disposable.
- The container metadata-endpoint block is a hop-limit mitigation, not an isolation guarantee.
- ECR basic scan: 9 high findings, all in Debian base-image OS packages (none critical); accepted for a temporary mock-payment demonstration and not remediated. npm dependencies are not covered by that scan.
- Rate limiter state is in memory, so per instance.

## 4. Migrations, health checks and rollback

- **Migrations** run from a separate migration image (Prisma CLI) as a release job; the runtime image has no Prisma CLI. 15 migrations were applied during the first deployment and `migrate status` reported up to date (**LIVE**).
- **Health checks.** `/healthz` is liveness only; `/readyz` is 200 only when PostgreSQL and Redis answer and the instance is ready, otherwise 503 (also while starting or draining). Compose health checks cover the API, PostgreSQL and Redis (Caddy has none).
- **Deploy state machine** (`deploy/aws-temp/ev-remote.sh`, see [the runbook](../deploy/aws-temp/RUNBOOK_DEPLOY.md)): preflight (memory, swap, disk, remaining expiry, host lock), pull by digest, read-only migration status, app-only swap, post-checks. Every in-flight or failed state blocks the next deploy until a person clears it. Pending migrations require an operator `schema_ack` and a backup first; `schema_ack` is an assertion, not proof.
- **Rollback.** The script restores the previous app image automatically **only if no migration was applied by that run**; after a migration it never rolls back and never restores the database automatically. The live path exercised was only "no pending migrations".
- **Downtime.** The app is recreated in place, so there is a short gap while it restarts (a 70 s polling test saw one 502, about 1 s). This is **not zero-downtime**.

## 5. Monitoring

- **CloudWatch (default, 5-minute basic monitoring):** CPU, CPU credits, status checks, network, EBS. Nothing else was configured: no agent, alarms, dashboards or log groups.
- **Not available from CloudWatch without an agent:** memory, swap, disk usage, OOM events, container health and restarts, application and proxy logs. These were checked on the host with read-only commands through SSM (snapshot values in section 6).
- Two monthly cost budgets ($5 and $10) with alerts existed at account level; they are alerts, not caps.
- A hung operating system would not trigger the on-host expiry timer; the budgets and a daily manual check were the backstop.

## 6. Verification results

### Live (observed)
| Area | Result |
|---|---|
| Images | Built and smoke-tested on native amd64 CI; both published by digest after environment approval; digests listed below |
| Host | Four containers running, API/PostgreSQL/Redis healthy, 0 restarts, 0 out-of-memory events; only Caddy publishes ports; Compose resolved to exactly five digest-pinned images |
| HTTPS | Production Let's Encrypt chain verified against the system trust store (TLS 1.3, HTTP/2), certificate valid to 2027-03-17; HTTP redirects with 308; `/healthz` 200, `/readyz` 200 with database and Redis ok, about 0.1 s |
| Smoke test | `smoke-e2e.sh`: **39 passed, 0 failed** (health, validation limits, auth and role checks, station/charger/pricing, hold and conflicting hold 409, confirm, check-in, check-out, mock payment PAID for 150 cents, notifications, rate limiting behind the proxy) |
| Restart | Graceful shutdown and listening again in about 1 s; one 502 observed by 1 s polling; data persisted |
| Automated redeploy | Approval-gated same-release redeploy succeeded in about 3 minutes: validation, reviewer approval, OIDC role assumption, document version/hash check, one SSM command, one app-only recreation, public HTTPS check. Host state `verified`; database, Redis and Caddy containers unchanged |
| Resources (idle/light) | Available memory about 1.3 GiB of 1.9 GiB, swap unused, disk 23 %, average CPU about 1.7 %; container memory 6 to 58 MiB each; CPU credit balance rose from about 1 at launch to 440 of 576 |

Published release: source commit `4a44744778bd2992b4e58768cd1f7cc0a4be3ec8`; API image `sha256:55cd86613b70665721cad8e5f90b9e454a5dfef202633f310c5977f37ebd9662`; migration image `sha256:d70afb6bb38eb4e0a45b3d39e0276a0c0101571297aa9ac773a97834a6888fab`.
Runs: [publish](https://github.com/jadekhanh/ev-charging-reservation-system/actions/runs/49999565170), [amd64 verification](https://github.com/jadekhanh/ev-charging-reservation-system/actions/runs/49954728326), [deploy](https://github.com/jadekhanh/ev-charging-reservation-system/actions/runs/50225880045).

### Test evidence
Guard (unit) tests: 28 suites, 521 passed, read from the CI logs of runs 49954728326 and 49999565170. Integration tests: 23 suites, 385 passed per the developer's local runs; no log was retained, so this is not independently verified. Both are explained in [operations.md](operations.md#running-the-tests).

### Mocked only (offline tests, no AWS)
101 + 114 + 42 offline checks cover the host state machine, blocking states, rollback eligibility, backup-before-migration, config restoration, lock handling, the SSM document generator and static workflow properties.

### Unverified
- Deploying a different release (the registry held one), a live rollback, a migration-bearing deployment, host-hash refusal, lock-held refusal.
- SSM rejecting bad parameter values at runtime; the deploy role's restrictions at runtime (simulation only).
- Interrupted runs, real lock release after a kill, a migration timeout (none beyond SSM's execution limit), downgrade classification by the real migration tool; the manual recovery procedures in the runbook were never executed.
- Behavior under load (no load test), memory under real traffic, real payment processing (unsupported in this release), the expiry timer's real poweroff-to-terminate chain.

## 7. Screenshots

Captured during the demonstration (account and instance identifiers and addresses redacted).

**EC2: the single instance running, 3/3 status checks passed**
![EC2 instance list showing one t3.small instance running with 3/3 checks passed](screenshots/ec2-running.png)

**ECR: the two published images (API and migration), by commit tag and digest prefix**
![ECR repository with two images tagged by commit](screenshots/ecr-images.png)

**CI publish run: verify then publish succeeded after environment approval; the summary lists the pushed digests**
![publish-images workflow run summary](screenshots/ci-publish-success.png)

**Deploy run: validate then deploy succeeded after reviewer approval; the host result lists state `verified`, `schema=none`, and the pinned digests.** The run was started through the temporary `push` trigger shown on the page (since removed).
![deploy-ec2 workflow run summary](screenshots/cd-deploy-success.png)

**Application readiness over HTTPS: database and Redis both ok** (captured from a browser during the demonstration). The hostname in the address bar was a free DuckDNS subdomain that has been decommissioned and is no longer controlled by this project; it should not be trusted or visited.
![readiness endpoint response](screenshots/application-readiness.png)

**CloudWatch: 5-minute average CPU over three days.** The first-boot spike reached 23.55 % as a 5-minute average (the 47.5 % figure elsewhere is the 5-minute maximum); afterwards CPU stayed below about 6 %.
![CloudWatch CPU utilization graph](screenshots/cloudwatch-cpu.png)

## 8. Temporary lifecycle and cost

- **Lifecycle.** The instance was launched with a 4-hour self-termination expiry timer and instance-initiated shutdown set to terminate. After the timer logic and a reboot were verified, and with explicit approval, the expiry was extended once to 72 hours after launch (2026-12-20 08:47 UTC); it was never extended again. Teardown was planned by exact resource identifiers recorded in a private ledger (instance and volume, security group, parameters, ECR images and repository, IAM roles, instance profile, OIDC provider, SSM document, permissions boundary, GitHub environments, DNS name), followed by a read-back comparison against a pre-deployment inventory. Account-level cost budgets and AWS-managed keys were intentionally kept.
- **Decommission status (2026-12-18):** the instance was terminated explicitly (before its 72-hour deadline), and its volume, network interface and public address were confirmed gone. The security group, parameters, registry images and repository, IAM roles, instance profile, GitHub OIDC provider, deployment document, permissions boundary, SSO permission set and GitHub environments were then deleted, and the DNS name was removed. A read-only sweep of all 17 enabled regions plus account-level IAM, Identity Center and networking showed only the pre-existing resources, the two cost budgets and two free AWS-managed keys. **Not confirmed:** final billed amounts (billing data lags; to be checked in the billing console) and rotation of the DNS provider token (no rotation control was visible; the account has no domains left).
- **Cost.** About $0.028 per hour while running (compute, public IPv4, storage), roughly $2 for 72 hours, at list prices; an estimate, not billed data. Registry storage was a few cents per month.
- **Capacity.** The numbers above are idle or light-load observations on a 2 GiB instance, not capacity planning.

## 9. Known limitations

Single instance, single availability zone, no autoscaling, no managed database (PostgreSQL in a container on one volume, no automated backups), no zero-downtime deploys, in-memory rate limiting, one registry release, one live deployment path, mock payments only. See sections 3, 4 and 6 for what was and was not tested.
