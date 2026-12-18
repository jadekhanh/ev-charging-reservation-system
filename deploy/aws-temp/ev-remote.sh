#!/usr/bin/env bash
# On-instance driver for the temporary EC2 deployment (Task 7.H, extended by Task 8.A). Installed by a person as
# /opt/ev-temp/ev-remote.sh (root, 750), run as root. Contains NO secret and NO account identifier. Subcommands:
# configure env duckdns pull-pinned check deps empty-check migrate-status-pending migrate-status-uptodate
# migrate-deploy app caddy status bootstrap measure init-release deploy.
# `deploy` is the only subcommand the GitHub workflow can reach (through the pinned SSM document, which verifies
# this file's sha256 BEFORE running it). See deploy/aws-temp/RUNBOOK_DEPLOY.md.
#
# Rules:
#  * never `set -x`; `set -Eeuo pipefail`; every command whose failure matters has its exit code captured
#    explicitly (run_capture), never hidden behind `|| true` or the last stage of a pipeline;
#  * secrets live only in shell variables and in 0600 files that an EXIT trap removes (restrictive permissions,
#    short life, prompt cleanup; no claim of secure erasure on SSD/APFS/EBS); never in argv, never echoed,
#    never passed to `docker compose config` without -q;
#  * output of commands that could echo a secret is not printed (DuckDNS) or is filtered.
# Testable: `source` it with EV_BASE pointing at a scratch dir and PATH containing fakes (see test-ev-remote.sh).
set -Eeuo pipefail
set +x
umask 077
export AWS_PAGER="" AWS_DEFAULT_REGION=us-east-1 LC_ALL=C

BASE="${EV_BASE:-/opt/ev-temp}"
# Host-only, non-secret release record (mode 600, written by init-release and by a successful deploy). The registry
# (it contains the account ID) and the digests never live in this tracked script.
REGISTRY=""; APP_DIGEST=""; MIGRATE_DIGEST=""; PREV_APP_DIGEST=""; PREV_MIGRATE_DIGEST=""
RELEASE_FILE="$BASE/release.conf"
SSM_PREFIX=/ev-temp
EXPECTED_IMAGE_COUNT=5   # app, migrate, postgres, redis, caddy

# agreed stop conditions for `measure`
MIN_MEMAVAIL_MIB=300; MIN_MEMAVAIL_SAMPLES=3   # MemAvailable below this for this many consecutive samples = STOP
MAX_SWAP_USED_MIB=700
MIN_ROOT_FREE_MIB=8192

TMPFILES=()
cleanup() { local f; for f in "${TMPFILES[@]:-}"; do [ -n "$f" ] && rm -f -- "$f"; done; return 0; }
trap cleanup EXIT
die() { echo "FAIL: $*" >&2; exit 1; }

is_digest() { [[ "${1:-}" =~ ^sha256:[0-9a-f]{64}$ ]]; }
validate_digests() {
  is_digest "$APP_DIGEST" || die "APP_DIGEST is not a sha256 digest"
  is_digest "$MIGRATE_DIGEST" || die "MIGRATE_DIGEST is not a sha256 digest"
  [ "$APP_DIGEST" != "$MIGRATE_DIGEST" ] || die "app and migrate digests must differ"
}

REGISTRY_RE='^[0-9]{12}\.dkr\.ecr\.us-east-1\.amazonaws\.com/ev-temp-evcharging$'

# Strict parser (never `source`d): only the five known keys, each value validated, no duplicates.
load_release() {
  [ -f "$RELEASE_FILE" ] || return 0
  local line k v seen=" "
  while IFS= read -r line || [ -n "$line" ]; do
    [[ "$line" =~ ^([A-Z_]+)=(.+)$ ]] || die "release.conf has an invalid line"
    k="${BASH_REMATCH[1]}"; v="${BASH_REMATCH[2]}"
    case "$seen" in *" $k "*) die "release.conf repeats $k" ;; esac
    seen="$seen$k "
    case "$k" in
      REGISTRY) [[ "$v" =~ $REGISTRY_RE ]] || die "release.conf REGISTRY is not the approved ECR repository"; REGISTRY="$v" ;;
      APP_DIGEST) is_digest "$v" || die "release.conf APP_DIGEST invalid"; APP_DIGEST="$v" ;;
      MIGRATE_DIGEST) is_digest "$v" || die "release.conf MIGRATE_DIGEST invalid"; MIGRATE_DIGEST="$v" ;;
      PREV_APP_DIGEST) is_digest "$v" || die "release.conf PREV_APP_DIGEST invalid"; PREV_APP_DIGEST="$v" ;;
      PREV_MIGRATE_DIGEST) is_digest "$v" || die "release.conf PREV_MIGRATE_DIGEST invalid"; PREV_MIGRATE_DIGEST="$v" ;;
      *) die "release.conf has an unknown key" ;;
    esac
  done < "$RELEASE_FILE"
}
write_release() { # atomic; current values from the variables
  [[ "$REGISTRY" =~ $REGISTRY_RE ]] || die "refusing to write release.conf: bad registry"
  is_digest "$APP_DIGEST" && is_digest "$MIGRATE_DIGEST" || die "refusing to write release.conf: bad digest"
  local tmp; tmp="$(mktemp "$BASE/.release.XXXXXX")"; TMPFILES+=("$tmp")
  {
    printf 'REGISTRY=%s\nAPP_DIGEST=%s\nMIGRATE_DIGEST=%s\n' "$REGISTRY" "$APP_DIGEST" "$MIGRATE_DIGEST"
    if is_digest "$PREV_APP_DIGEST" && is_digest "$PREV_MIGRATE_DIGEST"; then
      printf 'PREV_APP_DIGEST=%s\nPREV_MIGRATE_DIGEST=%s\n' "$PREV_APP_DIGEST" "$PREV_MIGRATE_DIGEST"
    fi
  } > "$tmp"
  chmod 600 "$tmp"; mv -- "$tmp" "$RELEASE_FILE"
}
load_release

