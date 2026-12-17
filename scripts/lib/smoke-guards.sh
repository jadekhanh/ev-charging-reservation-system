# shellcheck shell=bash
# Guard functions for scripts/smoke-image.sh. Sourced by it, and by tests/unit/smokeGuards.test.ts
# against a fake `docker`. Written for bash 3.2 (macOS).
#
# Contract: every guard returns 0 only when it VERIFIED something. On any failure, including a failed
# docker command, it prints "smoke: ..." to stderr and returns non-zero. Nothing here relies on
# `set -e`: that option is ignored inside `||`/`if` contexts and command substitutions, so every
# command whose failure matters is captured with an explicit status check (see `capture`).
# Callers must propagate: `guard || return 1` inside functions, `guard || die "..."` at top level.
#
# Expected globals (set by the caller): PROJECT, ROOT, CANONICAL_CONFIG, EXPECTED_NETWORK,
# EXPECTED_VOLUME, PROBE_LABEL, NOINIT_NAME, SERVICES (array), and a `compose` function that runs
# `docker compose` for this project.

bad() { echo "smoke: $*" >&2; return 1; }
die() { echo "smoke: FAIL: $*" >&2; exit 1; }
note() { echo "smoke: $*"; }

# capture VAR cmd...  Runs cmd, stores stdout in VAR, discards stderr. Returns non-zero (with a
# message) when cmd fails, so a failed enumeration is never mistaken for "nothing there".
capture() {
  local __var="$1" __out __rc=0
  shift
  __out="$("$@" 2>/dev/null)" || __rc=$?
  if [ "$__rc" -ne 0 ]; then
    echo "smoke: command failed (exit $__rc): ${1:-} ${2:-}" >&2
    return 1
  fi
  printf -v "$__var" '%s' "$__out"
}

# contains TEXT NEEDLE. Pure shell pattern matching: never `cmd | grep -q`, which can hit SIGPIPE
# under pipefail and turn a match into a false negative.
contains() {
  case "$1" in
    *"$2"*) return 0 ;;
    *) return 1 ;;
  esac
}

in_list() {
  local needle="$1" item
  shift
  for item in "$@"; do
    [ "$item" = "$needle" ] && return 0
  done
  return 1
}

# ---------- ownership ----------

container_label() { # VAR id key
  capture "$1" docker inspect -f "{{ index .Config.Labels \"$3\" }}" "$2"
}

# Mounts: tmpfs, or the project's own named volume. A bind mount or any other volume is refused.
verify_mounts() {
  local id="$1" name="$2" mounts type vname rest
  capture mounts docker inspect -f '{{range .Mounts}}{{.Type}}|{{.Name}}|{{.Destination}}{{"\n"}}{{end}}' "$id" || return 1
  while IFS='|' read -r type vname rest; do
    [ -n "$type" ] || continue
    case "$type" in
      tmpfs) ;;
      volume) [ "$vname" = "$EXPECTED_VOLUME" ] || { bad "container $name mounts a volume that is not $EXPECTED_VOLUME"; return 1; } ;;
      *) bad "container $name has a $type mount; refusing"; return 1 ;;
    esac
  done <<<"$mounts"
}

# Networks: only the project's default network.
verify_networks() {
  local id="$1" name="$2" nets net
  capture nets docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{"\n"}}{{end}}' "$id" || return 1
  while IFS= read -r net; do
    [ -n "$net" ] || continue
    [ "$net" = "$EXPECTED_NETWORK" ] || { bad "container $name is attached to unexpected network '$net'"; return 1; }
  done <<<"$nets"
}

# A container of the Compose project: project, service, canonical config file, working dir, mounts, networks.
verify_owned() {
  local id="$1" name project service cfg wd
  capture name docker inspect -f '{{ .Name }}' "$id" || return 1
  name="${name#/}"
  # the probe inherits the image's Compose labels; it is recognised by its exact name, never by labels
  if [ "$name" = "$NOINIT_NAME" ]; then verify_probe "$id"; return; fi
  container_label project "$id" com.docker.compose.project || return 1
  [ "$project" = "$PROJECT" ] || { bad "container $name is not in project $PROJECT"; return 1; }
  container_label service "$id" com.docker.compose.service || return 1
  in_list "$service" "${SERVICES[@]}" || { bad "container $name has unexpected service '$service'"; return 1; }
  container_label cfg "$id" com.docker.compose.project.config_files || return 1
  [ "$cfg" = "$CANONICAL_CONFIG" ] || { bad "container $name was not created from $CANONICAL_CONFIG"; return 1; }
  container_label wd "$id" com.docker.compose.project.working_dir || return 1
  [ "$wd" = "$ROOT" ] || { bad "container $name has an unexpected working dir"; return 1; }
  verify_mounts "$id" "$name" || return 1
  verify_networks "$id" "$name" || return 1
}

