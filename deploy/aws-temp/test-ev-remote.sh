#!/usr/bin/env bash
# Local regression checks for ev-remote.sh with mocked commands. No Docker, no AWS, no network.
# Run: bash deploy/aws-temp/test-ev-remote.sh   (works with macOS bash 3.2 and Linux bash 5)
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/ev-remote.sh"
ROOT="$(mktemp -d)"; trap 'rm -rf "$ROOT"' EXIT
PASS=0; FAILN=0
T_REG=123456789012.dkr.ecr.us-east-1.amazonaws.com/ev-temp-evcharging   # synthetic account ID
T_APP=sha256:55cd86613b70665721cad8e5f90b9e454a5dfef202633f310c5977f37ebd9662
T_MIG=sha256:d70afb6bb38eb4e0a45b3d39e0276a0c0101571297aa9ac773a97834a6888fab
ok()   { PASS=$((PASS + 1)); echo "  ok   $1"; }
bad()  { FAILN=$((FAILN + 1)); echo "  FAIL $1"; }

# fresh sandbox per test: $W = base dir, $F = fake state, fakes on PATH
new_env() {
  W="$(mktemp -d "$ROOT/w.XXXXXX")"; F="$W/fake"; mkdir -p "$F/bin" "$W/base"
  cp "$HERE/Caddyfile.staging" "$HERE/Caddyfile.prod" "$HERE/docker-compose.remote.yml" "$W/base/"
  : > "$W/base/docker-compose.prod.yml"
  printf 'SUBDOMAIN=ev-temp-test\nTLS_ENV=staging\n' > "$W/base/site.conf"
  printf 'REGISTRY=%s\nAPP_DIGEST=%s\nMIGRATE_DIGEST=%s\n' "$T_REG" "$T_APP" "$T_MIG" > "$W/base/release.conf"
  cat > "$F/bin/docker" <<'EOF'
#!/usr/bin/env bash
F="$(cd "$(dirname "$0")/.." && pwd)"
a="$*"
seq() { n=$(cat "$F/$1.cnt" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$F/$1.cnt"
       [ -f "$F/$1.out.$n" ] && cat "$F/$1.out.$n"; exit "$(cat "$F/$1.rc.$n" 2>/dev/null || echo 0)"; }
case "$a" in
  *"--profile release config -q"*) exit "$(cat "$F/cfgq.rc" 2>/dev/null || echo 0)" ;;
  *"config -q"*) exit "$(cat "$F/cfgq.rc" 2>/dev/null || echo 0)" ;;
  *"--profile release config --images"*) echo "$a" >> "$F/calls.log"; [ -f "$F/images.out" ] && cat "$F/images.out"; exit "$(cat "$F/images.rc" 2>/dev/null || echo 0)" ;;
  *"config --images"*) echo "$a" >> "$F/calls.log"; [ -f "$F/images.out" ] && grep -v 'sha256:d70afb6b' "$F/images.out"; exit 0 ;;   # without the profile Compose omits the migrate service
  *"exec -T postgres"*) cat >> "$F/psql.stdin"; [ -f "$F/psql.out" ] && cat "$F/psql.out"; exit "$(cat "$F/psql.rc" 2>/dev/null || echo 0)" ;;
  *"migrate migrate status"*) seq status ;;
  *"run --rm"*"--entrypoint node app"*) echo "ADMIN_PASSWORD seen? $([ -n "${ADMIN_PASSWORD:-}" ] && echo yes || echo no)" > "$F/bootstrap.env"; seq boot ;;
  *"run --rm"*" migrate") seq deploy ;;
  *"stats"*) [ -f "$F/stats.out" ] && cat "$F/stats.out"; exit "$(cat "$F/stats.rc" 2>/dev/null || echo 0)" ;;
  *"ps -aq"*) cat "$F/ids.out" 2>/dev/null; exit "$(cat "$F/ids.rc" 2>/dev/null || echo 0)" ;;
  *"inspect --format {{.State.OOMKilled}}"*) cat "$F/oomkilled.out" 2>/dev/null || echo false; exit "$(cat "$F/inspect.rc" 2>/dev/null || echo 0)" ;;
  *"inspect --format {{.Name}}"*) echo /victim ;;
  *) exit 0 ;;