dc() {
  docker compose -p ev-temp -f docker-compose.prod.yml -f docker-compose.remote.yml \
    --env-file .env.production "$@"
}

# run_capture cmd...: sets OUT (stdout+stderr) and RC (the command's own exit code). Never fails the script.
run_capture() {
  if OUT="$("$@" 2>&1)"; then RC=0; else RC=$?; fi
}
# show: print OUT without lines that look like URLs/credentials
show() { printf '%s\n' "$OUT" | grep -v -i -e '://' -e 'password' | sed 's/^/  | /' || true; }

# Read one SecureString with the instance role. Hex only, so nothing can inject a newline or `$` into the env file.
get_hex() { # name minlen
  local v
  v="$(aws ssm get-parameter --name "$SSM_PREFIX/$1" --with-decryption --query Parameter.Value --output text 2>/dev/null)" \
    || die "could not read parameter $1"
  [[ "$v" =~ ^[0-9a-f]+$ ]] || die "parameter $1 has an unexpected format"
  [ "${#v}" -ge "$2" ] || die "parameter $1 is shorter than $2"
  printf '%s' "$v"
}

load_site() { # sets SUBDOMAIN, TLS_ENV, SITE_DOMAIN from the non-secret site.conf
  [ -f site.conf ] || die "site.conf missing: run configure first"
  SUBDOMAIN=""; TLS_ENV=""
  # shellcheck disable=SC1091
  . ./site.conf
  [[ "$SUBDOMAIN" =~ ^[a-z0-9][a-z0-9-]{1,30}$ ]] || die "bad SUBDOMAIN"
  [[ "$TLS_ENV" == staging || "$TLS_ENV" == prod ]] || die "bad TLS_ENV"
  SITE_DOMAIN="$SUBDOMAIN.duckdns.org"
}

# a directive line, not a comment: optional indentation, then the word acme_ca, then whitespace
has_acme_ca() { grep -Eq '^[[:space:]]*acme_ca([[:space:]]|$)' "$1"; }
has_staging_acme_ca() { grep -Eq '^[[:space:]]*acme_ca[[:space:]]+https://acme-staging-v02\.api\.letsencrypt\.org/directory[[:space:]]*$' "$1"; }

cmd_configure() { # <subdomain> <staging|prod>   (non-secret)
  local sub="${1:?subdomain}" tls="${2:?staging|prod}"
  [[ "$sub" =~ ^[a-z0-9][a-z0-9-]{1,30}$ ]] || die "bad subdomain"
  [[ "$tls" == staging || "$tls" == prod ]] || die "bad TLS env"
  if [ "$tls" = prod ]; then
    if has_acme_ca Caddyfile.prod; then die "Caddyfile.prod must not set acme_ca"; fi
  else
    has_staging_acme_ca Caddyfile.staging || die "Caddyfile.staging must set the Let's Encrypt staging CA"
  fi
  printf 'SUBDOMAIN=%s\nTLS_ENV=%s\n' "$sub" "$tls" > site.conf.new && mv site.conf.new site.conf
  cp -- "Caddyfile.$tls" Caddyfile.new && mv Caddyfile.new Caddyfile
  chmod 644 Caddyfile
  echo "configured: domain=$sub.duckdns.org tls=$tls"
}

cmd_env() { # build .env.production from SecureStrings (never printed)
  load_site; validate_digests
  local jwt pg rd tmp
  jwt="$(get_hex jwt-secret 64)"; pg="$(get_hex postgres-password 48)"; rd="$(get_hex redis-password 48)"
  tmp="$(mktemp "$BASE/.env.XXXXXX")"; TMPFILES+=("$tmp")
  {
    printf 'JWT_SECRET=%s\n' "$jwt"
    printf 'POSTGRES_PASSWORD=%s\n' "$pg"
    printf 'REDIS_PASSWORD=%s\n' "$rd"
    printf 'APP_IMAGE=%s@%s\n' "$REGISTRY" "$APP_DIGEST"
    printf 'MIGRATE_IMAGE=%s@%s\n' "$REGISTRY" "$MIGRATE_DIGEST"
    printf 'TRUST_PROXY=1\n'
    printf 'SITE_DOMAIN=%s\n' "$SITE_DOMAIN"
    printf 'TLS_ENV=%s\n' "$TLS_ENV"
  } > "$tmp"
  chmod 600 "$tmp"; mv -- "$tmp" .env.production
  unset jwt pg rd
  echo ".env.production written, $(wc -l < .env.production | tr -d ' ') lines (values not shown)"
}

