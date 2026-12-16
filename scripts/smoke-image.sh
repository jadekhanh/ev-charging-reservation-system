#!/usr/bin/env bash
# Smoke test of the production images on disposable infrastructure.
#
#   scripts/smoke-image.sh run    build both images, then exercise the release flow end to end
#   scripts/smoke-image.sh down   remove a leftover smoke project (only after it verifies as ours)
#
# Isolation (Task 03 principles, see scripts/lib/smoke-guards.sh): one fixed Compose project and
# canonical config path; a lock prevents concurrent runs; a new run refuses ANY pre-existing smoke
# container, network or volume; every container, network, volume, mount and attached container is
# verified before anything is migrated or removed; the resolved Compose configuration and the live
# containers must equal the freshly generated disposable values exactly; the shell environment is
# scrubbed so nothing inherited can override them. Any inspection failure aborts (fail closed).
# It never prunes, never removes images, and only removes this project's verified resources.
# Image tags are unique per run and are left in place.
#
# Secrets are random per run, URL-safe hex, in 0600 temp files removed on exit, never printed.
# Correctness never relies on `set -e`: failures are checked explicitly (see the library).
set -euo pipefail

PROJECT="ev-charging-smoke"
FILE="docker-compose.prod.yml"
SERVICES=(app postgres redis migrate)
EXPECTED_NETWORK="${PROJECT}_default"
EXPECTED_VOLUME="${PROJECT}_pgdata"
PROBE_LABEL="ev-charging-smoke-probe"
NOINIT_NAME="${PROJECT}-noinit"
MIN_HEADROOM_BYTES=$((1536 * 1024 * 1024))

cd "$(dirname "$0")/.."
ROOT="$(pwd -P)"
CANONICAL_CONFIG="$ROOT/$FILE"
LIB_DIR="$ROOT/scripts/lib"

# shellcheck source=scripts/lib/smoke-guards.sh
source "$LIB_DIR/smoke-guards.sh"

MODE="${1:-}"
ENVF=""; SECRETS=""; WORK_DIR=""
STARTED=0
RUN_ID=""; APP_TAG=""; MIGRATE_TAG=""; CANARY_TAGS=""; EXPECT_DB=""

# docker compose for this project, with a scrubbed environment so that no inherited variable can
# override the generated --env-file (Compose gives the shell precedence over the file).
compose() {
  local -a keep
  local v
  keep=("PATH=$PATH" "HOME=$HOME")
  for v in DOCKER_HOST DOCKER_CONTEXT DOCKER_CONFIG DOCKER_DEFAULT_PLATFORM DOCKER_CERT_PATH DOCKER_TLS_VERIFY TMPDIR XDG_CONFIG_HOME; do
    if [ -n "$(compgen -e "$v")" ]; then keep+=("$v=${!v}"); fi
  done
  env -i "${keep[@]}" docker compose -p "$PROJECT" -f "$CANONICAL_CONFIG" --env-file "$ENVF" "$@"
}

require_tools() {
  local tool
  for tool in docker openssl python3 curl git rsync awk; do
    command -v "$tool" >/dev/null 2>&1 || die "required tool '$tool' not found"
  done
  docker info >/dev/null 2>&1 || die "cannot talk to the Docker daemon"
  docker compose version >/dev/null 2>&1 || die "'docker compose' plugin not available"
  [ -f "$CANONICAL_CONFIG" ] || die "$CANONICAL_CONFIG not found"
}

check_memory() {
  local total used estimated
  capture total docker info --format '{{.MemTotal}}' || die "could not read Docker memory total"
  [[ "$total" =~ ^[0-9]+$ ]] || die "could not parse Docker memory total"
  capture used docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' || die "could not read container memory usage"
  used="$(awk -v skip="$PROJECT" '
    function bytes(v,  n, u) {
      n = v + 0; u = v; sub(/^[0-9.]+/, "", u)
      if (u == "B") return n
      if (u == "KiB") return n * 1024
      if (u == "MiB") return n * 1024 * 1024
      if (u == "GiB") return n * 1024 * 1024 * 1024
      if (u == "kB") return n * 1000
      if (u == "MB") return n * 1000 * 1000
      if (u == "GB") return n * 1000 * 1000 * 1000
      return -1
    }
    index($1, skip) == 1 { next }
    { b = bytes($2); if (b < 0) bad = 1; else sum += b }
    END { if (bad) print "ERR"; else printf "%.0f\n", sum }' <<<"$used")" || die "could not parse container memory usage"
  [[ "$used" =~ ^[0-9]+$ ]] || die "could not parse container memory usage"
  estimated=$((total - used))
  [ "$estimated" -ge "$MIN_HEADROOM_BYTES" ] || die "estimated free Docker memory ${estimated} B < ${MIN_HEADROOM_BYTES} B (estimate only)"
  note "estimated free Docker memory ${estimated} B (estimate, not a guarantee)"
}