esac
EOF
  cat > "$F/bin/stat" <<'EOF'
#!/usr/bin/env bash
cat "$(cd "$(dirname "$0")/.." && pwd)/stat.out" 2>/dev/null || echo 600
EOF
  cat > "$F/bin/journalctl" <<'EOF'
#!/usr/bin/env bash
F="$(cd "$(dirname "$0")/.." && pwd)"
cat "$F/journal.out" 2>/dev/null
exit "$(cat "$F/journal.rc" 2>/dev/null || echo 0)"
EOF
  # aws: returns $F/param.<name> when present, else fails like AccessDenied (prints no value)
  cat > "$F/bin/aws" <<'EOF'
#!/usr/bin/env bash
F="$(cd "$(dirname "$0")/.." && pwd)"
name=""; while [ $# -gt 0 ]; do [ "$1" = --name ] && name="$2"; shift; done
f="$F/param.$(basename "$name")"
[ -f "$f" ] || { echo "AccessDenied" >&2; exit 254; }
cat "$f"
EOF
  # curl: records that a config file was used; scenario in curl.mode. In mode "leak" it prints the token like a verbose error would.
  cat > "$F/bin/curl" <<'EOF'
#!/usr/bin/env bash
F="$(cd "$(dirname "$0")/.." && pwd)"
cfg=""; out=""; while [ $# -gt 0 ]; do case "$1" in -K) cfg="$2"; shift;; -o) out="$2"; shift;; esac; shift; done
echo "argv-clean" > "$F/curl.ran"
tok="$(grep -o 'token=[^&"]*' "$cfg" | head -1)"
case "$(cat "$F/curl.mode" 2>/dev/null || echo ok)" in
  ok)   printf 'OK' > "$out"; printf '200'; exit 0 ;;
  ko)   printf 'KO' > "$out"; printf '200'; exit 0 ;;
  http) printf 'x' > "$out"; printf '503'; exit 0 ;;
  leak) echo "curl: (22) The requested URL returned error: https://www.duckdns.org/update?domains=x&$tok" >&2
        printf 'error body %s' "$tok" > "$out"; printf '000'; exit 22 ;;
esac
EOF
  chmod +x "$F/bin/"*
  export PATH="$F/bin:$PATH" EV_BASE="$W/base" EV_POLL_SLEEP=0 EV_CADDY_SLEEP=0
  cd "$W/base" || exit 1
}

# run a snippet in a subshell that sources the script; captures output and status
run() { OUTP="$( ( set +e; . "$SCRIPT"; set -e; eval "$1" ) 2>&1 )"; RCP=$?; }
expect_fail() { # name snippet [pattern]
  run "$2"
  if [ "$RCP" -ne 0 ] && { [ -z "${3:-}" ] || grep -q -- "$3" <<<"$OUTP"; }; then ok "$1"; else bad "$1 (rc=$RCP) :: $OUTP"; fi
}
expect_pass() { # name snippet [pattern]
  run "$2"
  if [ "$RCP" -eq 0 ] && { [ -z "${3:-}" ] || grep -q -- "$3" <<<"$OUTP"; }; then ok "$1"; else bad "$1 (rc=$RCP) :: $OUTP"; fi
}
no_leak() { # name secret
  if grep -q -- "$2" <<<"$OUTP"; then bad "$1 leaked a secret"; else ok "$1"; fi
}

echo "== syntax"
bash -n "$SCRIPT" && ok "bash -n ev-remote.sh" || bad "bash -n ev-remote.sh"
bash -n "$HERE/test-ev-remote.sh" && ok "bash -n test-ev-remote.sh" || bad "bash -n test-ev-remote.sh"