# The one non-Compose container this script may create: the no-init signal probe, by exact name.
verify_probe() {
  local id="$1" name probe
  capture name docker inspect -f '{{ .Name }}' "$id" || return 1
  name="${name#/}"
  [ "$name" = "$NOINIT_NAME" ] || { bad "container '$name' looks like part of $PROJECT but is not; refusing"; return 1; }
  container_label probe "$id" "$PROBE_LABEL" || return 1
  [ "$probe" = "1" ] || { bad "container $name lacks the probe label; refusing"; return 1; }
  verify_mounts "$id" "$name" || return 1
  verify_networks "$id" "$name" || return 1
}

verify_known() { # a container that may legitimately touch our network or volume
  local id="$1" project name
  capture name docker inspect -f '{{ .Name }}' "$id" || return 1
  name="${name#/}"
  if [ "$name" = "$NOINIT_NAME" ]; then verify_probe "$id"; return; fi
  container_label project "$id" com.docker.compose.project || return 1
  if [ "$project" = "$PROJECT" ]; then verify_owned "$id"; else verify_probe "$id"; fi
}

verify_each_container() { # fn filter...
  local fn="$1" ids id
  shift
  capture ids docker ps -aq "$@" || return 1
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    "$fn" "$id" || return 1
  done <<<"$ids"
}

# Everything labelled or named like this project must be exactly the expected, owned set.
check_project_resources() {
  local ids id project
  verify_each_container verify_owned --filter "label=com.docker.compose.project=$PROJECT" || return 1
  # lookalike names: anything called ${PROJECT}-* that is not Compose-owned must be the exact probe
  capture ids docker ps -aq --filter "name=${PROJECT}-" || return 1
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    container_label project "$id" com.docker.compose.project || return 1
    [ "$project" = "$PROJECT" ] && continue
    verify_probe "$id" || return 1
  done <<<"$ids"
  # whoever is attached to our network or mounts our volume must be known
  verify_each_container verify_known --filter "network=$EXPECTED_NETWORK" || return 1
  verify_each_container verify_known --filter "volume=$EXPECTED_VOLUME" || return 1
  verify_named_resource network "$EXPECTED_NETWORK" com.docker.compose.network default || return 1
  verify_named_resource volume "$EXPECTED_VOLUME" com.docker.compose.volume pgdata || return 1
}

# A network or volume of this project: nothing named or labelled like it except the expected one, and
# the expected one must carry this project's labels (a lookalike created by hand does not).
verify_named_resource() { # kind expected-name label-key label-value
  local kind="$1" expected="$2" key="$3" value="$4" names res present project l
  if [ "$kind" = network ]; then
    capture names docker network ls --filter "name=$PROJECT" --format '{{ .Name }}' || return 1
  else
    capture names docker volume ls -q --filter "name=$PROJECT" || return 1
  fi
  present=0
  while IFS= read -r res; do
    [ -n "$res" ] || continue
    [ "$res" = "$expected" ] || { bad "$kind '$res' looks like part of $PROJECT but is not $expected; refusing"; return 1; }
    present=1
  done <<<"$names"
  if [ "$kind" = network ]; then
    capture names docker network ls --filter "label=com.docker.compose.project=$PROJECT" --format '{{ .Name }}' || return 1
  else
    capture names docker volume ls -q --filter "label=com.docker.compose.project=$PROJECT" || return 1
  fi
  while IFS= read -r res; do
    [ -n "$res" ] || continue
    [ "$res" = "$expected" ] || { bad "unexpected $kind '$res' labelled for project $PROJECT"; return 1; }
  done <<<"$names"
  [ "$present" = 1 ] || return 0
  capture project docker "$kind" inspect -f '{{ index .Labels "com.docker.compose.project" }}' "$expected" || return 1
  [ "$project" = "$PROJECT" ] || { bad "$kind $expected exists but is not labelled for $PROJECT; refusing"; return 1; }
  capture l docker "$kind" inspect -f "{{ index .Labels \"$key\" }}" "$expected" || return 1
  [ "$l" = "$value" ] || { bad "$kind $expected has an unexpected Compose label; refusing"; return 1; }
}