# Disposable credentials: random per run, URL-safe hex, 0600 files, never printed.
gen_env() {
  local suffix jwt pgpw redispw
  suffix="$(openssl rand -hex 4)" && jwt="$(openssl rand -hex 32)" && pgpw="$(openssl rand -hex 24)" \
    && redispw="$(openssl rand -hex 24)" || die "could not generate credentials"
  WORK_DIR="$(mktemp -d)" || die "could not create a work directory"
  chmod 700 "$WORK_DIR" || die "could not secure the work directory"
  ENVF="$WORK_DIR/smoke.env"; SECRETS="$WORK_DIR/secrets.txt"
  (umask 077 && : >"$ENVF" && : >"$SECRETS") || die "could not create secret files"
  EXPECT_DB="ev_smoke_${suffix}"
  {
    echo "JWT_SECRET=$jwt"
    echo "POSTGRES_USER=ev_smoke"
    echo "POSTGRES_DB=$EXPECT_DB"
    echo "POSTGRES_PASSWORD=$pgpw"
    echo "REDIS_PASSWORD=$redispw"
    echo "APP_BIND=127.0.0.1"
    echo "APP_PORT="
    echo "APP_IMAGE=$APP_TAG"
    echo "MIGRATE_IMAGE=$MIGRATE_TAG"
    echo "ENABLE_SWAGGER=false"
  } >"$ENVF" || die "could not write the env file"
  printf '%s\n%s\n%s\n' "$jwt" "$pgpw" "$redispw" >"$SECRETS" || die "could not write the secrets file"
}

set_swagger() { # true|false (the env file is the single source the exact-match check compares against)
  local tmp="$ENVF.new"
  sed "s/^ENABLE_SWAGGER=.*/ENABLE_SWAGGER=$1/" "$ENVF" >"$tmp" || die "could not edit the env file"
  mv "$tmp" "$ENVF" || die "could not replace the env file"
}