echo "== 1. digests"
new_env
expect_pass "both digests valid" 'validate_digests'
grep -Eq '[0-9]{12}' "$SCRIPT" && bad "a 12-digit (account-like) number is in ev-remote.sh" || ok "no account-like number in ev-remote.sh"
grep -Eq 'sha256:[0-9a-f]{64}' "$SCRIPT" && bad "a digest is hardcoded in ev-remote.sh" || ok "no digest hardcoded in ev-remote.sh"
expect_fail "placeholder digest rejected" 'MIGRATE_DIGEST=sha256:d70afb6b0b8f22c1a9bc5d6e9b0b4c6f0ee7a5d3d8b3f8c9d0f0e1a2b3c4d5e6x; validate_digests' "MIGRATE_DIGEST"
expect_fail "short digest rejected" 'APP_DIGEST=sha256:abc; validate_digests' "APP_DIGEST"
expect_fail "identical digests rejected" 'MIGRATE_DIGEST=$APP_DIGEST; validate_digests' "differ"

echo "== 2. Caddyfile checks"
new_env
expect_pass "prod accepted although a comment mentions acme_ca" 'cmd_configure ev-temp-test prod' "tls=prod"
grep -q 'acme_ca' "$W/base/Caddyfile.prod" && ok "(prod file really contains the word in a comment)" || bad "prod file has no acme_ca comment, test is vacuous"
printf '{\n\tacme_ca https://acme-staging-v02.api.letsencrypt.org/directory\n}\n' > "$W/base/Caddyfile.prod"
expect_fail "prod with a real acme_ca directive rejected" 'cmd_configure ev-temp-test prod' "must not set acme_ca"
printf '{\n\t# acme_ca https://acme-staging-v02.api.letsencrypt.org/directory\n}\n' > "$W/base/Caddyfile.staging"
expect_fail "staging with only a commented acme_ca rejected" 'cmd_configure ev-temp-test staging' "staging CA"
cp "$HERE/Caddyfile.staging" "$W/base/Caddyfile.staging"
expect_pass "real staging file accepted" 'cmd_configure ev-temp-test staging' "tls=staging"
expect_fail "bad subdomain rejected" 'cmd_configure "Bad_Name" staging' "bad subdomain"

echo "== 3. empty-database query"
new_env
echo 0 > "$F/psql.out"
expect_pass "zero tables passes" 'cmd_empty_check' "0 tables"
grep -q "table_schema = 'public'" "$F/psql.stdin" && ok "SQL sent on stdin with intact single quotes" || bad "SQL not intact: $(cat "$F/psql.stdin")"
grep -q '\$\$' "$F/psql.stdin" && bad "SQL contains \$\$" || ok "no \$\$ in the SQL"
echo 3 > "$F/psql.out"; expect_fail "3 tables rejected" 'cmd_empty_check' "not empty"
echo 1 > "$F/psql.rc"; echo 0 > "$F/psql.out"; expect_fail "psql failure rejected even if it printed 0" 'cmd_empty_check' "query failed"
echo 0 > "$F/psql.rc"; echo "ERROR: boom" > "$F/psql.out"; expect_fail "non-integer answer rejected" 'cmd_empty_check' "non-integer"
: > "$F/psql.out"; expect_fail "empty answer rejected" 'cmd_empty_check' "non-integer"