cmd_duckdns() { # <public-ipv4>; token passed to curl through a 0600 config file; curl output is never shown
  load_site
  local ip="${1:?public ipv4}" tok cfg bodyf code rc
  [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || die "bad ip"
  tok="$(aws ssm get-parameter --name "$SSM_PREFIX/duckdns-token" --with-decryption --query Parameter.Value --output text 2>/dev/null)" \
    || die "could not read duckdns-token"
  [[ "$tok" =~ ^[0-9a-fA-F-]{20,64}$ ]] || die "duckdns token has an unexpected format"
  cfg="$(mktemp "$BASE/.dd.XXXXXX")"; TMPFILES+=("$cfg")
  bodyf="$(mktemp "$BASE/.ddb.XXXXXX")"; TMPFILES+=("$bodyf")
  printf 'url = "https://www.duckdns.org/update?domains=%s&token=%s&ip=%s"\n' "$SUBDOMAIN" "$tok" "$ip" > "$cfg"
  unset tok
  # stderr discarded: curl diagnostics may quote the URL. Only the numeric curl exit code and HTTP status are reported.
  if code="$(curl -s --max-time 20 -K "$cfg" -o "$bodyf" -w '%{http_code}' 2>/dev/null)"; then rc=0; else rc=$?; fi
  rm -f -- "$cfg"
  [ "$rc" -eq 0 ] || die "DuckDNS request failed (curl exit $rc)"
  [ "$code" = 200 ] || die "DuckDNS returned HTTP $code"
  [ "$(tr -d '\r\n' < "$bodyf")" = OK ] || die "DuckDNS did not answer OK (body not shown)"
  rm -f -- "$bodyf"
  echo "duckdns: OK for $SITE_DOMAIN -> $ip"
}

cmd_pull_pinned() {
  validate_digests
  local ref arch
  for ref in $(grep -oE '(postgres|redis|caddy)@sha256:[0-9a-f]{64}' docker-compose.remote.yml | sort -u); do
    docker pull --quiet "$ref" >/dev/null || die "pull failed: ${ref%%@*}"
    arch="$(docker image inspect --format '{{.Architecture}}' "$ref")" || die "inspect failed: ${ref%%@*}"
    [ "$arch" = amd64 ] || die "${ref%%@*} is $arch, not amd64"
    echo "pulled ${ref%%@*} by digest, $arch"
  done
  for ref in "$REGISTRY@$APP_DIGEST" "$REGISTRY@$MIGRATE_DIGEST"; do
    docker image inspect "$ref" >/dev/null 2>&1 || die "ECR image not present locally: ${ref##*@}"
    echo "present ${ref##*@}"
  done
}

expected_images() { # the five references that must be configured: two ECR digests + three public digests from the override
  { printf '%s\n' "$REGISTRY@$APP_DIGEST" "$REGISTRY@$MIGRATE_DIGEST"
    grep -oE '(postgres|redis|caddy)@sha256:[0-9a-f]{64}' docker-compose.remote.yml; } | sort -u
}

cmd_check() { # validate only; `config -q` prints nothing on success
  load_site; validate_digests
  local mode got want n
  mode="$(stat -c %a .env.production)" || die "cannot stat .env.production"
  [ "$mode" = 600 ] || die ".env.production must be mode 600"
  # --profile release is REQUIRED: without it Compose leaves out the migrate service (4 images, not 5)
  run_capture dc --profile release config -q
  [ "$RC" -eq 0 ] || die "compose config invalid (exit $RC)"
  # enumeration failure must fail the check: capture the exit code before looking at the output
  run_capture dc --profile release config --images
  [ "$RC" -eq 0 ] || die "could not enumerate compose images (exit $RC)"
  [ -n "$OUT" ] || die "compose enumerated no images"
  got="$(printf '%s\n' "$OUT" | grep -v '^$' | sort -u)"
  want="$(expected_images)"
  n="$(printf '%s\n' "$want" | grep -c .)"
  [ "$n" -eq "$EXPECTED_IMAGE_COUNT" ] || die "expected-image list has $n entries, not $EXPECTED_IMAGE_COUNT"
  if [ "$got" != "$want" ]; then
    echo "expected:"; printf '%s\n' "$want" | sed 's/^/  /'; echo "got:"; printf '%s\n' "$got" | sed 's/^/  /'
    die "configured images differ from the five expected digest-pinned references"
  fi
  echo "compose config ok; exactly the $n expected digest-pinned images (release profile included)"
}

wait_healthy() { # service, tries (5 s apart)
  local s="$1" n="${2:-30}" i id st=none
  for ((i = 0; i < n; i++)); do
    id="$(dc ps -q "$s")" || id=""
    if [ -n "$id" ]; then
      st="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id")" || st=none
    fi
    if [ "$st" = healthy ]; then echo "$s: healthy"; return 0; fi
    sleep "${EV_POLL_SLEEP:-5}"
  done
  die "$s not healthy after $((n * 5))s (last: $st)"
}

# number of base tables in schema public. SQL goes through stdin (no shell quoting, no `$$`), the query's own
# exit code is checked (ON_ERROR_STOP), and the answer must be a plain integer.
table_count() {
  local sql="select count(*) from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'" out
  if out="$(printf '%s\n' "$sql" | dc exec -T postgres sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atq' 2>/dev/null)"; then :; else
    die "table count query failed"
  fi
  out="$(printf '%s' "$out" | tr -d '[:space:]')"
  [[ "$out" =~ ^[0-9]+$ ]] || die "table count query returned a non-integer"
  printf '%s' "$out"
}

cmd_deps() {
  dc up -d --pull never postgres redis || die "could not start postgres/redis"
  wait_healthy postgres 24; wait_healthy redis 24
  dc exec -T postgres sh -c 'pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"' || die "pg_isready failed"
  dc exec -T redis sh -c 'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli ping' || die "redis ping failed"
  echo "tables in public: $(table_count)"
}

cmd_empty_check() { # required before the FIRST migration
  local n; n="$(table_count)"
  [ "$n" = 0 ] || die "database is not empty ($n tables); the empty-database path does not apply"
  echo "database empty: 0 tables in public"
}

# `prisma migrate status` exits 1 when migrations are pending (and on errors), so classify by exit code AND text.
classify_status() { # uses RC and OUT; prints pending | uptodate | error
  if [ "$RC" -eq 0 ] && grep -q 'Database schema is up to date' <<<"$OUT"; then echo uptodate
  elif [ "$RC" -eq 1 ] && grep -qE 'have not yet been applied' <<<"$OUT" \
       && ! grep -qiE 'P1000|P1001|P1003|P3009|P3018|failed|can.t reach|Error:' <<<"$OUT"; then echo pending
  else echo error; fi
}
migrate_status() { # expect: pending | uptodate
  local expect="$1" cls
  run_capture dc run --rm --no-deps --pull never migrate migrate status
  show
  cls="$(classify_status)"
  echo "migrate status: rc=$RC class=$cls expected=$expect"
  [ "$cls" = "$expect" ] || die "unexpected migrate status (class=$cls, rc=$RC)"
}
cmd_migrate_status_pending() { migrate_status pending; }
cmd_migrate_status_uptodate() { migrate_status uptodate; }

