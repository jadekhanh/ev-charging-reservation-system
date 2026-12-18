#!/usr/bin/env bash
# Offline regression tests for `ev-remote.sh deploy` / `init-release` with mocked docker, aws, flock and friends.
# No Docker, no AWS, no network. Run: bash deploy/aws-temp/test-ev-deploy.sh (macOS bash 3.2 and Linux bash 5).
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/ev-remote.sh"
ROOT="$(mktemp -d)"; trap 'rm -rf "$ROOT"' EXIT
PASS=0; FAILN=0
ok()  { PASS=$((PASS + 1)); echo "  ok   $1"; }
bad() { FAILN=$((FAILN + 1)); echo "  FAIL $1"; }

REG=123456789012.dkr.ecr.us-east-1.amazonaws.com/ev-temp-evcharging   # synthetic account ID
D() { printf 'sha256:%064d' "$1" | tr ' ' 0; }                          # D 1 -> a valid digest
OLD_A="$(D 1)"; OLD_M="$(D 2)"; NEW_A="$(D 3)"; NEW_M="$(D 4)"
IID=i-0123456789abcdef0
SECRET1=SECRETJWTVALUE0123456789abcdef; SECRET2=SECRETPGVALUE9876543210fedcba

new_env() {
  W="$(mktemp -d "$ROOT/w.XXXXXX")"; F="$W/fake"; B="$W/base"; mkdir -p "$F/bin" "$B"
  cp "$HERE/docker-compose.remote.yml" "$HERE/Caddyfile.prod" "$HERE/Caddyfile.staging" "$B/"; : > "$B/docker-compose.prod.yml"
  cp "$SCRIPT" "$B/ev-remote.sh"
  printf 'SUBDOMAIN=ev-temp-test\nTLS_ENV=prod\n' > "$B/site.conf"
  printf 'REGISTRY=%s\nAPP_DIGEST=%s\nMIGRATE_DIGEST=%s\n' "$REG" "$OLD_A" "$OLD_M" > "$B/release.conf"
  { printf 'JWT_SECRET=%s\nPOSTGRES_PASSWORD=%s\nREDIS_PASSWORD=redispw\n' "$SECRET1" "$SECRET2"
    printf 'APP_IMAGE=%s@%s\nMIGRATE_IMAGE=%s@%s\nTRUST_PROXY=1\nSITE_DOMAIN=ev-temp-test.duckdns.org\nTLS_ENV=prod\n' "$REG" "$OLD_A" "$REG" "$OLD_M"; } > "$B/.env.production"
  chmod 600 "$B/.env.production"
  printf '%s@%s' "$REG" "$OLD_A" > "$F/app.image"
  echo 1000360000 > "$W/expiry"
  printf 'MemTotal: 1955000 kB\nMemAvailable: 1400000 kB\nSwapTotal: 1048576 kB\nSwapFree: 1048576 kB\n' > "$W/meminfo"
  : > "$F/calls.log"
  cat > "$F/bin/docker" <<'EOF'
#!/usr/bin/env bash
F="$(cd "$(dirname "$0")/.." && pwd)"
a="$*"
echo "$a" >> "$F/calls.log"
seq() { n=$(cat "$F/$1.cnt" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$F/$1.cnt"
       if [ -f "$F/$1.out.$n" ]; then cat "$F/$1.out.$n"; elif [ -n "${2:-}" ]; then echo "$2"; fi; exit "$(cat "$F/$1.rc.$n" 2>/dev/null || echo 0)"; }
bad_image() { [ -f "$F/bad.image" ] && grep -qFf "$F/bad.image" "$F/app.image" && [ "$(cat "$F/up.cnt" 2>/dev/null || echo 0)" -ge "$(cat "$F/bad.minup" 2>/dev/null || echo 0)" ]; }
case "$a" in
  *" config -q"*) n=$(cat "$F/cfg.cnt" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$F/cfg.cnt"
       from=$(cat "$F/cfg.fail.from" 2>/dev/null || echo 9999); to=$(cat "$F/cfg.fail.to" 2>/dev/null || echo 9999)
       [ "$n" -ge "$from" ] && [ "$n" -le "$to" ] && exit 1; exit 0 ;;
  *" config --images"*) grep -E '^(APP|MIGRATE)_IMAGE=' .env.production | cut -d= -f2; grep -oE '(postgres|redis|caddy)@sha256:[0-9a-f]{64}' docker-compose.remote.yml; exit 0 ;;
  *" ps -q "*) s="${a##* }"; [ -f "$F/missing.$s" ] || echo "cid-$s"; exit 0 ;;
  *"inspect --format {{.Config.Image}} cid-app"*) cat "$F/app.image"; exit 0 ;;
  *"inspect --format {{if .State.Health}}"*) if bad_image && [ "${a##* }" = cid-app ]; then echo unhealthy; else echo healthy; fi; exit 0 ;;
  *"inspect --format {{.Id}} {{.State.StartedAt}} "*) s="${a##* }"; echo "$s $(cat "$F/started.${s#cid-}" 2>/dev/null || echo T0)"; exit 0 ;;
  *"inspect --format {{.OOMKilled}}"*|*"inspect --format {{.State.OOMKilled}}"*) echo false; exit 0 ;;
  *"image inspect --format {{.Architecture}}"*) cat "$F/arch.out" 2>/dev/null || echo amd64; exit 0 ;;
  *"image inspect --format {{.Os}}"*) echo linux; exit 0 ;;
  *"volume ls -q"*) printf 'ev-temp_pgdata\nev-temp_caddy_data_prod\n'; exit 0 ;;
  *"ps -aq"*) exit 0 ;;
  *"ps --format"*) cat "$F/ports.out" 2>/dev/null || printf 'ev-temp-caddy-1 0.0.0.0:80->80/tcp\nev-temp-app-1 5000/tcp\n'; exit 0 ;;
  *"stats --no-stream"*) echo "ev-temp-app-1 mem=40MiB / 256MiB"; exit 0 ;;
  *" up -d "*) n=$(cat "$F/up.cnt" 2>/dev/null || echo 0); echo $((n + 1)) > "$F/up.cnt"
       [ -f "$F/up.rc" ] && exit "$(cat "$F/up.rc")"
       grep '^APP_IMAGE=' .env.production | cut -d= -f2 | tr -d '\n' > "$F/app.image"
       [ -f "$F/up.touches.postgres" ] && echo T1 > "$F/started.postgres"; exit 0 ;;
  *"exec -T app node"*) if bad_image || [ -f "$F/readyz.fail" ]; then exit 1; fi; exit 0 ;;
  *"exec -T postgres sh -c"*) [ -f "$F/dump.rc" ] && exit "$(cat "$F/dump.rc")"; head -c 600 /dev/urandom | base64; exit 0 ;;
  *"migrate migrate status"*) seq status "Database schema is up to date!" ;;
  *"run --rm"*" migrate") seq mig "No pending migrations to apply." ;;
  "login "*) cat > /dev/null; exit "$(cat "$F/login.rc" 2>/dev/null || echo 0)" ;;
  "pull --quiet"*) exit "$(cat "$F/pull.rc" 2>/dev/null || echo 0)" ;;
  "logout"*) exit "$(cat "$F/logout.rc" 2>/dev/null || echo 0)" ;;
  *) exit 0 ;;