echo "== 4. migration status and deploy"
new_env
P_TXT=$'Datasource "db": PostgreSQL database "ev_charging", schema "public" at "postgres:5432"\n\n4 migrations found in prisma/migrations\n\nFollowing migrations have not yet been applied:\n2026_a\n2026_b\n\nTo apply migrations in development run prisma migrate dev.'
U_TXT=$'4 migrations found in prisma/migrations\n\nDatabase schema is up to date!'
printf '%s' "$P_TXT" > "$F/status.out.1"; echo 1 > "$F/status.rc.1"
expect_pass "pending recognised (rc 1 + text)" 'migrate_status pending' "class=pending"
new_env; printf '%s' "$U_TXT" > "$F/status.out.1"; echo 0 > "$F/status.rc.1"
expect_pass "up to date recognised" 'migrate_status uptodate' "class=uptodate"
new_env; printf 'Error: P1001: Can'"'"'t reach database server at postgres:5432\n' > "$F/status.out.1"; echo 1 > "$F/status.rc.1"
expect_fail "rc 1 with a connection error is NOT 'pending'" 'migrate_status pending' "class=error"
new_env; printf '%s\nFailed migrations: x' "$P_TXT" > "$F/status.out.1"; echo 1 > "$F/status.rc.1"
expect_fail "pending text plus a failed migration is an error" 'migrate_status pending' "class=error"
new_env; printf '%s' "$U_TXT" > "$F/status.out.1"; echo 1 > "$F/status.rc.1"
expect_fail "rc 1 with up-to-date text is an error" 'migrate_status uptodate' "class=error"
new_env; printf '%s' "$P_TXT" > "$F/status.out.1"; echo 0 > "$F/status.rc.1"
expect_fail "rc 0 with pending text is an error" 'migrate_status pending' "class=error"

APPLIED=$'Applying migration `20260101_init`\n\nThe following migration(s) have been applied:\n\nmigrations/\n  └─ 20260101_init/\n\nAll migrations have been successfully applied.'
NOTHING=$'4 migrations found in prisma/migrations\n\nNo pending migrations to apply.'
good_deploy() { echo 0 > "$F/psql.out"
  printf '%s' "$P_TXT" > "$F/status.out.1"; echo 1 > "$F/status.rc.1"
  printf '%s' "$APPLIED" > "$F/deploy.out.1"; echo 0 > "$F/deploy.rc.1"; printf '%s' "$U_TXT" > "$F/status.out.2"; echo 0 > "$F/status.rc.2"
  printf '%s' "$NOTHING" > "$F/deploy.out.2"; echo 0 > "$F/deploy.rc.2"; printf '%s' "$U_TXT" > "$F/status.out.3"; echo 0 > "$F/status.rc.3"; }
new_env; good_deploy
expect_pass "deploy: empty-check, pending, apply once, then nothing, up to date" 'cmd_migrate_deploy' "second run applied nothing"
new_env; good_deploy; echo 3 > "$F/psql.out"
expect_fail "deploy refused when the database is not empty" 'cmd_migrate_deploy' "not empty"
[ ! -f "$F/deploy.cnt" ] && ok "  migration container never ran (non-empty DB)" || bad "migration ran on a non-empty DB"
new_env; good_deploy; echo 1 > "$F/psql.rc"
expect_fail "deploy refused when the empty-check query fails" 'cmd_migrate_deploy' "query failed"
[ ! -f "$F/deploy.cnt" ] && ok "  migration container never ran (failed check)" || bad "migration ran after a failed check"
new_env; good_deploy; echo oops > "$F/psql.out"
expect_fail "deploy refused when the empty-check answer is garbage" 'cmd_migrate_deploy' "non-integer"
[ ! -f "$F/deploy.cnt" ] && ok "  migration container never ran (garbage answer)" || bad "migration ran after garbage answer"
new_env; good_deploy; printf '%s' "$U_TXT" > "$F/status.out.1"; echo 0 > "$F/status.rc.1"
expect_fail "deploy refused when status is not 'pending' before deploy" 'cmd_migrate_deploy' "unexpected migrate status"
[ ! -f "$F/deploy.cnt" ] && ok "  migration container never ran (status not pending)" || bad "migration ran"
new_env; good_deploy; echo 1 > "$F/deploy.rc.1"
expect_fail "first deploy exit code 1 fails although output looks fine" 'cmd_migrate_deploy' "migrate deploy failed"
new_env; good_deploy; printf '%s' "$NOTHING" > "$F/deploy.out.1"
expect_fail "first deploy that applied nothing fails" 'cmd_migrate_deploy' "did not report applied"
new_env; good_deploy; printf '%s' "$APPLIED" > "$F/deploy.out.2"
expect_fail "second deploy that applies migrations fails" 'cmd_migrate_deploy' "second deploy"
new_env; good_deploy; echo 3 > "$F/deploy.rc.2"
expect_fail "second deploy non-zero exit fails" 'cmd_migrate_deploy' "second migrate deploy failed"
new_env; good_deploy; printf 'Error: P1001' > "$F/status.out.2"; echo 1 > "$F/status.rc.2"
expect_fail "status after deploy not up to date fails" 'cmd_migrate_deploy' "unexpected migrate status"