# A new run starts from nothing: any container, network or volume of this project is refused.
assert_clean_slate() {
  local out
  capture out docker ps -aq --filter "label=com.docker.compose.project=$PROJECT" || return 1
  [ -z "$out" ] || { bad "pre-existing $PROJECT containers; run scripts/smoke-image.sh down first"; return 1; }
  capture out docker ps -aq --filter "name=${PROJECT}-" || return 1
  [ -z "$out" ] || { bad "pre-existing containers named ${PROJECT}-*; refusing"; return 1; }
  capture out docker network ls --filter "name=$PROJECT" --format '{{ .Name }}' || return 1
  [ -z "$out" ] || { bad "pre-existing network named like $PROJECT; refusing"; return 1; }
  capture out docker network ls --filter "label=com.docker.compose.project=$PROJECT" --format '{{ .Name }}' || return 1
  [ -z "$out" ] || { bad "pre-existing network labelled for $PROJECT; refusing"; return 1; }
  capture out docker volume ls -q --filter "name=$PROJECT" || return 1
  [ -z "$out" ] || { bad "pre-existing volume named like $PROJECT; refusing"; return 1; }
  capture out docker volume ls -q --filter "label=com.docker.compose.project=$PROJECT" || return 1
  [ -z "$out" ] || { bad "pre-existing volume labelled for $PROJECT; refusing"; return 1; }
}

# ---------- environment, lock, tags ----------

# Compose lets shell variables beat --env-file, so any inherited value could redirect the stack.
refuse_inherited_env() {
  local name found=""
  for name in JWT_SECRET POSTGRES_USER POSTGRES_PASSWORD POSTGRES_DB REDIS_PASSWORD APP_BIND APP_PORT \
              APP_IMAGE MIGRATE_IMAGE ENABLE_SWAGGER CORS_ORIGINS TRUST_PROXY; do
    [ -n "$(compgen -e "$name")" ] && found="$found $name"
  done
  for name in $(compgen -e); do
    case "$name" in COMPOSE_*) found="$found $name" ;; esac
  done
  [ -z "$found" ] || { bad "refusing to run with inherited variables that override Compose:$found"; return 1; }
}

LOCK_HELD=0
acquire_lock() {
  local dir="${SMOKE_LOCK_DIR:-${TMPDIR:-/tmp}/ev-charging-smoke.lock}" pid=""
  if mkdir "$dir" 2>/dev/null; then
    if ! echo "$$" >"$dir/pid"; then rmdir "$dir" 2>/dev/null; bad "could not write the lock file"; return 1; fi
    LOCK_HELD=1
    return 0
  fi
  pid="$(cat "$dir/pid" 2>/dev/null || true)"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    bad "another smoke run (pid $pid) holds $dir"
  else
    bad "stale or unreadable lock $dir (pid '${pid:-unknown}' is not running); verify nothing is running, then remove it"
  fi
  return 1
}
release_lock() {
  local dir="${SMOKE_LOCK_DIR:-${TMPDIR:-/tmp}/ev-charging-smoke.lock}"
  [ "$LOCK_HELD" = 1 ] || return 0
  rm -f "$dir/pid" || { bad "could not remove the lock file"; return 1; }
  rmdir "$dir" || { bad "could not remove the lock directory"; return 1; }
  LOCK_HELD=0
}

# Per-run image tags (including the canary builds); none may exist already.
init_tags() {
  local suffix tag out
  suffix="$(openssl rand -hex 4)" || { bad "could not generate a run id"; return 1; }
  [ "${#suffix}" = 8 ] || { bad "unexpected run id"; return 1; }
  RUN_ID="$suffix"
  APP_TAG="ev-charging-api:smoke-$RUN_ID"
  MIGRATE_TAG="ev-charging-migrate:smoke-$RUN_ID"
  CANARY_TAGS=""
  for tag in runtime migrate build prod-deps; do CANARY_TAGS="$CANARY_TAGS ev-charging-canary:$RUN_ID-$tag"; done
  for tag in "$APP_TAG" "$MIGRATE_TAG" $CANARY_TAGS; do
    capture out docker images -q "$tag" || return 1
    [ -z "$out" ] || { bad "image tag $tag already exists; refusing"; return 1; }
  done
}

# ---------- resolved configuration and live targets ----------
GUARD_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"

# The resolved Compose configuration must equal, exactly, what the generated env file implies.
verify_compose_config() {
  local json
  capture json compose --profile release config --format json || return 1
  SMOKE_PROJECT="$PROJECT" SMOKE_APP_IMAGE="$APP_TAG" SMOKE_MIGRATE_IMAGE="$MIGRATE_TAG" \
    python3 -I "$GUARD_LIB_DIR/smoke_config_check.py" compose "$ENVF" <<<"$json" \
    || { bad "resolved configuration does not match the generated disposable values"; return 1; }
}

# Live containers before anything is migrated: ours, exact credentials, nothing published, empty database.
verify_live_targets() {
  local svc id json tables
  check_project_resources || return 1
  for svc in postgres redis; do
    capture id compose ps -q "$svc" || return 1
    [ -n "$id" ] || { bad "$svc container not found"; return 1; }
    verify_owned "$id" || return 1
    capture json docker inspect "$id" || return 1
    python3 -I "$GUARD_LIB_DIR/smoke_config_check.py" container "$svc" "$ENVF" <<<"$json" \
      || { bad "$svc container does not match the generated disposable values"; return 1; }
    if [ "$svc" = postgres ]; then
      capture tables docker exec "$id" psql -U ev_smoke -d "$EXPECT_DB" -tAc \
        "select count(*) from pg_tables where schemaname = 'public'" || return 1
      [ "$tables" = "0" ] || { bad "the disposable database is not empty ($tables tables)"; return 1; }
    fi
  done
}