cmd_migrate_deploy() {
  # INITIAL migration only: a successful empty-database check and a "pending" status are mandatory first.
  # Any failure here (including a failed or non-integer query) stops before the migration container runs.
  cmd_empty_check
  migrate_status pending
  # first deployment: exit code 0 AND it must report applying migrations
  run_capture dc run --rm --no-deps --pull never migrate
  show
  [ "$RC" -eq 0 ] || die "migrate deploy failed (exit $RC)"
  grep -qE 'have been (successfully )?applied' <<<"$OUT" || die "first deploy did not report applied migrations"
  grep -q 'No pending migrations to apply' <<<"$OUT" && die "first deploy reported nothing to apply"
  migrate_status uptodate
  # second deployment: exit code 0 AND it must apply nothing
  run_capture dc run --rm --no-deps --pull never migrate
  show
  [ "$RC" -eq 0 ] || die "second migrate deploy failed (exit $RC)"
  grep -q 'No pending migrations to apply' <<<"$OUT" || die "second deploy did not report 'No pending migrations to apply'"
  if grep -qE 'have been (successfully )?applied' <<<"$OUT"; then die "second deploy applied migrations"; fi
  migrate_status uptodate
  echo "migrate-deploy: applied once, second run applied nothing, status up to date"
}

cmd_app() {
  dc up -d --pull never --no-deps app || die "could not start app"
  wait_healthy app 24
  dc exec -T app node -e 'fetch("http://127.0.0.1:5000/readyz").then(r=>{console.log("readyz",r.status);process.exit(r.ok?0:1)}).catch(()=>process.exit(1))' \
    || die "readyz not 200"
}

cmd_caddy() {
  load_site
  dc up -d --pull never --force-recreate --no-deps caddy || die "could not start caddy"
  sleep "${EV_CADDY_SLEEP:-8}"
  dc ps caddy
  local id; id="$(dc ps -q caddy)" || id=""
  [ -n "$id" ] && docker logs --tail 40 "$id" 2>&1 | tail -40
  return 0
}

cmd_status() {
  dc ps
  docker ps --format '{{.Names}}  {{.Ports}}'
  ss -tlnp | awk 'NR==1 || /:(80|443|5000|5432|6379|22) /'
  free -m; swapon --show; df -h / | tail -1
}

cmd_bootstrap() { # first ADMIN; password (hex, >= 32 chars, same rule as get_hex) from SecureString into the environment only
  load_site
  local pw
  pw="$(get_hex admin-password 32)"
  export ADMIN_PASSWORD="$pw"; unset pw
  run_capture dc run --rm --no-deps --pull never \
    -e ALLOW_ADMIN_BOOTSTRAP=1 -e CONFIRM_DB_TARGET=postgres:5432/ev_charging/public \
    -e ADMIN_EMAIL=admin@example.com -e ADMIN_PASSWORD \
    --entrypoint node app dist/scripts/bootstrapAdmin.js
  unset ADMIN_PASSWORD
  show
  [ "$RC" -eq 0 ] || die "bootstrap exited $RC (check whether the admin was created before any retry)"
  echo "bootstrap: exit 0"
}

# ---- measurement with enforced stop conditions -------------------------------------------------------------
to_mib() { # "46.5MiB" | "1.2GiB" | "900KiB" | "512B" -> integer-ish MiB (awk)
  awk -v s="$1" 'BEGIN{ if (match(s,/[A-Za-z]+$/)) { u=substr(s,RSTART); v=substr(s,1,RSTART-1)+0 } else { u="B"; v=s+0 }
    if (u=="GiB"||u=="GB") v*=1024; else if (u=="KiB"||u=="kB"||u=="KB") v/=1024; else if (u=="B") v/=1048576;
    printf "%.1f", v }'
}

MEASURE_MIN_AVAIL_MIB=""; MEASURE_MAX_SWAP_MIB=0; MEASURE_MAX_USED_MIB=0; MEASURE_MIN_ROOT_MIB=""; LOW_STREAK=0
PEAKS=""
STOP_REASONS=()
meminfo_kb() { awk -v k="$1:" '$1==k {f=1; print $2} END {exit f?0:1}' "${EV_MEMINFO:-/proc/meminfo}"; }
root_free_mib() { df -Pm / | awk 'NR==2 {print $4}'; }
fmin() { awk -v a="$1" -v b="$2" 'BEGIN{print (a==""||b<a)?b:a}'; }
fmax() { awk -v a="$1" -v b="$2" 'BEGIN{print (b>a)?b:a}'; }
mon_fail() { STOP_REASONS+=("monitoring failure (treated as a stop, not as healthy): $1"); }

# evaluate one sample: $1 MemAvailable MiB, $2 swap used MiB, $3 memory used MiB, $4 root free MiB
measure_evaluate() {
  MEASURE_MIN_AVAIL_MIB="$(fmin "$MEASURE_MIN_AVAIL_MIB" "$1")"
  MEASURE_MAX_SWAP_MIB="$(fmax "$MEASURE_MAX_SWAP_MIB" "$2")"
  MEASURE_MAX_USED_MIB="$(fmax "$MEASURE_MAX_USED_MIB" "$3")"
  MEASURE_MIN_ROOT_MIB="$(fmin "$MEASURE_MIN_ROOT_MIB" "$4")"
  if awk -v a="$1" -v t="$MIN_MEMAVAIL_MIB" 'BEGIN{exit !(a<t)}'; then LOW_STREAK=$((LOW_STREAK + 1)); else LOW_STREAK=0; fi
  if [ "$LOW_STREAK" -ge "$MIN_MEMAVAIL_SAMPLES" ]; then
    STOP_REASONS+=("MemAvailable < ${MIN_MEMAVAIL_MIB} MiB for ${LOW_STREAK} consecutive samples"); fi
  if awk -v s="$2" -v t="$MAX_SWAP_USED_MIB" 'BEGIN{exit !(s>t)}'; then STOP_REASONS+=("swap used ${2} MiB > ${MAX_SWAP_USED_MIB} MiB"); fi
  if awk -v r="$4" -v t="$MIN_ROOT_FREE_MIB" 'BEGIN{exit !(r<t)}'; then STOP_REASONS+=("root free ${4} MiB < ${MIN_ROOT_FREE_MIB} MiB"); fi
}