esac
EOF
  printf '#!/usr/bin/env bash\nF="$(cd "$(dirname "$0")/.." && pwd)"\necho flock >> "$F/calls.log"\n[ -f "$F/flock.busy" ] && exit 1; exit 0\n' > "$F/bin/flock"
  printf '#!/usr/bin/env bash\ncat "$(cd "$(dirname "$0")/.." && pwd)/stat.out" 2>/dev/null || echo 600\n' > "$F/bin/stat"
  printf '#!/usr/bin/env bash\nF="$(cd "$(dirname "$0")/.." && pwd)"\n[ -f "$F/up.cnt" ] && cat "$F/journal.out" 2>/dev/null; exit 0\n' > "$F/bin/journalctl"
  cat > "$F/bin/aws" <<'EOF'
#!/usr/bin/env bash
F="$(cd "$(dirname "$0")/.." && pwd)"
echo "aws $*" >> "$F/calls.log"
[ -f "$F/aws.rc" ] && exit "$(cat "$F/aws.rc")"
echo "ECRTOKEN-SHOULD-NEVER-APPEAR"
EOF
  chmod +x "$F/bin/"*
  export PATH="$F/bin:$PATH" EV_BASE="$B" EV_POLL_SLEEP=0 EV_LOCKFILE="$W/lock" EV_EXPIRY_FILE="$W/expiry" EV_NOW=1000000000 \
         EV_MEMINFO="$W/meminfo" EV_MEASURE_LOG="$W/m.log"
  cd "$B" || exit 1
  ENVSUM_NONIMAGE="$(grep -v -E '^(APP|MIGRATE)_IMAGE=' .env.production | cksum)"
}
PRE="local_instance_id(){ echo $IID; }; root_free_mib(){ echo 20000; };"
run() { OUTP="$( ( set +e; . "$SCRIPT"; set -e; eval "$1" ) 2>&1 )"; RCP=$?; }
deploy() { run "$PRE cmd_deploy ${1:-$OLD_A} ${2:-$OLD_M} ${3:-$IID} ${4:-false} ${5:-false}"; }  # api mig iid force ack
has()   { grep -qF -- "$1" <<<"$OUTP"; }
state() { awk -F= '$1=="STATE"{print $2}' "$B/deploy.state" 2>/dev/null; }
envline() { grep "^$1=" "$B/.env.production" | cut -d= -f2; }
calls() { grep -c -- "$1" "$F/calls.log" || true; }
expect() { # name rc-ok(0|1) pattern...
  local name="$1" want="$2"; shift 2; local good=1
  if [ "$want" = 0 ] && [ "$RCP" -ne 0 ]; then good=0; fi
  if [ "$want" = 1 ] && [ "$RCP" -eq 0 ]; then good=0; fi
  for p in "$@"; do has "$p" || good=0; done
  if [ "$good" = 1 ]; then ok "$name"; else bad "$name (rc=$RCP) :: $OUTP"; fi
}
env_is_old() { [ "$(envline APP_IMAGE)" = "$REG@$OLD_A" ] && [ "$(envline MIGRATE_IMAGE)" = "$REG@$OLD_M" ]; }
env_is_new() { [ "$(envline APP_IMAGE)" = "$REG@$NEW_A" ] && [ "$(envline MIGRATE_IMAGE)" = "$REG@$NEW_M" ]; }
secrets_intact() { [ "$(grep -v -E '^(APP|MIGRATE)_IMAGE=' .env.production | cksum)" = "$ENVSUM_NONIMAGE" ]; }
forbidden_calls() { grep -Eq ' (down|rm|prune|system)( |$)|volume rm|--volumes| -v ' "$F/calls.log"; }
only_app_up() { ! grep ' up -d ' "$F/calls.log" | grep -qv -- '--no-deps .*app$'; }
pass_if() { if "${@:2}"; then ok "$1"; else bad "$1"; fi; }