# ---------- cleanup ----------

# Removes this project's resources, but only after they verify as ours; succeeds only when none remain.
cleanup_resources() {
  local ids id rc=0
  [ "${STARTED:-0}" = 1 ] || return 0
  check_project_resources || { bad "resources did not verify as ours; NOT removing anything"; return 1; }
  capture ids docker ps -aq --filter "name=^/${NOINIT_NAME}\$" || return 1
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    verify_probe "$id" || return 1
    docker rm -f "$NOINIT_NAME" >/dev/null 2>&1 || { bad "could not remove $NOINIT_NAME"; rc=1; }
  done <<<"$ids"
  compose down -v --remove-orphans >/dev/null 2>&1 || { bad "compose down failed"; rc=1; }
  assert_clean_slate || { bad "resources of $PROJECT remain after cleanup"; rc=1; }
  return "$rc"
}

# Exit status of the whole run: the original failure wins; a cleanup failure alone also fails it.
final_status() { # original cleanup
  if [ "$1" -ne 0 ]; then echo "$1"; elif [ "$2" -ne 0 ]; then echo 1; else echo 0; fi
}

# ---------- image scanning ----------

# scan_image IMAGE PATTERNS_FILE [PATH_SUFFIX...]
# `docker save IMAGE | scanner`. The WHOLE PIPESTATUS array is copied by the very first statement
# after the pipeline (any other command, even an assignment of a different value, would reset it).
# Scanner exit: 0 clean, 1 secret found, anything else = could not scan. Both statuses are checked
# and every non-clean outcome fails.
scan_image() {
  local image="$1" patterns="$2" statuses save_rc scan_rc had_e=0
  shift 2
  case $- in *e*) had_e=1 ;; esac
  set +e
  docker save "$image" | python3 -I "$GUARD_LIB_DIR/scan_image_archive.py" "$patterns" "$@"
  statuses=("${PIPESTATUS[@]}")
  [ "$had_e" = 1 ] && set -e
  save_rc="${statuses[0]:-}"; scan_rc="${statuses[1]:-}"
  [ "${#statuses[@]}" -eq 2 ] || { bad "unexpected pipeline status while scanning $image"; return 1; }
  [ "$save_rc" = 0 ] || { bad "docker save $image failed (exit $save_rc); not scanned"; return 1; }
  case "$scan_rc" in
    0) return 0 ;;
    1) bad "secret material found in the layers of $image"; return 1 ;;
    *) bad "could not scan the layers of $image (scanner exit $scan_rc)"; return 1 ;;
  esac
}

# scan_fs IMAGE FIND-EXPRESSION  Runs `find` over the image filesystem as root (so no directory is
# unreadable) with only /proc, /sys, /dev and the system CA directories pruned. find's exit status is
# checked: any error (not just "nothing found") fails. Prints the matches on stdout.
scan_fs() {
  local image="$1" expr="$2" out
  capture out docker run --rm --user 0 --label "${PROBE_LABEL:-ev-charging-smoke-probe}=1" --entrypoint sh "$image" -c \
    "find / -xdev \\( -path /proc -o -path /sys -o -path /dev -o -path /etc/ssl -o -path /usr/share/ca-certificates \\) -prune -o $expr -print" \
    || { bad "filesystem scan of $image failed"; return 1; }
  [ -z "$out" ] || { bad "unexpected files in $image: $out"; return 1; }
}

# Docker memory headroom (an estimate, never a guarantee). Needs PROJECT and MIN_HEADROOM_BYTES.
# Blank lines (zero running containers) are ignored; any other unparsable line fails closed.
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
    NF == 0 { next }    # no containers: a here-string of empty text is still one blank line
    index($1, skip) == 1 { next }
    { b = bytes($2); if (b < 0) bad = 1; else sum += b }
    END { if (bad) print "ERR"; else printf "%.0f\n", sum }' <<<"$used")" || die "could not parse container memory usage"
  [[ "$used" =~ ^[0-9]+$ ]] || die "could not parse container memory usage"
  estimated=$((total - used))
  [ "$estimated" -ge "$MIN_HEADROOM_BYTES" ] || die "estimated free Docker memory ${estimated} B < ${MIN_HEADROOM_BYTES} B (estimate only)"
  note "estimated free Docker memory ${estimated} B (estimate, not a guarantee)"
}
