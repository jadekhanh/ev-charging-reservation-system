# Cloud deployment evidence (temporary AWS demonstration)

Sanitized record of a temporary, cost-limited deployment of this API on AWS. It was written on 2026-12-18 from a private,
untracked resource ledger (not in the repository), the deployment runbook and GitHub Actions history. Account IDs, IP addresses, hostnames, resource IDs, role
ARNs, secrets and personal data are deliberately left out.

**Status:** the evidence below was collected while the infrastructure was running. The temporary infrastructure was decommissioned on
2026-12-18; see section 10.

**How to read the labels**
- **LIVE**: observed on the real AWS instance or in a real GitHub Actions run.
- **MOCKED**: covered only by offline tests with fake docker, AWS or SSM commands. Not exercised on AWS.
- **UNVERIFIED**: assumed, designed for, or not observed.

## 1. What was deployed
The Express 5 / TypeScript reservation API with PostgreSQL and Redis, packaged as digest-pinned container images, on one small
EC2 instance behind Caddy with a real Let's Encrypt certificate. Payments used the mock provider and all data was synthetic.
This was a demonstration, not a production service.

```mermaid
flowchart LR
  Dev[Developer push] --> GHA1[GitHub Actions: verify + publish images]
  GHA1 -->|OIDC role, push by digest| ECR[(Private ECR repository)]
  GHA2[GitHub Actions: deploy workflow<br/>manual approval gate] -->|OIDC role, SendCommand to one pinned SSM document| SSM[AWS Systems Manager]
  SSM --> Host
  ECR -->|pull by digest, instance role| Host
  subgraph Host[Single EC2 instance - Amazon Linux 2023, t3.small]
    Caddy[Caddy: TLS, 80/443 only] --> App[API container]
    App --> PG[(PostgreSQL)]
    App --> RD[(Redis)]
  end
  User[HTTPS client] --> Caddy
  Params[SSM Parameter Store: SecureString secrets] -->|instance role| Host
```

Design points (LIVE unless stated):
- Only Caddy publishes ports (80 and 443). The app, PostgreSQL and Redis publish nothing. The security group allowed only 80 and 443.
- Images pulled by immutable digest from a private ECR repository with immutable tags and scan on push; no registry credential left on the host after a pull.
- No long-lived AWS keys in GitHub: workflows assume IAM roles through OIDC, behind a protected GitHub environment with a required reviewer.
- IMDSv2 required, encrypted root volume, instance-initiated shutdown set to terminate, and a systemd expiry timer that powers the instance off at a fixed deadline (initially 4 hours after launch; extended once to 72 hours with explicit approval after the timer logic and a reboot were verified). The poweroff-to-terminate chain itself was never exercised before decommissioning (UNVERIFIED).
- Secrets lived in SSM Parameter Store as SecureStrings and were read by the instance role; they were never committed or placed in command text.
- All IAM roles carried a permissions boundary. The deploy role could start only one pinned custom SSM document (version and content hash pinned in the workflow), not arbitrary shell commands (checked by IAM policy simulation, 33 cases, 0 mismatches; a simulation, not runtime proof).