measure_containers() { # reads "name mem=USED / LIMIT" lines on stdin, keeps the per-container maximum in PEAKS
  local name rest used cur
  while read -r name rest; do
    [ -n "$name" ] || continue
    used="${rest#mem=}"; used="${used%% *}"
    cur="$(to_mib "$used")"
    PEAKS="$(printf '%s\n%s %s\n' "$PEAKS" "$name" "$cur" | awk 'NF==2 { if (!($1 in m) || $2+0 > m[$1]+0) m[$1]=$2 } END { for (k in m) printf "%s %s\n", k, m[k] }' | sort)"
  done
}

# read one numeric kB value into the variable named by $2 (NOT via command substitution: a subshell would lose the
# failure reason and the failed read would look healthy)
read_kb() { local v; if v="$(meminfo_kb "$1" 2>/dev/null)" && [[ "$v" =~ ^[0-9]+$ ]]; then printf -v "$2" '%s' "$v"; else mon_fail "cannot read $1"; return 1; fi; }

sample_once() { # one sample; returns 1 on a monitoring failure (reason recorded)
  local avail_kb total_kb swapt_kb swapf_kb root stats
  read_kb MemAvailable avail_kb && read_kb MemTotal total_kb && read_kb SwapTotal swapt_kb && read_kb SwapFree swapf_kb || return 1
  if root="$(root_free_mib 2>/dev/null)" && [[ "$root" =~ ^[0-9]+$ ]]; then :; else mon_fail "cannot read root free space"; return 1; fi
  if stats="$(docker stats --no-stream --format '{{.Name}} mem={{.MemUsage}}' 2>/dev/null)"; then :; else mon_fail "docker stats failed"; return 1; fi
  if [ -z "$stats" ] && [ "${EV_ALLOW_NO_CONTAINERS:-0}" != 1 ]; then mon_fail "docker stats reported no containers"; return 1; fi
  local avail=$((avail_kb / 1024)) total=$((total_kb / 1024)) swapused=$(((swapt_kb - swapf_kb) / 1024))
  measure_evaluate "$avail" "$swapused" "$((total - avail))" "$root"
  [ -z "$stats" ] || measure_containers <<<"$stats"
  echo "$MEASURE_LABEL $(date -u +%FT%TZ) avail=${avail}MiB swapused=${swapused}MiB used=$((total - avail))MiB rootfree=${root}MiB" >> "${EV_MEASURE_LOG:-/var/log/ev-temp-measure.log}"
}

oom_check() { # kernel log lines above the baseline, and OOMKilled flags; failures of the checks themselves are stops
  local j n ids cid flag names=""
  if j="$(journalctl -k --no-pager 2>/dev/null)"; then
    n="$(printf '%s\n' "$j" | grep -ciE 'out of memory|oom-kill|killed process' || true)"
    OOM_LINES="$n"
    [ "$n" -le "${EV_OOM_BASELINE:-0}" ] || STOP_REASONS+=("kernel OOM evidence: $n lines (baseline ${EV_OOM_BASELINE:-0})")
  else mon_fail "journalctl -k failed"; return 1; fi
  if ids="$(docker ps -aq 2>/dev/null)"; then :; else mon_fail "docker ps failed"; return 1; fi
  for cid in $ids; do
    if flag="$(docker inspect --format '{{.State.OOMKilled}}' "$cid" 2>/dev/null)"; then :; else mon_fail "docker inspect failed"; return 1; fi
    [ "$flag" != true ] || names="$names $cid"
  done
  OOM_CONTAINERS="$names"
  [ -z "$names" ] || STOP_REASONS+=("container OOMKilled:$names")
}

cmd_measure() { # <label> [samples] [interval-seconds]; stops at the FIRST breach (no further samples) and exits 1
  MEASURE_LABEL="${1:?label}"; local n="${2:-1}" iv="${3:-5}" i taken=0
  [[ "$n" =~ ^[0-9]+$ ]] && [ "$n" -ge 1 ] || die "samples must be a positive integer"
  OOM_LINES=0; OOM_CONTAINERS=""
  for ((i = 0; i < n; i++)); do
    taken=$((taken + 1))
    # a failed sample or check must always leave a stop reason behind (never an implicit "healthy")
    sample_once || { [ "${#STOP_REASONS[@]}" -gt 0 ] || mon_fail "sample failed without a reason"; }
    oom_check || { [ "${#STOP_REASONS[@]}" -gt 0 ] || mon_fail "OOM check failed without a reason"; }
    [ "${#STOP_REASONS[@]}" -eq 0 ] || break          # prompt stop: do not wait for the remaining samples
    [ "$i" -lt $((n - 1)) ] && sleep "$iv"
  done
  echo "[$MEASURE_LABEL] samples=$taken/$n min MemAvailable=${MEASURE_MIN_AVAIL_MIB:-n/a} MiB; max swap used=${MEASURE_MAX_SWAP_MIB} MiB; max memory used=${MEASURE_MAX_USED_MIB} MiB; min root free=${MEASURE_MIN_ROOT_MIB:-n/a} MiB; kernel OOM lines=${OOM_LINES}; OOMKilled containers:${OOM_CONTAINERS:- none}"
  [ -z "$PEAKS" ] || printf '%s\n' "$PEAKS" | awk '{printf "  container peak %s = %s MiB\n", $1, $2}'
  if [ "${#STOP_REASONS[@]}" -gt 0 ]; then
    printf 'STOP CONDITION: %s\n' "${STOP_REASONS[@]}" >&2
    return 1
  fi
  echo "stop conditions: none triggered"
}

# ---- Task 8.A: deployment of a pinned release ----------------------------------------------------------------
# Output: only lines "EVDEPLOY|key=value" (values limited to [A-Za-z0-9:._/ -], at most 120 characters) are meant to
# reach the GitHub log; the workflow prints nothing else. Nothing below reads or prints a secret: only the two image
# lines of .env.production are rewritten and every other line is carried over untouched.
LOCKFILE="${EV_LOCKFILE:-/run/lock/ev-temp-deploy.lock}"
STATE_FILE="${EV_STATE_FILE:-$BASE/deploy.state}"
EXPIRY_FILE="${EV_EXPIRY_FILE:-/etc/ev-temp-expiry}"
MIN_EXPIRY_SECONDS=21600       # 6 h must remain, or no deployment starts
DEPLOY_MIN_MEMAVAIL_MIB=800
DEPLOY_MAX_SWAP_MIB=300
BACKUP_DIR="$BASE/backups"
INFRA_SERVICES="postgres redis caddy"