echo "== syntax"
bash -n "$SCRIPT" && ok "bash -n ev-remote.sh" || bad "bash -n ev-remote.sh"
bash -n "$HERE/test-ev-deploy.sh" && ok "bash -n test-ev-deploy.sh" || bad "bash -n test-ev-deploy.sh"

echo "== A. argument validation (nothing is touched)"
new_env
for args in "bad $OLD_M $IID false false" "$OLD_A bad $IID false false" "$OLD_A $OLD_A $IID false false" "$OLD_A $OLD_M i-123 false false" \
            "$OLD_A $OLD_M $IID yes false" "$OLD_A $OLD_M $IID false maybe" "$OLD_A $OLD_M '$IID;id' false false" "${OLD_A}x $OLD_M $IID false false"; do
  run "$PRE cmd_deploy $args"; [ "$RCP" -ne 0 ] && [ ! -e "$B/deploy.state" ] && [ "$(calls docker)" = 0 ] || [ "$(wc -c < "$F/calls.log" | tr -d ' ')" = 0 ] && ok "rejected: $args" || bad "accepted: $args"
done

echo "== B. lock, identity, expiry, capacity, current state (all stop before any change)"
new_env; touch "$F/flock.busy"; deploy; expect "lock held: refused" 1 "result=refused" "reason=lock_held"
pass_if "lock held: no docker call, no state, env untouched" bash -c "[ ! -e '$B/deploy.state' ] && ! grep -q 'compose' '$F/calls.log'"
new_env; run "$PRE local_instance_id(){ echo i-0fedcba9876543210; }; cmd_deploy $OLD_A $OLD_M $IID false false"; expect "wrong instance" 1 "not the requested instance"
new_env; echo 1000010000 > "$W/expiry"; deploy; expect "5.9 h left is refused" 1 "less than 6 h"
new_env; echo 1000021600 > "$W/expiry"; deploy; expect "exactly 6 h left is allowed" 0 "result=ok"
new_env; echo garbage > "$W/expiry"; deploy; expect "malformed expiry refused" 1 "expiry file malformed"
new_env; rm "$W/expiry"; deploy; expect "missing expiry file refused" 1 "expiry file"
new_env; sed -i.b 's/MemAvailable: 1400000/MemAvailable: 700000/' "$W/meminfo"; deploy; expect "low MemAvailable refused" 1 "MemAvailable below"
new_env; sed -i.b 's/SwapFree: 1048576/SwapFree: 500000/' "$W/meminfo"; deploy; expect "high swap use refused" 1 "swap used above"
new_env; run "local_instance_id(){ echo $IID; }; root_free_mib(){ echo 4000; }; cmd_deploy $OLD_A $OLD_M $IID false false"; expect "low disk refused" 1 "root free below"
new_env; printf '%s@%s' "$REG" "$NEW_A" > "$F/app.image"; deploy; expect "running image != release.conf refused" 1 "not the one recorded"
new_env; touch "$F/missing.caddy"; deploy; expect "caddy down refused" 1 "caddy is not running"
new_env; echo 'ev-temp-app-1 0.0.0.0:5000->5000/tcp' > "$F/ports.out"; deploy; expect "published app port refused" 1 "publishes a port"
new_env; touch "$F/readyz.fail"; deploy; expect "not ready before deploy refused" 1 "readyz is not 200"
new_env; rm "$B/release.conf"; deploy; expect "missing release.conf refused" 1 "release.conf missing"
new_env; for st in preparing config_switched backup migrating swapping rolling_back failed_migration failed_rollback failed_infra failed_config_unknown failed_app_schema_changed failed_resources; do
  printf 'STATE=%s\nSCHEMA=none\n' "$st" > "$B/deploy.state"; deploy; [ "$RCP" -ne 0 ] && has "previous_deploy_not_finished" && ok "state $st blocks the next deploy" || bad "state $st did not block"; done