echo "== 5. DuckDNS"
new_env; TOKEN=0123456789abcdef0123456789abcdef; printf '%s' "$TOKEN" > "$F/param.duckdns-token"
expect_pass "success path" 'cmd_duckdns 203.0.113.9' "OK for ev-temp-test.duckdns.org"
ls -A "$W/base" | grep -q '^\.dd' && bad "temp config/body left behind" || ok "temp files removed"
echo leak > "$F/curl.mode"
expect_fail "curl failure reported by exit code only" 'cmd_duckdns 203.0.113.9' "curl exit 22"
no_leak "failure output carries no token" "$TOKEN"
no_leak "failure output carries no URL" "duckdns.org/update"
ls -A "$W/base" | grep -q '^\.dd' && bad "temp files left after failure" || ok "temp files removed after failure"
echo ko > "$F/curl.mode"; expect_fail "non-OK body rejected" 'cmd_duckdns 203.0.113.9' "did not answer OK"; no_leak "non-OK output carries no token" "$TOKEN"
echo http > "$F/curl.mode"; expect_fail "HTTP 503 rejected" 'cmd_duckdns 203.0.113.9' "HTTP 503"
echo ok > "$F/curl.mode"; expect_fail "bad ip rejected" 'cmd_duckdns "1.2.3.4;id"' "bad ip"
printf 'not hex!' > "$F/param.duckdns-token"; expect_fail "malformed token rejected without printing it" 'cmd_duckdns 203.0.113.9' "unexpected format"; no_leak "malformed token not echoed" "not hex"
rm "$F/param.duckdns-token"; expect_fail "missing parameter fails" 'cmd_duckdns 203.0.113.9' "could not read"

echo "== 6. compose image check (release profile, exact five references)"
new_env
run 'expected_images'; WANT="$OUTP"
[ "$(printf '%s\n' "$WANT" | grep -c .)" -eq 5 ] && ok "expected set has five references" || bad "expected set: $WANT"
good_images() { printf '%s\n' "$WANT" > "$F/images.out"; rm -f "$F/images.rc" "$F/cfgq.rc" "$F/calls.log"; }
good_images; expect_pass "exactly the five expected references pass" 'cmd_check' "exactly the 5 expected"
grep -q -- '--profile release config --images' "$F/calls.log" && ok "enumeration used --profile release" || bad "profile flag missing from the enumeration call"
good_images; echo 1 > "$F/images.rc"; expect_fail "enumeration failure fails" 'cmd_check' "could not enumerate"
good_images; : > "$F/images.out"; expect_fail "empty enumeration fails" 'cmd_check' "no images"
good_images; echo "postgres:16" >> "$F/images.out"; expect_fail "extra tag-only image fails" 'cmd_check' "differ"
good_images; grep -v 'sha256:d70afb6b' "$F/images.out" > "$F/i2"; mv "$F/i2" "$F/images.out"; expect_fail "four images (migrate missing) fails" 'cmd_check' "differ"
good_images; sed -i.bak '1s/[0-9a-f]\{4\}$/0000/' "$F/images.out"; expect_fail "right shape but wrong digest fails" 'cmd_check' "differ"
good_images; sed -i.bak 's#^postgres@sha256:[0-9a-f]*#postgres@sha256:'"$(printf 'f%.0s' $(seq 1 64))"'#' "$F/images.out"; expect_fail "unexpected postgres digest fails" 'cmd_check' "differ"
good_images; echo 2 > "$F/cfgq.rc"; expect_fail "config -q failure fails" 'cmd_check' "compose config invalid"
good_images; echo 644 > "$F/stat.out"; expect_fail "env file mode must be 600" 'cmd_check' "mode 600"
rm -f "$F/stat.out"