emit() { printf 'EVDEPLOY|%s=%s\n' "$1" "$2"; }
sha256_of() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
local_instance_id() { # IMDSv2; overridden in tests
  local t
  t="$(curl -sS --max-time 3 -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' http://169.254.169.254/latest/api/token)" || return 1
  curl -sS --max-time 3 -H "X-aws-ec2-metadata-token: $t" http://169.254.169.254/latest/meta-data/instance-id
}

# State machine. Terminal states that allow the next deployment: none, verified, aborted, rolled_back.
# Every other state means a previous run stopped half-way and a person must look first.
state_value() { [ -f "$STATE_FILE" ] || { echo none; return 0; }; awk -F= '$1=="STATE" {print $2; exit}' "$STATE_FILE"; }
write_state() { # state schema(none|applied|unknown)
  local tmp; tmp="$(mktemp "$BASE/.state.XXXXXX")"; TMPFILES+=("$tmp")
  printf 'STATE=%s\nSCHEMA=%s\nNEW_APP=%s\nNEW_MIGRATE=%s\nAT=%s\n' "$1" "$2" "${NEW_APP:-}" "${NEW_MIG:-}" "$(date -u +%FT%TZ)" > "$tmp"
  chmod 600 "$tmp"; mv -- "$tmp" "$STATE_FILE"
}
deploy_gate_state() {
  case "$(state_value)" in
    none|verified|aborted|rolled_back) ;;
    *) emit result refused; emit reason previous_deploy_not_finished; emit state "$(state_value)"
       die "a previous deployment ended in state $(state_value); a person must inspect before another deploy" ;;
  esac
}

acquire_lock() {
  mkdir -p "$(dirname "$LOCKFILE")"
  exec 9>"$LOCKFILE"
  if ! flock -n 9; then emit result refused; emit reason lock_held; die "another deployment holds the lock"; fi
}

# Rewrite only APP_IMAGE and MIGRATE_IMAGE. Every other line is copied byte for byte (never printed).
set_images() { # app-digest migrate-digest
  is_digest "$1" && is_digest "$2" || die "set_images: bad digest"
  [[ "$REGISTRY" =~ $REGISTRY_RE ]] || die "set_images: no registry (release.conf)"
  [ -f .env.production ] || die ".env.production missing"
  local tmp; tmp="$(mktemp "$BASE/.env.XXXXXX")"; TMPFILES+=("$tmp"); chmod 600 "$tmp"
  awk '!/^(APP_IMAGE|MIGRATE_IMAGE)=/' .env.production > "$tmp" || die "could not copy the environment file"
  printf 'APP_IMAGE=%s@%s\nMIGRATE_IMAGE=%s@%s\n' "$REGISTRY" "$1" "$REGISTRY" "$2" >> "$tmp"
  [ "$(grep -c '^APP_IMAGE=' "$tmp")" = 1 ] && [ "$(grep -c '^MIGRATE_IMAGE=' "$tmp")" = 1 ] || die "image lines not unique"
  mv -- "$tmp" .env.production
}

app_readyz() {
  dc exec -T app node -e 'fetch("http://127.0.0.1:5000/readyz").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))'
}
app_running_image() { local id; id="$(dc ps -q app)" || return 1; [ -n "$id" ] || return 1; docker inspect --format '{{.Config.Image}}' "$id"; }

infra_snapshot() { # postgres/redis/caddy container id + start time, and the volume list
  local s id line out="" vols
  for s in $INFRA_SERVICES; do
    id="$(dc ps -q "$s")" || return 1; [ -n "$id" ] || return 1
    line="$(docker inspect --format '{{.Id}} {{.State.StartedAt}}' "$id")" || return 1
    out="$out$s $line"$'\n'
  done
  vols="$(docker volume ls -q)" || return 1
  printf '%svolumes %s\n' "$out" "$(printf '%s\n' "$vols" | sort | tr '\n' ',')"
}
ports_ok() { # only caddy may publish a port
  local p; p="$(docker ps --format '{{.Names}} {{.Ports}}')" || return 1
  if printf '%s\n' "$p" | grep -Eq '^ev-temp-(app|postgres|redis)-[0-9]+ .*->'; then return 1; fi
}

deploy_preflight() { # no change to the host happens here; any failure ends the run with nothing modified
  local iid="$1" me expiry now left avail_kb total_kb swapt swapf swapused root cur
  [ -f "$RELEASE_FILE" ] && is_digest "$APP_DIGEST" && is_digest "$MIGRATE_DIGEST" && [[ "$REGISTRY" =~ $REGISTRY_RE ]] \
    || die "release.conf missing or incomplete (run init-release first)"
  me="$(local_instance_id)" || die "cannot read the instance id"
  [ "$me" = "$iid" ] || die "this host is not the requested instance"
  expiry="$(tr -d '[:space:]' < "$EXPIRY_FILE" 2>/dev/null)" || die "cannot read the expiry file"
  [[ "$expiry" =~ ^[0-9]{10}$ ]] || die "expiry file malformed"
  now="${EV_NOW:-$(date +%s)}"; left=$((expiry - now))
  [ "$left" -ge "$MIN_EXPIRY_SECONDS" ] || die "less than 6 h until the instance expires ($left s)"
  read_kb MemAvailable avail_kb && read_kb SwapTotal swapt && read_kb SwapFree swapf || die "cannot read memory"
  swapused=$(((swapt - swapf) / 1024))
  [ $((avail_kb / 1024)) -ge "$DEPLOY_MIN_MEMAVAIL_MIB" ] || die "MemAvailable below $DEPLOY_MIN_MEMAVAIL_MIB MiB"
  [ "$swapused" -le "$DEPLOY_MAX_SWAP_MIB" ] || die "swap used above $DEPLOY_MAX_SWAP_MIB MiB"
  root="$(root_free_mib)"; [[ "$root" =~ ^[0-9]+$ ]] || die "cannot read root free space"
  [ "$root" -ge "$MIN_ROOT_FREE_MIB" ] || die "root free below $MIN_ROOT_FREE_MIB MiB"
  cur="$(app_running_image)" || die "app container not found"
  [ "$cur" = "$REGISTRY@$APP_DIGEST" ] || die "the running app image is not the one recorded in release.conf"
  wait_healthy postgres 3; wait_healthy redis 3; wait_healthy app 3
  [ -n "$(dc ps -q caddy)" ] || die "caddy is not running"
  app_readyz || die "app /readyz is not 200 before the deployment"
  cmd_check >/dev/null || die "compose configuration check failed before the deployment"
  ports_ok || die "a non-caddy container publishes a port"
  cmd_measure deploy-pre 1 0 >/dev/null || die "resource stop condition before the deployment"
  emit expiry_hours_left "$((left / 3600))"; emit memavail_mib "$((avail_kb / 1024))"; emit root_free_mib "$root"
}