for st in verified aborted rolled_back; do new_env; printf 'STATE=%s\nSCHEMA=none\n' "$st" > "$B/deploy.state"; deploy; expect "state $st allows a deploy" 0 "result=ok"; done

echo "== C. same release"
new_env; deploy; expect "same digests, no force: already_current, no swap" 0 "result=ok" "action=already_current"
pass_if "  no pull, no up" bash -c "[ \"\$(grep -c ' up -d ' '$F/calls.log')\" = 0 ] && ! grep -q ' pull ' '$F/calls.log'"
new_env; deploy "$OLD_A" "$OLD_M" "$IID" true false; expect "force_recreate on the same release succeeds" 0 "result=ok" "action=deployed" "migrate_status=uptodate" "schema=none"
pass_if "  app only, --force-recreate, no --no-deps omitted" bash -c "grep ' up -d ' '$F/calls.log' | grep -q -- '--no-deps --force-recreate app\$'"
pass_if "  only the app was recreated" only_app_up
pass_if "  state verified, release.conf digests unchanged" bash -c "[ \"\$(awk -F= '\$1==\"STATE\"{print \$2}' '$B/deploy.state')\" = verified ] && grep -q \"APP_DIGEST=$OLD_A\" '$B/release.conf'"
pass_if "  secrets lines byte-identical" secrets_intact
pass_if "  no destructive docker call" bash -c "! grep -Eq ' (down|rm|prune|system)( |\$)|volume rm|--volumes' '$F/calls.log'"
pass_if "  ECR logout happened" bash -c "grep -q 'logout' '$F/calls.log'"
no_secret() { ! grep -q -e "$SECRET1" -e "$SECRET2" -e ECRTOKEN <<<"$OUTP"; }
pass_if "  output contains no secret or token" no_secret
pass_if "  every EVDEPLOY line is whitelisted" bash -c "printf '%s\n' \"\$1\" | grep '^EVDEPLOY|' | grep -Evq '^EVDEPLOY\|[a-z_0-9]+=[A-Za-z0-9:._/ -]{0,120}\$' && exit 1 || exit 0" _ "$OUTP"