echo "== 7. secrets format (admin password is plain hex like the others)"
new_env
printf '%s' "$(printf 'ab%.0s' $(seq 1 16))" > "$F/param.admin-password"
expect_pass "32 hex chars accepted by get_hex" 'get_hex admin-password 32 >/dev/null'
printf 'Abcdef0123456789Abcdef0123456789!' > "$F/param.admin-password"
expect_fail "complexity suffix / uppercase rejected by get_hex" 'get_hex admin-password 32 >/dev/null' "unexpected format"
printf 'abcdef' > "$F/param.admin-password"; expect_fail "too short rejected" 'get_hex admin-password 32 >/dev/null' "shorter"
if command -v openssl >/dev/null; then
  pw="$(openssl rand -hex 16)"; [[ "$pw" =~ ^[0-9a-f]{32}$ ]] && ok "openssl rand -hex 16 = 32 lowercase hex chars (>= 12 chars, <= 72 bytes)" || bad "openssl format"
fi
new_env
for n in jwt-secret:64 postgres-password:48 redis-password:48; do printf '%s' "$(printf 'c%.0s' $(seq 1 ${n#*:}))" > "$F/param.${n%:*}"; done
expect_pass "env file assembled" 'cmd_env' "values not shown"
[ -f "$W/base/.env.production" ] && ok ".env.production exists" || bad ".env.production missing"
no_leak "env output has no secret" "cccccccccccccccc"
grep -q '^TRUST_PROXY=1$' "$W/base/.env.production" && grep -q '^TLS_ENV=staging$' "$W/base/.env.production" && ok "TRUST_PROXY=1 and TLS_ENV present" || bad "env content"
grep -q "ev-temp-evcharging@sha256:d70afb6bb38e" "$W/base/.env.production" && ok "migrate digest from ledger in env" || bad "migrate digest"
ls -A "$W/base" | grep -Eq '^\.env\.[A-Za-z0-9]{6}$' && bad "temp env file left" || ok "temp env file removed/renamed"

echo "== 8. bootstrap passes the password by environment only"
new_env; printf '%s' "$(printf 'ab%.0s' $(seq 1 16))" > "$F/param.admin-password"
echo 0 > "$F/boot.rc.1"; echo "bootstrap output" > "$F/boot.out.1"
expect_pass "bootstrap ok" 'cmd_bootstrap' "bootstrap: exit 0"
grep -q 'yes' "$F/bootstrap.env" && ok "ADMIN_PASSWORD was in the child environment" || bad "env not passed"
no_leak "bootstrap output has no password" "abababab"
new_env; printf '%s' "$(printf 'ab%.0s' $(seq 1 16))" > "$F/param.admin-password"; echo 7 > "$F/boot.rc.1"
expect_fail "bootstrap failure reported" 'cmd_bootstrap' "exited 7"

echo "== 9. measurement stop conditions"
mem() { # avail_MiB total_MiB swapfree_MiB swaptotal_MiB
  printf 'MemTotal: %d kB\nMemAvailable: %d kB\nSwapTotal: %d kB\nSwapFree: %d kB\n' $(($2*1024)) $(($1*1024)) $(($4*1024)) $(($3*1024)) > "$W/meminfo"; }
