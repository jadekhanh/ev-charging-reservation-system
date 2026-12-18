"""Exact-value checks for the smoke test. Reads JSON on stdin, the generated env file by path.

  compose <env-file>              resolved `docker compose config --format json`
  container <service> <env-file>  `docker inspect` JSON of a live postgres/redis container

Compares against the exact values the env file implies (not just their format) and prints only the
NAMES of keys that differ, never a value. Exit 0 = identical, 1 = difference or unreadable input.
"""
import json
import os
import re
import sys

HEX = re.compile(r"^[0-9a-f]+$")


def load_env(path):
    values = {}
    with open(path) as handle:
        for line in handle:
            line = line.rstrip("\n")
            if line and not line.startswith("#"):
                key, _, value = line.partition("=")
                values[key] = value
    return values


def expected(env):
    problems = []
    jwt, pg, rd = env["JWT_SECRET"], env["POSTGRES_PASSWORD"], env["REDIS_PASSWORD"]
    user, db = env["POSTGRES_USER"], env["POSTGRES_DB"]
    if not (HEX.match(jwt) and len(jwt) == 64):
        problems.append("JWT_SECRET is not 64 hex characters")
    for name, value in (("POSTGRES_PASSWORD", pg), ("REDIS_PASSWORD", rd)):
        if not (HEX.match(value) and len(value) == 48):
            problems.append(name + " is not 48 hex characters")
    if user != "ev_smoke" or not re.match(r"^ev_smoke_[0-9a-f]{8}$", db):
        problems.append("POSTGRES_USER/POSTGRES_DB are not the disposable names")
    dburl = "postgresql://%s:%s@postgres:5432/%s" % (user, pg, db)
    services = {
        "app": {
            "NODE_ENV": "production",
            "PORT": "5000",
            "PAYMENT_PROVIDER": "mock",
            "SHUTDOWN_TIMEOUT_MS": "25000",
            "JWT_SECRET": jwt,
            "DATABASE_URL": dburl,
            "REDIS_URL": "redis://:%s@redis:6379/0" % rd,
            "CORS_ORIGINS": "",
            "TRUST_PROXY": "",
            "ENABLE_SWAGGER": env["ENABLE_SWAGGER"],
        },
        "migrate": {"DATABASE_URL": dburl},
        "postgres": {"POSTGRES_USER": user, "POSTGRES_DB": db, "POSTGRES_PASSWORD": pg},
        "redis": {"REDIS_PASSWORD": rd},
    }
    return services, problems


def diff_env(service, actual, wanted):
    problems = []
    for key in sorted(set(actual) | set(wanted)):
        if key not in wanted:
            problems.append("%s has unexpected variable %s" % (service, key))
        elif key not in actual:
            problems.append("%s is missing variable %s" % (service, key))
        elif actual[key] != wanted[key]:
            problems.append("%s.%s differs from the generated value" % (service, key))
    return problems


def check_compose(config, env):
    services, problems = expected(env)
    if config.get("name") != os.environ["SMOKE_PROJECT"]:
        problems.append("project name differs")
    cfg = config.get("services", {})
    for name, wanted in services.items():
        if name not in cfg:
            problems.append("service %s is missing" % name)
            continue
        problems += diff_env(name, cfg[name].get("environment") or {}, wanted)
    if set(cfg) != set(services):
        problems.append("unexpected set of services")
    for name, key in (("app", "SMOKE_APP_IMAGE"), ("migrate", "SMOKE_MIGRATE_IMAGE")):
        if cfg.get(name, {}).get("image") != os.environ[key]:
            problems.append("%s image differs from the per-run tag" % name)
    for name in ("postgres", "redis", "migrate"):
        if cfg.get(name, {}).get("ports"):
            problems.append("%s publishes ports" % name)
    ports = cfg.get("app", {}).get("ports") or []
    if len(ports) != 1 or ports[0].get("host_ip") != "127.0.0.1" or ports[0].get("target") != 5000 or ports[0].get("published"):
        problems.append("app ports are not a single ephemeral 127.0.0.1 binding")
    if set((config.get("volumes") or {})) != {"pgdata"}:
        problems.append("unexpected top-level volumes")
    if not set((config.get("networks") or {})) <= {"default"}:
        problems.append("unexpected top-level networks")
    return problems


def check_container(service, inspected, env):
    services, problems = expected(env)
    if not isinstance(inspected, list) or len(inspected) != 1:
        return problems + ["unexpected inspect output"]
    info = inspected[0]
    actual = {}
    for entry in info.get("Config", {}).get("Env", []):
        key, _, value = entry.partition("=")
        actual[key] = value
    for key, value in services[service].items():
        if key not in actual:
            problems.append("%s is missing variable %s" % (service, key))
        elif actual[key] != value:
            problems.append("%s.%s differs from the generated value" % (service, key))
    if info.get("HostConfig", {}).get("PortBindings"):
        problems.append("%s publishes ports" % service)
    return problems


def main():
    try:
        mode = sys.argv[1]
        if mode == "compose":
            problems = check_compose(json.load(sys.stdin), load_env(sys.argv[2]))
        elif mode == "container":
            problems = check_container(sys.argv[2], json.load(sys.stdin), load_env(sys.argv[3]))
        else:
            problems = ["unknown mode"]
    except Exception as error:  # unreadable input is a failure, never a pass
        problems = ["could not check: %s" % type(error).__name__]
    for problem in problems:
        print("smoke_config_check: " + problem, file=sys.stderr)
    sys.exit(1 if problems else 0)


main()