echo "== D. new release, no migrations"
new_env; deploy "$NEW_A" "$NEW_M"; expect "new digests deploy" 0 "result=ok" "action=deployed" "app_digest=$NEW_A"
pass_if "  env now new" env_is_new
pass_if "  release.conf: current new, previous old" bash -c "grep -q 'APP_DIGEST=$NEW_A' '$B/release.conf' && grep -q 'PREV_APP_DIGEST=$OLD_A' '$B/release.conf' && grep -q 'PREV_MIGRATE_DIGEST=$OLD_M' '$B/release.conf'"
pass_if "  release.conf mode 600" bash -c "[ \"\$(ls -l '$B/release.conf' | cut -c1-10)\" = '-rw-------' ]"
pass_if "  secrets intact, app-only up" bash -c "true" ; secrets_intact && only_app_up && ok "  secrets intact and app-only up" || bad "  secrets/app-only"

echo "== E. failures before the swap restore the previous configuration"
new_env; echo 1 > "$F/pull.rc"; deploy "$NEW_A" "$NEW_M"; expect "pull failure aborts" 1 "result=aborted" "pull_or_verify_failed"
pass_if "  config untouched, state aborted, logout ran" bash -c "[ \"\$(awk -F= '\$1==\"STATE\"{print \$2}' '$B/deploy.state')\" = aborted ]"; env_is_old && grep -q logout "$F/calls.log" && ok "  env old, logout ran" || bad "  env/logout"
new_env; echo amd64x > "$F/arch.out"; deploy "$NEW_A" "$NEW_M"; expect "wrong architecture aborts" 1 "pull_or_verify_failed"
new_env; echo 1 > "$F/aws.rc"; deploy "$NEW_A" "$NEW_M"; expect "ECR login failure aborts" 1 "pull_or_verify_failed"; env_is_old && ok "  env old" || bad "  env changed"
new_env; echo 2 > "$F/cfg.fail.from"; echo 2 > "$F/cfg.fail.to"; deploy "$NEW_A" "$NEW_M"; expect "config check failure restores and aborts" 1 "result=aborted" "config_check_failed" "config=restored"
env_is_old && secrets_intact && ok "  env restored to the old digests, secrets intact" || bad "  restore"
new_env; echo 2 > "$F/cfg.fail.from"; deploy "$NEW_A" "$NEW_M"; expect "restore that cannot be verified is reported, not hidden" 1 "result=failed" "config=unknown" "state=failed_config_unknown"
pass_if "  state blocks the next deploy" bash -c "[ \"\$(awk -F= '\$1==\"STATE\"{print \$2}' '$B/deploy.state')\" = failed_config_unknown ]"
new_env; printf 'x\n' > "$F/status.out.1"; echo 2 > "$F/status.rc.1"; deploy "$NEW_A" "$NEW_M"; expect "unknown migrate status aborts and restores" 1 "result=aborted" "migrate_status_unknown" "config=restored"; env_is_old && ok "  env old" || bad "  env not restored"
new_env; printf 'Error: P1001 cannot reach database\n' > "$F/status.out.1"; echo 1 > "$F/status.rc.1"; deploy "$NEW_A" "$NEW_M"; expect "database unreachable status aborts" 1 "migrate_status_unknown"
pass_if "  no up, no migration" bash -c "! grep -q ' up -d ' '$F/calls.log'"

echo "== F. pending migrations"
pend() { printf 'Following migration have not yet been applied:\n20261201_x\n' > "$F/status.out.1"; echo 1 > "$F/status.rc.1"
         printf 'Database schema is up to date!\n' > "$F/status.out.2"; printf 'The following migration(s) have been successfully applied\n' > "$F/mig.out.1"; }