M_OK='root_free_mib(){ echo 20000; }; '
new_env; export EV_MEASURE_LOG="$W/m.log" EV_MEMINFO="$W/meminfo"
mem 1400 1900 1024 1024
printf 'app mem=46.5MiB / 512MiB\npostgres mem=120MiB / 512MiB\nredis mem=4MiB / 128MiB\ncaddy mem=20MiB / 128MiB\n' > "$F/stats.out"
expect_pass "healthy samples pass and report minima/peaks" "$M_OK cmd_measure idle 2 0" "min MemAvailable=1400"
grep -q 'container peak postgres = 120.0 MiB' <<<"$OUTP" && ok "container peaks reported" || bad "container peaks: $OUTP"
grep -q 'max swap used=0 MiB' <<<"$OUTP" && grep -q 'kernel OOM lines=0' <<<"$OUTP" && ok "swap and OOM evidence reported" || bad "report: $OUTP"
mem 250 1900 1024 1024
expect_pass "two low samples (< streak of 3) do not stop" "$M_OK cmd_measure s 2 0"
expect_fail "three consecutive low samples stop" "$M_OK cmd_measure s 3 0" "MemAvailable < 300"
mem 800 1900 200 1024; : > "$W/m.log"
expect_fail "swap above 700 MiB stops" "$M_OK cmd_measure s 5 0" "swap used 824"
[ "$(wc -l < "$W/m.log" | tr -d ' ')" = 1 ] && ok "stopped promptly: 1 of 5 samples taken" || bad "kept sampling after a breach: $(wc -l < "$W/m.log") samples"
mem 1400 1900 1024 1024
expect_fail "root free below 8 GiB stops" 'root_free_mib(){ echo 7000; }; cmd_measure s 1 0' "root free 7000"
echo "[1.2] Out of memory: Killed process 99 (node)" > "$F/journal.out"
expect_fail "kernel OOM evidence stops" "$M_OK cmd_measure s 1 0" "kernel OOM evidence"
: > "$F/journal.out"; echo c1 > "$F/ids.out"; echo true > "$F/oomkilled.out"
expect_fail "container OOMKilled stops" "$M_OK cmd_measure s 1 0" "OOMKilled"
echo false > "$F/oomkilled.out"
# a failed monitoring command must never read as healthy
echo 1 > "$F/stats.rc";   expect_fail "docker stats failure is a stop" "$M_OK cmd_measure s 1 0" "monitoring failure"; rm -f "$F/stats.rc"
: > "$F/stats.out";       expect_fail "no containers is a stop" "$M_OK cmd_measure s 1 0" "no containers"
EV_ALLOW_NO_CONTAINERS=1 expect_pass "no containers allowed only with the baseline flag" "$M_OK EV_ALLOW_NO_CONTAINERS=1 cmd_measure base 1 0"
printf 'app mem=46.5MiB / 512MiB\n' > "$F/stats.out"
echo 1 > "$F/journal.rc"; expect_fail "journalctl failure is a stop" "$M_OK cmd_measure s 1 0" "journalctl"; rm -f "$F/journal.rc"
echo 1 > "$F/ids.rc";     expect_fail "docker ps failure is a stop" "$M_OK cmd_measure s 1 0" "docker ps"; rm -f "$F/ids.rc"
echo c1 > "$F/ids.out"; echo 1 > "$F/inspect.rc"; expect_fail "docker inspect failure is a stop" "$M_OK cmd_measure s 1 0" "docker inspect"; rm -f "$F/inspect.rc"
expect_fail "empty root free reading is a stop" 'root_free_mib(){ echo; }; cmd_measure s 1 0' "root free space"
expect_fail "failing root free command is a stop" 'root_free_mib(){ return 1; }; cmd_measure s 1 0' "root free space"
printf 'MemTotal: 100 kB\n' > "$W/meminfo"
expect_fail "missing MemAvailable is a stop" "$M_OK cmd_measure s 1 0" "cannot read MemAvailable"
rm -f "$W/meminfo"; expect_fail "missing meminfo file is a stop" "$M_OK cmd_measure s 1 0" "cannot read"
expect_pass "units: GiB/KiB converted" 'to_mib 1.5GiB; echo; to_mib 2048KiB' "1536.0"

echo "== 10. portability"
grep -n 'declare -[A]' "$SCRIPT" "$HERE/test-ev-remote.sh" >/dev/null && bad "associative array present (bash 3.2 incompatible)" || ok "no associative arrays in ev-remote.sh or this test"
BASHV="$(/bin/bash -c 'echo ${BASH_VERSINFO[0]}')"; echo "  (this run: /bin/bash major version $BASHV)"

echo
echo "passed=$PASS failed=$FAILN"
[ "$FAILN" -eq 0 ]