## 2. Timeline (UTC)
| When | Event | Label |
|---|---|---|
| 2026-12-17 | Images built, smoke-tested on native linux/amd64 in CI, published to ECR by digest ([amd64 verification run](https://github.com/jadekhanh/ev-charging-reservation-system/actions/runs/49954728326), [publish run](https://github.com/jadekhanh/ev-charging-reservation-system/actions/runs/49999565170)). An earlier amd64 verification run failed and was fixed in commit `3eb7554` | LIVE |
| 2026-12-17 08:47 | Single EC2 instance launched (t3.small, 20 GB encrypted gp3), instance identity and a 4-hour expiry timer verified; after a reboot test the expiry was extended once to 72 hours after launch | LIVE |
| 2026-12-17 ~18:30 to 19:30 | Application deployed by digest, production TLS issued, admin bootstrap, end-to-end smoke test, restart test, resource sampling | LIVE |
| 2026-12-18 ~04:20 to 04:40 | Approval-gated GitHub Actions redeploy of the same release over SSM ([deploy run](https://github.com/jadekhanh/ev-charging-reservation-system/actions/runs/50225880045)) | LIVE |
| 2026-12-18 | Read-only monitoring review and teardown planning | LIVE (read-only) |
| 2026-12-18 | Teardown and final verification (section 10) | LIVE |

## 3. Release provenance
| Item | Value |
|---|---|
| Source commit | `4a44744778bd2992b4e58768cd1f7cc0a4be3ec8` |
| Publish workflow run | [49999565170](https://github.com/jadekhanh/ev-charging-reservation-system/actions/runs/49999565170): verify (guard tests, image smoke test, export) then publish after environment approval, both success |
| API image (manifest digest) | `sha256:55cd86613b70665721cad8e5f90b9e454a5dfef202633f310c5977f37ebd9662` |
| Migration image (manifest digest) | `sha256:d70afb6bb38eb4e0a45b3d39e0276a0c0101571297aa9ac773a97834a6888fab` |
| Platform | linux/amd64, runs as non-root user |
| Basic ECR scan (OS packages only) | critical 0, high 9, medium 9, low 7, all in Debian base-image packages; accepted for a temporary mock-payment demo, not remediated. npm dependencies are not covered by this scan |
- LIVE: the digests above were pulled on the instance; the pulled image IDs equal the ECR config digests.
- UNVERIFIED: that the pushed image equals the CI smoke-tested image byte for byte. The workflow checked image IDs before pushing, but CI job logs are not readable without authentication, so this was not independently confirmed.
- The deployment workflow deploys only the release pinned in `deploy/aws-temp/release.json`; ECR tags alone are not treated as proof of CI verification.

## 4. Deployment verification
LIVE, from the instance and from outside:
- Four containers (API, PostgreSQL, Redis, Caddy) running; API, PostgreSQL and Redis with healthy status; Caddy has no health check. Zero restarts and zero out-of-memory kills.
- Compose configuration contained exactly five digest-pinned images and only Caddy published ports.
- Database migrations: 15 applied, `migrate status` up to date before the API started.
- Admin bootstrap succeeded once; a second attempt was refused as designed. The one-time admin password was removed from Parameter Store after use.
- **Final external check before teardown (2026-12-18 06:05 UTC, from a workstation, read-only):**

| Check | Result |
|---|---|
| `GET /healthz` over HTTPS | 200, `{"status":"alive"}` |
| `GET /readyz` over HTTPS | 200, database ok, redis ok |
| TLS | verified against the system trust store, TLSv1.3, HTTP/2, certificate for the single deployment hostname only |
| Certificate | Let's Encrypt production chain, valid 2026-12-17 18:20 to 2027-03-17 18:20 UTC |
| `http://` request | 308 redirect to `https://` |
| Response times | about 0.1 to 0.16 s |

## 5. Production smoke test (LIVE, synthetic data, mock payments)
`smoke-e2e.sh`: **39 passed, 0 failed.** Covered: health, readiness, documentation endpoint disabled (404), fixed 404 message, unauthenticated 401s, oversized body 413, HTTP-to-HTTPS redirect; registration and login; role checks (customer 403 on station creation and on the all-payments list); station, charger and per-kWh pricing rule creation; reservation hold 201, second hold on the same slot 409, confirm 201; check-in 201, check-out 200; the resulting payment found by session id and **PAID** with the amount computed from the pricing rule (30 cents per kWh for 5 kWh = $1.50, mock provider); in-app notifications for confirmation, check-in, check-out and payment; and rate limiting behind the proxy (the limiter counted per client address although `X-Forwarded-For` was rotated, and the first 429 came at the expected attempt).
Restart test: after a controlled app restart the API logged a graceful shutdown and listened again about 1 s later; a once-per-second public readiness poll saw 69 successes and one 502 (about 1 s); data persisted across the restart.

## 6. Automated same-release redeployment (LIVE)
[Run 50225880045](https://github.com/jadekhanh/ev-charging-reservation-system/actions/runs/50225880045): validation job (manifest check, publish-run check through the GitHub API, SSM document check, three offline test suites) succeeded; the deploy job waited at the protected environment, was approved by the reviewer, then succeeded: OIDC role assumption, identity check, document version and hash check, ECR release check, target check, one SSM command, public HTTPS check.
Host read-back afterwards: deployment state `verified`; only the API container recreated (new container id and start time); PostgreSQL, Redis and Caddy unchanged; no registry credential left; all five host file hashes unchanged; public readiness 200. **Exactly one live run.** GitHub's workflow log text was not readable without authentication; the outcome is taken from job and step conclusions plus the host read-back.

## 7. Monitoring evidence
**CloudWatch, historical** (basic 5-minute monitoring, about 20.5 h from launch to 2026-12-18 ~05:20 UTC):
- CPU average 1.65 % (hourly 0.4 to 3.0 %); one peak of 47.5 % during first boot; later peaks 13.4 % (stack start) and 7.4 % (the redeploy run).
- CPU credit balance fell to 0.77 in the launch hour (boot and image pulls nearly exhausted the launch credits), then rose about 21 per hour to 440 of a 576 maximum. Credit mode was standard, so no surplus charges.
- Status checks: 0 failures in every hour. Network: 756 MB in (mostly image pulls), 7.5 MB out. EBS balance never below 99 %.
- No alarms, log groups or CloudWatch agent metrics existed (intentional). CloudWatch does not provide memory, swap, disk usage, OOM events, container health or application logs without an agent.

**Host snapshot, current at 2026-12-18 05:17 UTC** (read-only, through SSM):
- Uptime 20 h 23 min, load average 0.5, MemAvailable 1364 MiB of 1909, swap essentially unused (zero swap-in/out since boot), root disk 23 % used, 0 kernel OOM lines, 0 system journal errors.
- Container memory: API 41 MiB of 512, PostgreSQL 43 of 512, Caddy 12 of 128, Redis 6 of 128; CPU about 0 %.
- During the smoke test: minimum available memory 1333 MiB, peak container memory API 58 MiB, PostgreSQL 45 MiB, Caddy 15 MiB, Redis 11 MiB.
- Logs reviewed with identifiers masked: no unexpected application errors; one proxy 502 during the first app start, none afterwards.
- These are idle or light-load numbers. **UNVERIFIED:** behavior under real traffic (no load test was run).

## 7b. Test evidence
- Guard (unit) tests: 28 suites, **521 passed**, read directly from the CI logs of runs [49954728326](https://github.com/jadekhanh/ev-charging-reservation-system/actions/runs/49954728326) and [49999565170](https://github.com/jadekhanh/ev-charging-reservation-system/actions/runs/49999565170).
- Integration tests: 23 suites, 385 passed according to the developer's earlier local runs. **Historical report only**: no log was retained, so it is not independently verified. A static count finds 306 `it`/`test` declarations in those files (parameterized tables expand at runtime).
- Offline deployment checks (mocked): 101 + 114 + 42 = 257. Live production smoke test: 39 of 39.

## 8. Live-tested, mocked and unverified
| Behavior | Status |
|---|---|
| Image publish, pull by digest, deploy, HTTPS, readiness, smoke test, restart, same-release automated redeploy | LIVE |
| Deploy-role restrictions (cannot run arbitrary shell, change documents, read parameters, reach other instances) | Policy simulation only (33 cases); not tested at runtime |
| Host deployment state machine: every in-flight and failed state blocks the next deploy; rollback only if no migration ran; backup before migration; never an automatic database restore | MOCKED (101 + 114 offline checks) |
| Cross-version deployment, live rollback, migration-bearing deployment, lock-held refusal, host-hash refusal, SSM parameter-pattern rejection | UNVERIFIED live (only one release existed in the registry) |
| Interrupted runs, real `flock` release after a kill, migration timeout beyond the SSM execution limit | UNVERIFIED; the runbook documents manual recovery, which was never executed |
| Downgrade or divergent-migration classification by the real migration tool | UNVERIFIED |
| Expiry timer powering the instance off and EC2 terminating it | UNVERIFIED (logic dry-run and reboot persistence tested; the real poweroff was not) |
| Real payment provider | Not supported in this release; mock only |
| Application behavior under load, security hardening beyond the documented controls, image vulnerabilities beyond the basic scan | UNVERIFIED |
Other known limits: the deploy workflow is `workflow_dispatch` only; it reached `main` with PR #1 and can be dispatched by hand, but the environments, IAM roles, SSM document and registry it needs were deleted, so it cannot succeed; a hung operating system would not trigger the expiry timer; notifications lost after commit are never resent; review payments need an administrator.

## 9. Cost
Estimated about $0.028 per hour for the instance (compute, public IPv4 and storage); a 72-hour run was budgeted at about $2. This is an estimate from list prices, not billed data. Two monthly budgets with alerts ($5 and $10) were in place; they are alerts, not spending caps. Billing data lags by hours to a day.

## 10. Decommission status
Decommissioned on 2026-12-18 (UTC), in dependency order, with a read-only check after each step:
1. DNS name deleted, then the instance terminated explicitly (about 24 hours after launch, before the 72-hour expiry). Root volume, network interface and public address confirmed gone; the volume was confirmed absent, not merely deleting.
2. Security group, five Parameter Store secrets, the two registry images by exact digest, the (empty) registry repository, instance profile, three IAM roles and the GitHub OIDC provider deleted.
3. Deployment document, permissions boundary, SSO permission set and assignment, and both GitHub environments deleted manually through the consoles. GitHub Actions history, branches and commits were kept.
4. Final sweep of all 17 enabled regions plus account-level IAM, Organizations, Identity Center, S3 bucket listing and default networking, compared with the pre-deployment inventory: nothing from this project remained.

Intentionally kept: the read-only SSO access used for verification, two monthly cost budgets, and two free AWS-managed encryption key aliases created as side effects.
**Not confirmed:** final billed amounts (billing data lags and the billing APIs were not called; to be checked in the billing console after 24 to 48 hours; the estimate is about $0.7 plus a few cents of registry storage), and rotation of the DNS provider token (the account has no domains left, but no rotation control was visible).