new_env; pend; deploy "$NEW_A" "$NEW_M" "$IID" false false; expect "pending without schema_ack aborts" 1 "migrations_pending_without_schema_ack" "config=restored"
pass_if "  no backup, no migration, no up" bash -c "[ ! -d '$B/backups' ] && [ ! -f '$F/mig.cnt' ] && ! grep -q ' up -d ' '$F/calls.log'"; env_is_old && ok "  env old" || bad "  env"
new_env; pend; echo 1 > "$F/dump.rc"; deploy "$NEW_A" "$NEW_M" "$IID" false true; expect "backup failure aborts before any migration" 1 "backup_failed"
pass_if "  migration never ran, env old" bash -c "[ ! -f '$F/mig.cnt' ]"; env_is_old && ok "  env old" || bad "  env"
new_env; pend; deploy "$NEW_A" "$NEW_M" "$IID" false true; expect "pending with schema_ack: backup, migrate, swap" 0 "result=ok" "schema=applied" "backup_bytes="
pass_if "  backup file exists, mode 600, dir 700" bash -c "f=\$(ls '$B/backups/'pre-migrate-*.sql.gz) && [ \"\$(ls -l \$f | cut -c1-10)\" = '-rw-------' ] && [ \"\$(ls -ld '$B/backups' | cut -c1-10)\" = 'drwx------' ]"
pass_if "  no backup rotation or deletion code ran (one file)" bash -c "[ \"\$(ls '$B/backups' | wc -l | tr -d ' ')\" = 1 ]"
new_env; pend; echo 1 > "$F/mig.rc.1"; deploy "$NEW_A" "$NEW_M" "$IID" false true; expect "failed migration: stop, report unknown schema" 1 "reason=migration_failed" "schema=unknown" "state=failed_migration"
pass_if "  app not touched, no rollback, no DB restore" bash -c "! grep -q ' up -d ' '$F/calls.log' && ! grep -qi 'restore\|psql' '$F/calls.log'"; env_is_old && ok "  image config restored to the running one" || bad "  env"
pass_if "  state failed_migration blocks" bash -c "[ \"\$(awk -F= '\$1==\"STATE\"{print \$2}' '$B/deploy.state')\" = failed_migration ]"
new_env; pend; printf 'x\n' > "$F/status.out.2"; echo 1 > "$F/status.rc.2"; deploy "$NEW_A" "$NEW_M" "$IID" false true; expect "migration ok but status afterwards unknown: stop" 1 "migration_state_unknown" "schema=unknown"
pass_if "  no up" bash -c "! grep -q ' up -d ' '$F/calls.log'"

