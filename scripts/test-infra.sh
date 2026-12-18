#!/usr/bin/env bash
# Manage the isolated test stack. Scoped strictly to Compose project ev-charging-test.
# Never reuses or removes anything it cannot positively identify as part of that project.
set -euo pipefail

PROJECT="ev-charging-test"
FILE="docker-compose.test.yml"
# service:container_name:internal_port:host_port
SERVICES=("postgres:ev_test_postgres:5432:55432" "redis:ev_test_redis:6379:56379")
EXPECTED_NETWORK="${PROJECT}_default"

# Memory policy: the earlier draft required Docker TOTAL memory >= 2 GiB, which ignores what other
# containers already use. This gate instead estimates FREE memory (total - usage of other running
# containers) and requires 1 GiB: the stack's hard limits are 512m + 128m = 640m (tmpfs counts
# toward them), leaving ~384m margin. 1 GiB of measured headroom is stricter than 2 GiB of total on
# a busy Docker VM, and looser on an idle one. It is an estimate, not a guarantee.
MIN_HEADROOM_BYTES=$((1024 * 1024 * 1024))

cd "$(dirname "$0")/.."
ROOT="$(pwd -P)"
CANONICAL_CONFIG="$ROOT/$FILE"

fail() { echo "test-infra: $*" >&2; exit 1; }
compose() { docker compose -p "$PROJECT" -f "$CANONICAL_CONFIG" "$@"; }

require_tools() {
  local tool
  for tool in docker lsof awk; do
    command -v "$tool" >/dev/null 2>&1 || fail "required tool '$tool' not found; aborting"
  done
  docker info >/dev/null 2>&1 || fail "cannot talk to the Docker daemon; aborting"
  docker compose version >/dev/null 2>&1 || fail "'docker compose' plugin not available; aborting"
  [ -f "$CANONICAL_CONFIG" ] || fail "$CANONICAL_CONFIG not found; aborting"
}

label() { docker inspect -f "{{ index .Config.Labels \"$2\" }}" "$1"; }
container_exists() { docker inspect "$1" >/dev/null 2>&1; }
container_running() { [ "$(docker inspect -f '{{ .State.Running }}' "$1")" = "true" ]; }

# Verify an EXISTING container is ours: project, service, canonical config path, port mapping.
verify_owned() {
  local service="$1" name="$2" cport="$3" hport="$4" got
  [ "$(label "$name" com.docker.compose.project)" = "$PROJECT" ] \
    || fail "container $name does not belong to Compose project $PROJECT; refusing"
  [ "$(label "$name" com.docker.compose.service)" = "$service" ] \
    || fail "container $name has an unexpected Compose service label; refusing"
  [ "$(label "$name" com.docker.compose.project.config_files)" = "$CANONICAL_CONFIG" ] \
    || fail "container $name was not created from the canonical $CANONICAL_CONFIG; refusing"
  [ "$(label "$name" com.docker.compose.project.working_dir)" = "$ROOT" ] \
    || fail "container $name has an unexpected Compose working dir; refusing"
  got="$(docker inspect -f '{{ range $p, $b := .HostConfig.PortBindings }}{{ $p }}={{ range $b }}{{ .HostIp }}:{{ .HostPort }} {{ end }}{{ end }}' "$name")"
  [ "$got" = "${cport}/tcp=127.0.0.1:${hport} " ] \
    || fail "container $name has an unexpected port mapping; refusing"
}

# Every service is checked on its own: exists+ours (running or stopped) or absent.
# A host port must be free unless a RUNNING verified container of ours is the one holding it.
check_ports_and_names() {
  local spec service name cport hport
  for spec in "${SERVICES[@]}"; do
    IFS=: read -r service name cport hport <<<"$spec"
    if container_exists "$name"; then
      verify_owned "$service" "$name" "$cport" "$hport"
      if container_running "$name"; then
        continue   # our own running container legitimately holds the port
      fi
    fi
    if lsof -nP -iTCP:"$hport" -sTCP:LISTEN >/dev/null 2>&1; then
      fail "port $hport is in use by a process that is not this test stack"
    fi
  done
}

# Anything labelled with our project must be exactly the expected resources, else refuse.
check_project_resources() {
  local id name spec expected ok res
  for id in $(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT"); do
    name="$(docker inspect -f '{{ .Name }}' "$id")"; name="${name#/}"
    ok=0
    for spec in "${SERVICES[@]}"; do
      IFS=: read -r _ expected _ _ <<<"$spec"
      if [ "$name" = "$expected" ]; then ok=1; fi
    done
    [ "$ok" = 1 ] || fail "unexpected container '$name' in project $PROJECT; refusing"
  done
  for res in $(docker network ls --filter "label=com.docker.compose.project=$PROJECT" --format '{{ .Name }}'); do
    [ "$res" = "$EXPECTED_NETWORK" ] || fail "unexpected network '$res' in project $PROJECT; refusing"
  done
  res="$(docker volume ls -q --filter "label=com.docker.compose.project=$PROJECT")"
  [ -z "$res" ] || fail "unexpected volume(s) in project $PROJECT (stack declares none); refusing"
}

# Estimate = Docker total memory - memory used by running containers, excluding ONLY the two
# verified test containers (they are being converged, not extra load). Not a guarantee.
check_memory() {
  local total used skip=" " spec name estimated
  for spec in "${SERVICES[@]}"; do
    IFS=: read -r _ name _ _ <<<"$spec"
    if container_exists "$name"; then skip="$skip$name "; fi   # verified by check_ports_and_names
  done
  total="$(docker info --format '{{.MemTotal}}')"
  [[ "$total" =~ ^[0-9]+$ ]] || fail "could not read Docker memory total; aborting"
  used="$(docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' | awk -v skip="$skip" '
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
    index(skip, " " $1 " ") { next }
    { b = bytes($2); if (b < 0) bad = 1; else sum += b }
    END { if (bad) print "ERR"; else printf "%.0f\n", sum }')" || fail "could not read container memory usage; aborting"
  [[ "$used" =~ ^[0-9]+$ ]] || fail "could not parse container memory usage; aborting"
  estimated=$((total - used))
  [ "$estimated" -ge "$MIN_HEADROOM_BYTES" ] \
    || fail "estimated free Docker memory ${estimated} B < required ${MIN_HEADROOM_BYTES} B (estimate, not a guarantee)"
  echo "test-infra: estimated free Docker memory ${estimated} B (estimate only, not a guarantee)"
}

case "${1:-}" in
  up)
    require_tools
    check_ports_and_names
    check_project_resources
    check_memory
    compose up -d --wait   # --wait blocks until the healthchecks pass
    compose ps
    ;;
  down)
    require_tools
    for spec in "${SERVICES[@]}"; do
      IFS=: read -r service name cport hport <<<"$spec"
      if container_exists "$name"; then verify_owned "$service" "$name" "$cport" "$hport"; fi
    done
    check_project_resources
    # Scoped to this project; the stack declares no volumes (tmpfs only), so -v is a no-op safeguard.
    compose down -v --remove-orphans
    ;;
  *)
    fail "usage: $0 up|down"
    ;;
esac