pull_release() { # login, pull both digests, verify architecture, ALWAYS log out; never touches the configuration
  local rc=0 host="${REGISTRY%%/*}" ref arch os
  if aws ecr get-login-password --region us-east-1 | docker login --username AWS --password-stdin "$host" >/dev/null 2>&1; then
    for ref in "$REGISTRY@$NEW_APP" "$REGISTRY@$NEW_MIG"; do
      docker pull --quiet "$ref" >/dev/null 2>&1 || { rc=1; break; }
      arch="$(docker image inspect --format '{{.Architecture}}' "$ref" 2>/dev/null)" || { rc=1; break; }
      os="$(docker image inspect --format '{{.Os}}' "$ref" 2>/dev/null)" || { rc=1; break; }
      [ "$arch/$os" = amd64/linux ] || { rc=1; break; }
    done
  else rc=1; fi
  docker logout "$host" >/dev/null 2>&1 || rc=1
  return "$rc"
}

backup_database() { # required before applying pending migrations; one file, no retention policy (see runbook)
  local f="$BACKUP_DIR/pre-migrate-$(date -u +%Y%m%dT%H%M%SZ).sql.gz"
  install -d -m 700 "$BACKUP_DIR" || return 1
  if dc exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB"' | gzip -c > "$f"; then
    [ "$(wc -c < "$f")" -gt 100 ] || { rm -f -- "$f"; return 1; }
    chmod 600 "$f"; emit backup_bytes "$(wc -c < "$f" | tr -d ' ')"; return 0
  fi
  rm -f -- "$f"; return 1
}

# Restore the previous image lines and prove the configuration is consistent again (subshells: die cannot kill us).
restore_config() {
  if ( set_images "$PREV_APP_DIGEST_RUN" "$PREV_MIGRATE_DIGEST_RUN" ) \
     && { APP_DIGEST="$PREV_APP_DIGEST_RUN"; MIGRATE_DIGEST="$PREV_MIGRATE_DIGEST_RUN"; ( cmd_check >/dev/null ); }; then
    emit config restored; return 0
  fi
  emit config unknown; return 1
}
abort_clean() { # reason: nothing was applied; configuration restored (or reported)
  if [ "${CONFIG_SWITCHED:-0}" = 1 ]; then
    if ! restore_config; then write_state failed_config_unknown none; emit result failed; emit reason "$1"; emit state failed_config_unknown; exit 1; fi
  fi
  write_state aborted none; emit result aborted; emit reason "$1"; emit state aborted; exit 1
}