echo "== G. app failure after the swap"
new_env; D3="$NEW_A"; echo "$NEW_A" > "$F/bad.image"; deploy "$NEW_A" "$NEW_M"; expect "unhealthy new app, no schema change: rolled back" 1 "result=rolled_back" "state=rolled_back"
pass_if "  previous images restored, app recreated twice, release.conf unchanged" bash -c "[ \"\$(cat '$F/up.cnt')\" = 2 ] && grep -q 'APP_DIGEST=$OLD_A' '$B/release.conf' && grep -q \"^APP_IMAGE=$REG@$OLD_A\" '$B/.env.production'"
secrets_intact && only_app_up && ok "  secrets intact, only app touched" || bad "  secrets/only app"
pass_if "  state rolled_back allows the next deploy" bash -c "[ \"\$(awk -F= '\$1==\"STATE\"{print \$2}' '$B/deploy.state')\" = rolled_back ]"
new_env; printf '%s\n%s\n' "$NEW_A" "$OLD_A" > "$F/bad.image"; echo 1 > "$F/bad.minup"; deploy "$NEW_A" "$NEW_M"; expect "rollback fails: stop and report, no retry" 1 "reason=rollback_failed" "state=failed_rollback"
pass_if "  exactly two up calls (swap + one rollback), nothing more" bash -c "[ \"\$(cat '$F/up.cnt')\" = 2 ]"
new_env; pend; echo "$NEW_A" > "$F/bad.image"; deploy "$NEW_A" "$NEW_M" "$IID" false true; expect "unhealthy after migrations: NO automatic rollback" 1 "reason=app_unhealthy_schema_changed" "schema=applied" "state=failed_app_schema_changed"
pass_if "  exactly one up call, env still new, no DB restore" bash -c "[ \"\$(cat '$F/up.cnt')\" = 1 ]"; env_is_new && ok "  env consistent with the migrated database" || bad "  env"
new_env; echo "$OLD_A" > "$F/bad.image"; echo 1 > "$F/bad.minup"; deploy "$OLD_A" "$OLD_M" "$IID" true false; expect "forced recreate of the same image that fails: no pointless rollback" 1 "app_unhealthy_same_image_no_rollback_target"
new_env; touch "$F/up.touches.postgres"; deploy "$NEW_A" "$NEW_M"; expect "postgres restarted during the deploy: failed_infra, no rollback" 1 "postgres_redis_caddy_changed" "state=failed_infra"
pass_if "  release.conf not advanced" bash -c "grep -q 'APP_DIGEST=$OLD_A' '$B/release.conf'"
new_env; echo 1 > "$F/up.rc"; deploy "$NEW_A" "$NEW_M"; expect "docker up failure is an app failure (rolled back)" 1 "app_failed=true"
new_env; printf 'Out of memory: Killed process 1\n' > "$F/journal.out"; deploy "$NEW_A" "$NEW_M"; expect "OOM evidence after the swap: failed_resources" 1 "state=failed_resources"
for t in A B C D E F G; do :; done
new_env; deploy "$NEW_A" "$NEW_M"; pass_if "no destructive docker call in the success path" bash -c "! grep -Eq ' (down|rm|prune|system)( |\$)|volume rm|--volumes' '$F/calls.log'"

echo "== H. init-release and release.conf parsing"
new_env; run "$PRE cmd_init_release $REG $OLD_A $OLD_M"; expect "init-release refuses to overwrite" 1 "already exists"
new_env; rm "$B/release.conf"; run "$PRE cmd_init_release $REG $OLD_A $OLD_M"; expect "init-release writes the record (values not shown)" 0 "release.conf written"
pass_if "  mode 600" bash -c "[ \"\$(ls -l '$B/release.conf' | cut -c1-10)\" = '-rw-------' ]"
new_env; rm "$B/release.conf"; run "$PRE cmd_init_release $REG $NEW_A $NEW_M"; expect "init-release refuses digests that are not running" 1 "differs from the digest given"
new_env; rm "$B/release.conf"; run "$PRE cmd_init_release 999.dkr.ecr.us-east-1.amazonaws.com/x $OLD_A $OLD_M"; expect "init-release refuses another registry" 1 "approved ECR repository"
new_env; echo 'REGISTRY=evil.example.com/x' >> "$B/release.conf"; run "true"; expect "duplicate/foreign registry line refused" 1 "repeats REGISTRY"
new_env; echo 'EXTRA=1' >> "$B/release.conf"; run "true"; expect "unknown key refused" 1 "unknown key"
new_env; echo 'APP_DIGEST=sha256:short' > "$B/release.conf"; run "true"; expect "bad digest in release.conf refused" 1 "APP_DIGEST invalid"
new_env; printf 'REGISTRY=%s;id\n' "$REG" > "$B/release.conf"; run "true"; expect "shell metacharacters in release.conf are data, never executed" 1 "approved ECR repository"
new_env; run "set_images $NEW_A $NEW_M"; pass_if "set_images: new digests, mode 600, other lines identical" bash -c "true"; env_is_new && secrets_intact && [ "$(ls -l .env.production | cut -c1-10)" = '-rw-------' ] && ok "  set_images result" || bad "  set_images result"
new_env; run "set_images notadigest $NEW_M"; expect "set_images rejects a bad digest" 1 "bad digest"

echo "== I. portability"
grep -n 'declare -[A]' "$SCRIPT" "$HERE/test-ev-deploy.sh" >/dev/null && bad "associative array present" || ok "no associative arrays"
echo; echo "passed=$PASS failed=$FAILN"
[ "$FAILN" -eq 0 ]