http_status() { curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$1" || echo 000; }

wait_for_status() { # url expected seconds
  local i
  for ((i = 0; i < $3; i++)); do
    [ "$(http_status "$1")" = "$2" ] && return 0
    sleep 1
  done
  return 1
}

app_base_url() {
  local mapped
  capture mapped compose port app 5000 || die "app port not published"
  [[ "$mapped" == 127.0.0.1:* ]] || die "app is published on a non-loopback address"
  echo "http://$mapped"
}

# Sends a signal and checks: stops, exit code 0, shutdown event and reason logged, under 25s.
# Output is captured first and matched with `contains` (no `| grep -q`: SIGPIPE under pipefail).
expect_clean_exit() { # container signal
  local id="$1" sig="$2" start elapsed code running="true" logs i
  start="$(date +%s)"
  docker kill -s "$sig" "$id" >/dev/null || die "could not send $sig"
  for ((i = 0; i < 40; i++)); do
    capture running docker inspect -f '{{.State.Running}}' "$id" || die "could not inspect the container"
    [ "$running" = "false" ] && break
    sleep 1
  done
  [ "$running" = "false" ] || die "container did not stop after $sig"
  elapsed=$(( $(date +%s) - start ))
  capture code docker inspect -f '{{.State.ExitCode}}' "$id" || die "could not read the exit code"
  [ "$code" = "0" ] || die "exit code $code after $sig (expected 0)"
  capture logs docker logs "$id" || die "could not read the container logs"
  contains "$logs" '"event":"shutdown_started"' || die "no shutdown_started log after $sig"
  contains "$logs" "\"reason\":\"$sig\"" || die "shutdown reason is not $sig"
  [ "$elapsed" -lt 25 ] || die "shutdown after $sig took ${elapsed}s (limit 25s)"
  note "$sig: clean exit 0 in ${elapsed}s"
}

image_checks() { # image name
  local img="$1" name="$2" info user
  capture info docker image inspect -f '{{.Size}} bytes, {{.Architecture}}' "$img" || die "could not inspect $name"
  capture user docker image inspect -f '{{.Config.User}}' "$img" || die "could not inspect $name"
  note "$name: $info, user=$user"
  [ "$user" = "node" ] || die "$name does not run as node"
  scan_image "$img" "$SECRETS" || die "layer scan of $name"
}

runtime_content_checks() {
  local out
  local -a run
  run=(docker run --rm --label "$PROBE_LABEL=1" --entrypoint sh "$APP_TAG" -c)
  capture out "${run[@]}" 'id -u' || die "could not run the runtime image"
  [ "$out" = "1000" ] || die "runtime uid is not 1000"
  capture out "${run[@]}" 'for p in prisma @prisma/engines effect typescript esbuild tsx jest ts-node; do if [ -e "node_modules/$p" ]; then echo "$p"; fi; done' \
    || die "could not inspect the runtime image"
  [ -z "$out" ] || die "build tooling present in the runtime image: $out"
  # base-image paths that legitimately hold such names (npm's own .npmrc, the system CA bundle link)
  scan_fs "$APP_TAG" '\( -path /usr/local/lib/node_modules/npm -o -path /usr/lib/ssl \) -prune -o \( -name ".env" -o -name ".env.*" -o -name ".npmrc" -o -name "*.key" -o -name "*.pem" -o -name seed.ts \)' \
    || die "credential or seed files in the runtime image"
  # dependencies ship their own tests; ours must not be in the image
  scan_fs "$APP_TAG" '\( -path /app/node_modules -o -path /usr/local/lib/node_modules/npm \) -prune -o -name "*.test.ts"' \
    || die "test files in the runtime image"
  scan_fs "$APP_TAG" '-path "/app/src/*" -type f -not -name "*.routes.ts"' || die "src holds more than route annotations"
  capture out docker run --rm --label "$PROBE_LABEL=1" --entrypoint node "$APP_TAG" -v || die "could not run node in the image"
  note "runtime image: node $out, uid 1000, no tooling/credentials/seed/tests, src = route annotations only"
  capture out "${run[@]}" 'du -sh node_modules | cut -f1' || die "could not size node_modules"
  note "runtime node_modules: $out"
}

# Canary credential files in a throwaway copy of the build context must reach NO image layer: not
# the shipped images, not the intermediate build stages. Scanner errors fail the run.
canary_check() {
  local token f tag stage patterns_file ctx
  ctx="$WORK_DIR/canary-context"
  mkdir "$ctx" || die "could not create the canary context"
  token="CANARY_$(openssl rand -hex 12)" || die "could not generate a canary"
  patterns_file="$WORK_DIR/canary-patterns.txt"
  (umask 077 && printf '%s\n' "$token" >"$patterns_file") || die "could not write the canary patterns"
  git ls-files -co --exclude-standard -z | rsync -a --from0 --files-from=- ./ "$ctx/" \
    || die "could not copy the build context"
  for f in .env .env.local .env.production prisma/.env .npmrc secrets.pem src/config/leak.key; do
    mkdir -p "$ctx/$(dirname "$f")" && printf '%s\n' "$token" >"$ctx/$f" || die "could not plant the canary $f"
  done
  for stage in runtime migrate build prod-deps; do
    tag="ev-charging-canary:$RUN_ID-$stage"
    docker build -q --target "$stage" -t "$tag" "$ctx" >/dev/null || die "canary build of stage $stage failed"
    scan_image "$tag" "$patterns_file" app/.env app/.env.local app/.env.production app/prisma/.env app/.npmrc app/secrets.pem app/src/config/leak.key \
      || die "canary scan of stage $stage"
  done
  note "secret exclusion: canary credential files reached no layer of runtime, migrate, build or prod-deps"
}

noinit_signal_check() {
  local app_id i ready=0 comm noinit_env
  capture app_id compose ps -aq app || die "could not find the app container"
  [ -n "$app_id" ] || die "app container not found"
  noinit_env="$WORK_DIR/noinit.env"
  (umask 077 && : >"$noinit_env") || die "could not create the probe env file"
  docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$app_id" >"$noinit_env" || die "could not read the app environment"
  docker run -d --name "$NOINIT_NAME" --label "$PROBE_LABEL=1" --network "$EXPECTED_NETWORK" \
    --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges:true \
    --env-file "$noinit_env" "$APP_TAG" >/dev/null || die "could not start the no-init probe"
  for ((i = 0; i < 40; i++)); do
    if docker exec "$NOINIT_NAME" node scripts/healthcheck.js >/dev/null 2>&1; then ready=1; break; fi
    sleep 1
  done
  [ "$ready" = 1 ] || die "no-init container never became alive"
  # Node renames its main thread, so /proc/1/comm reads "MainThread"; the command line is exact
  capture comm docker exec "$NOINIT_NAME" sh -c 'tr "\\0" " " </proc/1/cmdline' || die "could not read PID 1"
  [ "$comm" = "node dist/server.js " ] || die "node is not PID 1 without init"
  expect_clean_exit "$NOINIT_NAME" SIGTERM
  check_project_resources || die "resources changed during the no-init check"
  docker rm "$NOINIT_NAME" >/dev/null || die "could not remove the probe container"
}

# Runs on every exit (also after die). Cleans up first, then reports; the original failure status
# is preserved, a cleanup failure alone also fails the run, and success is only reported after the
# project's resources are confirmed gone.
on_exit() {
  local rc=$? crc=0 final
  trap - EXIT
  set +e
  cleanup_resources || crc=1
  release_lock || crc=1
  if [ -n "$WORK_DIR" ]; then
    case "$WORK_DIR" in
      /tmp/*|/var/folders/*|/private/*) rm -rf "$WORK_DIR" || crc=1 ;;
      *) echo "smoke: unexpected work dir; not removing" >&2; crc=1 ;;
    esac
  fi
  final="$(final_status "$rc" "$crc")"
  if [ "$crc" -ne 0 ]; then echo "smoke: CLEANUP FAILED: resources of $PROJECT may remain; run scripts/smoke-image.sh down" >&2; fi
  if [ "$final" -eq 0 ]; then
    if [ "$MODE" = run ]; then
      note "ALL CHECKS PASSED (cleanup verified; image tags $APP_TAG and $MIGRATE_TAG are left in place)"
    else
      note "down: project resources removed and verified"
    fi
  else
    echo "smoke: FAILED (exit $final)" >&2
  fi
  exit "$final"
}

run_all() {
  local base cid t0 t1 t2 out logs sig email pw start elapsed
  require_tools
  refuse_inherited_env || die "inherited environment"
  acquire_lock || die "lock"
  trap on_exit EXIT
  check_project_resources || die "existing project resources"
  assert_clean_slate || die "pre-existing smoke resources"
  check_memory
  init_tags || die "image tags"
  note "run $RUN_ID; platform: ${DOCKER_DEFAULT_PLATFORM:-native}"
  gen_env
  verify_compose_config || die "configuration"

  STARTED=1
  t0="$(date +%s)"
  compose --profile release build app migrate >/dev/null || die "image build failed"
  t1="$(date +%s)"
  note "build (app + migrate): $((t1 - t0))s"
  image_checks "$APP_TAG" "runtime image"
  image_checks "$MIGRATE_TAG" "migrate image"
  runtime_content_checks
  t1="$(date +%s)"; canary_check; t2="$(date +%s)"; note "canary builds and layer scans: $((t2 - t1))s"

  compose up -d --wait postgres redis >/dev/null || die "could not start postgres and redis"
  verify_live_targets || die "live targets"

  # release job: applies on the empty database, a second run has nothing to do, status is clean
  compose --profile release run --rm migrate >/dev/null || die "migrate job failed"
  capture out compose --profile release run --rm migrate || die "second migrate run failed"
  contains "$out" "No pending migrations to apply" || die "second migrate run was not a no-op"
  capture out compose --profile release run --rm migrate migrate status || die "migrate status failed"
  contains "$out" "Database schema is up to date" || die "migrate status is not up to date"
  note "migrate job: applied, idempotent, status clean"

  verify_compose_config || die "configuration changed"
  compose up -d --wait app >/dev/null || die "could not start the app"
  check_project_resources || die "resources after app start"
  base="$(app_base_url)"
  capture cid compose ps -q app || die "could not find the app container"
  capture out docker inspect -f '{{.State.Health.Status}}' "$cid" || die "could not read health"
  [ "$out" = "healthy" ] || die "app is not healthy ($out)"
  capture out docker inspect -f '{{.Config.User}}' "$cid" || die "could not read the user"
  [ "$out" = "node" ] || die "app does not run as node"
  capture out docker exec "$cid" id -u || die "could not read the uid"
  [ "$out" = "1000" ] || die "app uid is not 1000"
  [ "$(http_status "$base/healthz")" = "200" ] || die "/healthz is not 200"
  [ "$(http_status "$base/readyz")" = "200" ] || die "/readyz is not 200"
  [ "$(http_status "$base/api-docs/")" = "404" ] || die "API docs are exposed by default"
  capture logs docker logs "$cid" || die "could not read the app logs"
  case "$logs" in *[Pp]risma*[Ww]arn*|*[Ww]arn*[Pp]risma*) die "Prisma warnings in the app log" ;; esac
  note "health, readiness, docs off by default, non-root, no Prisma warnings"

  # bcrypt, the Prisma engine and PostgreSQL through the real API
  pw="smoke-$(openssl rand -hex 8)"; email="smoke-$(openssl rand -hex 4)@example.com"
  local payload="{\"email\":\"$email\",\"password\":\"$pw\"}" code
  capture code curl -s -o /dev/null -w '%{http_code}' --max-time 10 -H 'Content-Type: application/json' -d "$payload" "$base/api/auth/register" || die "register request failed"
  [ "$code" = "201" ] || die "register returned $code (expected 201)"
  capture code curl -s -o /dev/null -w '%{http_code}' --max-time 10 -H 'Content-Type: application/json' -d "$payload" "$base/api/auth/login" || die "login request failed"
  [ "$code" = "200" ] || die "login returned $code (expected 200)"
  note "register + login through the image (bcrypt, Prisma engine, PostgreSQL)"

  # Redis outage: readiness fails, container liveness stays up, recovery follows
  compose stop redis >/dev/null || die "could not stop redis"
  wait_for_status "$base/readyz" 503 20 || die "/readyz did not report 503 while Redis was down"
  docker exec "$cid" node scripts/healthcheck.js || die "liveness check failed during the Redis outage"
  compose start redis >/dev/null || die "could not start redis"
  wait_for_status "$base/readyz" 200 60 || die "/readyz did not recover after Redis returned"
  note "Redis outage: readyz 503, liveness ok, recovered"

  # Swagger works from the compiled image when explicitly enabled
  set_swagger true
  verify_compose_config || die "configuration with Swagger enabled"
  compose up -d --wait --force-recreate app >/dev/null || die "could not recreate the app"
  base="$(app_base_url)"
  [ "$(http_status "$base/api-docs/")" = "200" ] || die "API docs not served with ENABLE_SWAGGER=true"
  capture out curl -s --max-time 10 "$base/api-docs/swagger-ui-init.js" || die "could not fetch the API docs"
  contains "$out" 'EV Charging Reservation API' || die "API docs do not carry the API title"
  contains "$out" '"openapi": "3.0.0"' || contains "$out" '"openapi":"3.0.0"' || die "API docs do not carry the OpenAPI version"
  # no route file has @swagger/@openapi annotations yet, so the spec has no paths; check the sources ship instead
  capture cid compose ps -q app || die "could not find the app container"
  capture routes docker exec "$cid" sh -c 'ls /app/src/modules/*/*.routes.ts' || die "route sources missing from the image"
  contains "$routes" 'auth.routes.ts' || die "route sources missing from the image"
  set_swagger false
  verify_compose_config || die "configuration with Swagger disabled"
  compose up -d --wait --force-recreate app >/dev/null || die "could not recreate the app"
  capture cid compose ps -q app || die "could not find the app container"
  note "Swagger: served (title, OpenAPI version, route sources shipped) with ENABLE_SWAGGER=true; off again afterwards"

  # signals through Compose (init: true)
  for sig in SIGTERM SIGINT; do
    expect_clean_exit "$cid" "$sig"
    compose up -d --wait app >/dev/null || die "could not restart the app"
    capture cid compose ps -q app || die "could not find the app container"
  done
  start="$(date +%s)"
  compose stop -t 40 app >/dev/null || die "compose stop failed"
  elapsed=$(( $(date +%s) - start ))
  capture out docker inspect -f '{{.State.ExitCode}}' "$cid" || die "could not read the exit code"
  [ "$out" = "0" ] || die "compose stop did not end with exit code 0"
  [ "$elapsed" -lt 25 ] || die "compose stop took ${elapsed}s"
  note "compose stop: exit 0 in ${elapsed}s (grace 40s)"

  # signal delivery with node as PID 1 (no init)
  noinit_signal_check
}

case "$MODE" in
  run)
    run_all
    ;;
  down)
    require_tools
    refuse_inherited_env || die "inherited environment"
    acquire_lock || die "lock"
    WORK_DIR="$(mktemp -d)" || die "could not create a work directory"
    ENVF="$WORK_DIR/smoke.env"
    (umask 077 && printf 'JWT_SECRET=x\nPOSTGRES_PASSWORD=x\nREDIS_PASSWORD=x\n' >"$ENVF") || die "could not write the env file"
    STARTED=1
    trap on_exit EXIT
    # on_exit verifies ownership, removes only what verifies as this project's, and confirms removal
    ;;
  *)
    die "usage: $0 run|down"
    ;;
esac