cmd_deploy() { # <api-digest> <migrate-digest> <instance-id> <force_recreate true|false> <schema_ack true|false>
  local api="${1:-}" mig="${2:-}" iid="${3:-}" force="${4:-}" ack="${5:-}" cls snap_before snap_after recreate="" ok script_sha
  is_digest "$api" && is_digest "$mig" || die "invalid digest argument"
  [ "$api" != "$mig" ] || die "api and migrate digests must differ"
  [[ "$iid" =~ ^i-[0-9a-f]{17}$ ]] || die "invalid instance id"
  case "$force" in true|false) ;; *) die "force_recreate must be true or false" ;; esac
  case "$ack" in true|false) ;; *) die "schema_ack must be true or false" ;; esac
  acquire_lock
  load_site
  deploy_gate_state
  PREV_APP_DIGEST_RUN="$APP_DIGEST"; PREV_MIGRATE_DIGEST_RUN="$MIGRATE_DIGEST"   # preserved image configuration
  NEW_APP="$api"; NEW_MIG="$mig"; CONFIG_SWITCHED=0
  deploy_preflight "$iid"
  snap_before="$(infra_snapshot)" || die "cannot snapshot postgres, redis and caddy"
  script_sha="$(sha256_of "$BASE/ev-remote.sh")"; emit script_sha256 "$script_sha"
  emit previous_app "$APP_DIGEST"; emit previous_migrate "$MIGRATE_DIGEST"; emit requested_app "$api"; emit requested_migrate "$mig"

  if [ "$api" = "$APP_DIGEST" ] && [ "$mig" = "$MIGRATE_DIGEST" ] && [ "$force" = false ]; then
    write_state verified none; emit result ok; emit action already_current; emit state verified; return 0
  fi

  write_state preparing none
  if ! pull_release; then abort_clean pull_or_verify_failed; fi

  if ! ( set_images "$api" "$mig" ); then CONFIG_SWITCHED=1; abort_clean config_rewrite_failed; fi
  CONFIG_SWITCHED=1; APP_DIGEST="$api"; MIGRATE_DIGEST="$mig"
  write_state config_switched none
  if ! ( cmd_check >/dev/null ); then abort_clean config_check_failed; fi

  # ---- schema: read-only status with the NEW migrate image first
  run_capture dc run --rm --no-deps --pull never migrate migrate status
  cls="$(classify_status)"; emit migrate_status "$cls"
  SCHEMA=none
  case "$cls" in
    uptodate) ;;
    pending)
      [ "$ack" = true ] || abort_clean migrations_pending_without_schema_ack
      # schema_ack is an operator ASSERTION that the previous app still works on the new schema; it proves nothing.
      write_state backup none
      backup_database || abort_clean backup_failed
      write_state migrating unknown; SCHEMA=unknown
      run_capture dc run --rm --no-deps --pull never migrate
      if [ "$RC" -ne 0 ]; then
        APP_DIGEST="$PREV_APP_DIGEST_RUN"; MIGRATE_DIGEST="$PREV_MIGRATE_DIGEST_RUN"
        ( set_images "$APP_DIGEST" "$MIGRATE_DIGEST" ) && emit config restored || emit config unknown
        write_state failed_migration unknown; emit result failed; emit reason migration_failed; emit schema unknown
        emit state failed_migration; exit 1
      fi
      run_capture dc run --rm --no-deps --pull never migrate migrate status
      if [ "$(classify_status)" != uptodate ]; then
        write_state failed_migration unknown; emit result failed; emit reason migration_state_unknown; emit schema unknown
        emit state failed_migration; exit 1
      fi
      SCHEMA=applied; write_state config_switched applied ;;
    *) abort_clean migrate_status_unknown ;;
  esac

  # ---- swap the application only
  write_state swapping "$SCHEMA"
  [ "$force" = true ] && recreate="--force-recreate"
  ok=1
  ( dc up -d --pull never --no-deps $recreate app >/dev/null ) || ok=0
  if [ "$ok" = 1 ]; then ( wait_healthy app 24 >/dev/null && app_readyz ) || ok=0; fi
  if [ "$ok" = 1 ]; then
    snap_after="$(infra_snapshot)" || snap_after="unreadable"
    if [ "$snap_after" != "$snap_before" ] || ! ports_ok; then
      write_state failed_infra "$SCHEMA"; emit result failed; emit reason postgres_redis_caddy_changed; emit state failed_infra; exit 1
    fi
    if ! cmd_measure deploy-post 1 0 >/dev/null; then
      write_state failed_resources "$SCHEMA"; emit result failed; emit reason resource_stop_condition; emit state failed_resources; exit 1
    fi
    PREV_APP_DIGEST="$PREV_APP_DIGEST_RUN"; PREV_MIGRATE_DIGEST="$PREV_MIGRATE_DIGEST_RUN"
    write_release; write_state verified "$SCHEMA"
    emit result ok; emit action deployed; emit schema "$SCHEMA"; emit state verified; emit app_digest "$api"; emit migrate_digest "$mig"
    return 0
  fi

  # ---- the application failed to start or to become ready
  emit app_failed true
  if [ "$SCHEMA" != none ]; then
    # no automatic rollback: the schema changed, and an operator assertion is not proof the old app works on it
    write_state failed_app_schema_changed "$SCHEMA"; emit result failed; emit reason app_unhealthy_schema_changed
    emit schema "$SCHEMA"; emit state failed_app_schema_changed; exit 1
  fi
  if [ "$PREV_APP_DIGEST_RUN" = "$api" ] && [ "$PREV_MIGRATE_DIGEST_RUN" = "$mig" ]; then
    write_state failed_app_same_image none; emit result failed; emit reason app_unhealthy_same_image_no_rollback_target
    emit state failed_app_same_image; exit 1
  fi
  write_state rolling_back none
  if ( set_images "$PREV_APP_DIGEST_RUN" "$PREV_MIGRATE_DIGEST_RUN" ) \
     && { APP_DIGEST="$PREV_APP_DIGEST_RUN"; MIGRATE_DIGEST="$PREV_MIGRATE_DIGEST_RUN"; ( cmd_check >/dev/null ); } \
     && ( dc up -d --pull never --no-deps --force-recreate app >/dev/null ) \
     && ( wait_healthy app 24 >/dev/null && app_readyz ); then
    write_state rolled_back none; emit result rolled_back; emit reason app_unhealthy_previous_release_restored; emit state rolled_back
    exit 1
  fi
  write_state failed_rollback none; emit result failed; emit reason rollback_failed; emit state failed_rollback
  emit app_image "$(app_running_image 2>/dev/null | tr -c 'A-Za-z0-9:._/@-' '_' | cut -c1-110)"
  exit 1   # no retry: state and configuration are left exactly as they are
}

cmd_init_release() { # <registry> <app-digest> <migrate-digest>; one-time, refuses to overwrite, proves it matches what runs
  local reg="${1:-}" app="${2:-}" mig="${3:-}" cur
  [ ! -e "$RELEASE_FILE" ] || die "release.conf already exists"
  [[ "$reg" =~ $REGISTRY_RE ]] || die "registry is not the approved ECR repository"
  is_digest "$app" && is_digest "$mig" && [ "$app" != "$mig" ] || die "bad digests"
  REGISTRY="$reg"; APP_DIGEST="$app"; MIGRATE_DIGEST="$mig"
  cur="$(app_running_image)" || die "app container not found"
  [ "$cur" = "$reg@$app" ] || die "the running app image differs from the digest given"
  write_release; echo "release.conf written (values not shown)"
}

main() {
  cd "$BASE"
  local sub="${1:-}"; shift || true
  case "$sub" in
    configure) cmd_configure "$@" ;;
    env) cmd_env ;;
    duckdns) cmd_duckdns "$@" ;;
    pull-pinned) cmd_pull_pinned ;;
    check) cmd_check ;;
    deps) cmd_deps ;;
    empty-check) cmd_empty_check ;;
    migrate-status-pending) cmd_migrate_status_pending ;;
    migrate-status-uptodate) cmd_migrate_status_uptodate ;;
    migrate-deploy) cmd_migrate_deploy ;;
    app) cmd_app ;;
    caddy) cmd_caddy ;;
    status) cmd_status ;;
    bootstrap) cmd_bootstrap ;;
    measure) cmd_measure "$@" ;;
    init-release) cmd_init_release "$@" ;;
    deploy) cmd_deploy "$@" ;;
    *) die "unknown subcommand '$sub'" ;;
  esac
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
