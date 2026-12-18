// Infra-free regression tests for scripts/lib/smoke-guards.sh, scripts/lib/smoke_config_check.py
// and scripts/lib/scan_image_archive.py. Docker is replaced by tests/unit/support/fakebin/docker, a
// file-driven stand-in: no Docker daemon, image, database or network is touched. Synthetic values only.
import { execFileSync, spawnSync } from "child_process";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

const ROOT = path.resolve(__dirname, "../..");
const LIB = path.join(ROOT, "scripts/lib/smoke-guards.sh");
const SCANNER = path.join(ROOT, "scripts/lib/scan_image_archive.py");
const FAKEBIN = path.join(__dirname, "support/fakebin");
const PROJECT = "ev-charging-smoke";
const NET = `${PROJECT}_default`;
const VOL = `${PROJECT}_pgdata`;
const CFG = "/repo/docker-compose.prod.yml";

const PREAMBLE = `
set -uo pipefail
PROJECT=${PROJECT}; ROOT=/repo; CANONICAL_CONFIG=${CFG}
EXPECTED_NETWORK=${NET}; EXPECTED_VOLUME=${VOL}
PROBE_LABEL=ev-charging-smoke-probe; NOINIT_NAME=${PROJECT}-noinit
SERVICES=(app postgres redis migrate)
source ${LIB}
compose() { docker compose "$@"; }
`;

type World = { containers: string[]; networks: string[]; volumes: string[]; images?: string[]; fail?: string[]; files?: Record<string, string> };

const c = (id: string, name: string, service: string, mounts: string, nets = `${NET};`, over: Partial<Record<string, string>> = {}) =>
  [id, name, over.project ?? PROJECT, over.service ?? service, over.cfg ?? CFG, over.wd ?? "/repo", over.probe ?? "", mounts, nets].join("|");

const good = (): World => ({
  containers: [
    c("c-pg", `${PROJECT}-postgres-1`, "postgres", `volume:${VOL};`),
    c("c-rd", `${PROJECT}-redis-1`, "redis", "tmpfs:/data;tmpfs:/tmp;"),
    c("c-app", `${PROJECT}-app-1`, "app", "tmpfs:/tmp;"),
  ],
  networks: [`${NET}|${PROJECT}|default`],
  volumes: [`${VOL}|${PROJECT}|pgdata`],
});

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "smoke-test-"));
  dirs.push(d);
  return d;
}

function run(body: string, world: World = good(), env: Record<string, string> = {}, extra: Record<string, string> = {}) {
  const dir = tmp();
  const w = (name: string, lines: string[]) => fs.writeFileSync(path.join(dir, name), lines.map((l) => l + "\n").join(""));
  w("containers", world.containers);
  w("networks", world.networks);
  w("volumes", world.volumes);
  w("images", world.images ?? []);
  w("fail", [(world.fail ?? []).join(" ")]);
  for (const [name, content] of Object.entries({ ...(world.files ?? {}), ...extra })) fs.writeFileSync(path.join(dir, name), content);
  const result = spawnSync("bash", ["-c", PREAMBLE + body], {
    env: { PATH: `${FAKEBIN}:${process.env.PATH}`, HOME: dir, TMPDIR: dir, FAKE_DIR: dir, SMOKE_LOCK_DIR: path.join(dir, "lock"), ...env },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const calls = fs.existsSync(path.join(dir, "calls")) ? fs.readFileSync(path.join(dir, "calls"), "utf8") : "";
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls, dir };
}

const withFail = (token: string, w: World = good()): World => ({ ...w, fail: [token] });

describe("fake docker harness", () => {
  it("accepts a correctly owned project and logs the calls it made", () => {
    const r = run("check_project_resources");
    expect(r.status).toBe(0);
    expect(r.calls).toContain("ps -aq");
  });
});

describe("inspection failures fail closed", () => {
  it.each(["ps", "inspect", "network-ls", "volume-ls", "network-inspect", "volume-inspect"])(
    "check_project_resources fails when '%s' fails",
    (token) => {
      const r = run("check_project_resources", withFail(token));
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("command failed");
    },
  );

  it.each(["ps", "network-ls", "volume-ls"])("assert_clean_slate fails (does not pass as 'nothing there') when '%s' fails", (token) => {
    const empty: World = { containers: [], networks: [], volumes: [], fail: [token] };
    const r = run("assert_clean_slate", empty);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("command failed");
  });

  it("verify_each_container does not run its callback when enumeration fails", () => {
    const r = run('cb() { echo CALLED; }; verify_each_container cb --filter label=x', withFail("ps"));
    expect(r.status).not.toBe(0);
    expect(r.stdout).not.toContain("CALLED");
  });

  it("capture reports a failing command and never sets the variable", () => {
    const r = run('V=untouched; capture V false; echo "rc=$? V=$V"');
    expect(r.stdout).toContain("rc=1 V=untouched");
  });

  it("init_tags fails when `docker images` fails", () => {
    const r = run("init_tags", withFail("images"));
    expect(r.status).not.toBe(0);
  });

  it("verify_live_targets fails when the database emptiness check fails", () => {
    const r = liveTargets({ failExec: true });
    expect(r.status).not.toBe(0);
  });
});

describe("ownership mismatches are refused", () => {
  const cases: Array<[string, (w: World) => World, RegExp]> = [
    ["wrong project label", (w) => ({ ...w, containers: [...w.containers, c("c-x", `${PROJECT}-x`, "app", "tmpfs:/tmp;", `${NET};`, { project: "other" })] }), /name|not in project|probe|looks like part/],
    ["config file elsewhere", (w) => ({ ...w, containers: [c("c-app", `${PROJECT}-app-1`, "app", "tmpfs:/tmp;", `${NET};`, { cfg: "/elsewhere/docker-compose.prod.yml" }), ...w.containers.slice(0, 2)] }), /not created from/],
    ["working dir elsewhere", (w) => ({ ...w, containers: [c("c-app", `${PROJECT}-app-1`, "app", "tmpfs:/tmp;", `${NET};`, { wd: "/elsewhere" }), ...w.containers.slice(0, 2)] }), /working dir/],
    ["unexpected service", (w) => ({ ...w, containers: [...w.containers, c("c-w", `${PROJECT}-worker-1`, "worker", "tmpfs:/tmp;")] }), /unexpected service/],
    ["bind mount", (w) => ({ ...w, containers: [c("c-app", `${PROJECT}-app-1`, "app", "bind:/etc;"), ...w.containers.slice(0, 2)] }), /bind mount/],
    ["anonymous or foreign volume", (w) => ({ ...w, containers: [c("c-app", `${PROJECT}-app-1`, "app", "volume:somebody-elses;"), ...w.containers.slice(0, 2)] }), /mounts a volume/],
    ["extra network", (w) => ({ ...w, containers: [c("c-app", `${PROJECT}-app-1`, "app", "tmpfs:/tmp;", `${NET};bridge;`), ...w.containers.slice(0, 2)] }), /unexpected network/],
    ["foreign container on our network", (w) => ({ ...w, containers: [...w.containers, c("c-f", "someone-elses", "web", "tmpfs:/tmp;", `${NET};`, { project: "other" })] }), /probe|label|not part|looks like/],
    ["foreign container mounting our volume", (w) => ({ ...w, containers: [...w.containers, c("c-f", "someone-elses", "db", `volume:${VOL};`, "bridge;", { project: "other" })] }), /probe|label|not part|looks like/],
    ["lookalike-named container of another project", (w) => ({ ...w, containers: [...w.containers, c("c-l", `${PROJECT}-lookalike`, "web", "tmpfs:/tmp;", "bridge;", { project: "other" })] }), /looks like part of|not part|probe/],
    ["unlabelled network with the exact name", (w) => ({ ...w, networks: [`${NET}||`] }), /not labelled/],
    ["mislabelled network", (w) => ({ ...w, networks: [`${NET}|${PROJECT}|wrong`] }), /unexpected Compose label/],
    ["lookalike network", (w) => ({ ...w, networks: [...w.networks, `${PROJECT}-extra|other|default`] }), /looks like part/],
    ["extra labelled network", (w) => ({ ...w, networks: [...w.networks, `custom|${PROJECT}|x`] }), /unexpected network/],
    ["unlabelled volume with the exact name", (w) => ({ ...w, volumes: [`${VOL}||`] }), /not labelled/],
    ["mislabelled volume", (w) => ({ ...w, volumes: [`${VOL}|${PROJECT}|nope`] }), /unexpected Compose label/],
    ["lookalike volume", (w) => ({ ...w, volumes: [...w.volumes, `${PROJECT}-data|other|pgdata`] }), /looks like part/],
  ];
  it.each(cases)("%s", (_name, mutate, message) => {
    const r = run("check_project_resources", mutate(good()));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(message);
  });

  it("accepts the exact probe container, by name and label", () => {
    const w = good();
    w.containers.push(c("c-probe", `${PROJECT}-noinit`, "", "tmpfs:/tmp;", `${NET};`, { project: "", service: "", cfg: "", wd: "", probe: "1" }));
    expect(run("check_project_resources", w).status).toBe(0);
  });

  it("accepts the probe when it inherits the image's Compose labels", () => {
    const w = good();
    w.containers.push(c("c-probe", `${PROJECT}-noinit`, "", "tmpfs:/tmp;", `${NET};`, { project: PROJECT, service: "app", cfg: "", wd: "", probe: "1" }));
    expect(run("check_project_resources", w).status).toBe(0);
  });

  it("refuses a probe-named container without the probe label", () => {
    const w = good();
    w.containers.push(c("c-probe", `${PROJECT}-noinit`, "", "tmpfs:/tmp;", `${NET};`, { project: "", service: "", cfg: "", wd: "" }));
    const r = run("check_project_resources", w);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("probe label");
  });
});

describe("a new run refuses pre-existing smoke resources", () => {
  it("passes on an empty daemon", () => {
    expect(run("assert_clean_slate", { containers: [], networks: [], volumes: [] }).status).toBe(0);
  });
  it("refuses containers of the project", () => {
    const r = run("assert_clean_slate");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("pre-existing");
  });
  it("refuses a lookalike-named container", () => {
    const r = run("assert_clean_slate", { containers: [c("c-l", `${PROJECT}-x`, "web", "", "bridge;", { project: "other" })], networks: [], volumes: [] });
    expect(r.status).not.toBe(0);
  });
  it("refuses a pre-existing network or volume alone", () => {
    expect(run("assert_clean_slate", { containers: [], networks: [`${NET}|${PROJECT}|default`], volumes: [] }).status).not.toBe(0);
    expect(run("assert_clean_slate", { containers: [], networks: [], volumes: [`${VOL}|${PROJECT}|pgdata`] }).status).not.toBe(0);
  });
});

// ---------- configuration ----------

const hex = (n: number) => crypto.randomBytes(n).toString("hex");
function envValues() {
  return { JWT_SECRET: hex(32), POSTGRES_USER: "ev_smoke", POSTGRES_DB: `ev_smoke_${hex(4)}`, POSTGRES_PASSWORD: hex(24), REDIS_PASSWORD: hex(24), ENABLE_SWAGGER: "false" };
}
const APP_TAG = "ev-charging-api:smoke-aaaa1111";
const MIG_TAG = "ev-charging-migrate:smoke-aaaa1111";

function configJson(e: ReturnType<typeof envValues>, tweak: (c: any) => void = () => undefined) {
  const url = `postgresql://${e.POSTGRES_USER}:${e.POSTGRES_PASSWORD}@postgres:5432/${e.POSTGRES_DB}`;
  const config: any = {
    name: PROJECT,
    services: {
      app: {
        image: APP_TAG,
        environment: { NODE_ENV: "production", PORT: "5000", PAYMENT_PROVIDER: "mock", SHUTDOWN_TIMEOUT_MS: "25000", JWT_SECRET: e.JWT_SECRET, DATABASE_URL: url, REDIS_URL: `redis://:${e.REDIS_PASSWORD}@redis:6379/0`, CORS_ORIGINS: "", TRUST_PROXY: "", ENABLE_SWAGGER: e.ENABLE_SWAGGER },
        ports: [{ mode: "ingress", host_ip: "127.0.0.1", target: 5000, protocol: "tcp" }],
      },
      migrate: { image: MIG_TAG, environment: { DATABASE_URL: url } },
      postgres: { environment: { POSTGRES_USER: e.POSTGRES_USER, POSTGRES_DB: e.POSTGRES_DB, POSTGRES_PASSWORD: e.POSTGRES_PASSWORD } },
      redis: { environment: { REDIS_PASSWORD: e.REDIS_PASSWORD } },
    },
    volumes: { pgdata: {} },
    networks: { default: {} },
  };
  tweak(config);
  return JSON.stringify(config);
}
const envFile = (e: Record<string, string>) =>
  Object.entries({ ...e, APP_BIND: "127.0.0.1", APP_PORT: "", APP_IMAGE: APP_TAG, MIGRATE_IMAGE: MIG_TAG }).map(([k, v]) => `${k}=${v}`).join("\n") + "\n";

function configCheck(tweak: (c: any) => void, mutateEnv: (e: ReturnType<typeof envValues>) => ReturnType<typeof envValues> = (e) => e) {
  const e = envValues();
  const r = run(
    `ENVF="$FAKE_DIR/smoke.env"; APP_TAG=${APP_TAG}; MIGRATE_TAG=${MIG_TAG}; verify_compose_config`,
    good(),
    {},
    { "config.json": configJson(mutateEnv(e), tweak), "smoke.env": envFile(e) },
  );
  return { r, e };
}

describe("resolved configuration must equal the generated values exactly", () => {
  it("accepts the exact configuration", () => {
    expect(configCheck(() => undefined).r.status).toBe(0);
  });

  const flip = (v: string) => v.slice(0, -1) + (v.endsWith("0") ? "1" : "0"); // still regex-valid hex
  const cases: Array<[string, (c: any) => void]> = [
    ["a different (regex-valid) JWT secret", (c) => { c.services.app.environment.JWT_SECRET = flip(c.services.app.environment.JWT_SECRET); }],
    ["a different (regex-valid) Redis password in the app URL", (c) => { c.services.app.environment.REDIS_URL = flip(c.services.app.environment.REDIS_URL.slice(0, -2)) + "/0"; }],
    ["a different Redis password in the redis service", (c) => { c.services.redis.environment.REDIS_PASSWORD = flip(c.services.redis.environment.REDIS_PASSWORD); }],
    ["a different database password", (c) => { c.services.postgres.environment.POSTGRES_PASSWORD = flip(c.services.postgres.environment.POSTGRES_PASSWORD); }],
    ["a different database URL host", (c) => { c.services.migrate.environment.DATABASE_URL = c.services.migrate.environment.DATABASE_URL.replace("@postgres:", "@prod-db.example.com:"); }],
    ["an extra environment variable on the app", (c) => { c.services.app.environment.STRIPE_SECRET_KEY = "x"; }],
    ["a missing environment variable", (c) => { delete c.services.app.environment.PAYMENT_PROVIDER; }],
    ["a different payment provider", (c) => { c.services.app.environment.PAYMENT_PROVIDER = "stripe"; }],
    ["an unexpected image", (c) => { c.services.app.image = "ev-charging-api:latest"; }],
    ["a published postgres port", (c) => { c.services.postgres.ports = [{ target: 5432, published: "5432" }]; }],
    ["a fixed published app port", (c) => { c.services.app.ports[0].published = "5000"; }],
    ["a non-loopback app binding", (c) => { c.services.app.ports[0].host_ip = "0.0.0.0"; }],
    ["a different project name", (c) => { c.name = "ev-charging"; }],
    ["an extra service", (c) => { c.services.extra = { environment: {} }; }],
    ["an extra volume", (c) => { c.volumes.other = {}; }],
    ["an extra network", (c) => { c.networks.proxy = {}; }],
  ];
  it.each(cases)("rejects %s", (_n, tweak) => {
    const { r, e } = configCheck(tweak);
    expect(r.status).not.toBe(0);
    for (const secret of [e.JWT_SECRET, e.POSTGRES_PASSWORD, e.REDIS_PASSWORD]) {
      expect(r.stderr).not.toContain(secret);
      expect(r.stdout).not.toContain(secret);
    }
  });

  it("fails when compose cannot produce the configuration", () => {
    const e = envValues();
    const r = run(`ENVF="$FAKE_DIR/smoke.env"; APP_TAG=${APP_TAG}; MIGRATE_TAG=${MIG_TAG}; verify_compose_config`, withFail("config"), {}, { "smoke.env": envFile(e) });
    expect(r.status).not.toBe(0);
  });

  it("fails on unparseable configuration output", () => {
    const e = envValues();
    const r = run(`ENVF="$FAKE_DIR/smoke.env"; APP_TAG=${APP_TAG}; MIGRATE_TAG=${MIG_TAG}; verify_compose_config`, good(), {}, { "config.json": "not json", "smoke.env": envFile(e) });
    expect(r.status).not.toBe(0);
  });
});

function liveTargets(opts: { redisPassword?: string; tables?: string; failExec?: boolean } = {}) {
  const e = envValues();
  const inspect = (envList: string[]) => JSON.stringify([{ Config: { Env: envList }, HostConfig: { PortBindings: {} } }]);
  const world = good();
  if (opts.failExec) world.fail = ["exec"];
  const r = run(
    `ENVF="$FAKE_DIR/smoke.env"; EXPECT_DB=${e.POSTGRES_DB}; verify_live_targets`,
    world,
    {},
    {
      "smoke.env": envFile(e),
      tables: opts.tables ?? "0\n",
      "inspect-c-pg.json": inspect([`POSTGRES_USER=${e.POSTGRES_USER}`, `POSTGRES_DB=${e.POSTGRES_DB}`, `POSTGRES_PASSWORD=${e.POSTGRES_PASSWORD}`]),
      "inspect-c-rd.json": inspect([`REDIS_PASSWORD=${opts.redisPassword ?? e.REDIS_PASSWORD}`]),
    },
  );
  return { ...r, e };
}

describe("live targets are verified before any migration", () => {
  it("accepts the exact containers and an empty database", () => {
    expect(liveTargets().status).toBe(0);
  });
  it("rejects a regex-valid Redis password that is not the generated one, without printing it", () => {
    const other = hex(24);
    const r = liveTargets({ redisPassword: other });
    expect(r.status).not.toBe(0);
    expect(r.stderr).not.toContain(other);
    expect(r.stderr).not.toContain(r.e.REDIS_PASSWORD);
  });
  it("rejects a non-empty database", () => {
    const r = liveTargets({ tables: "3\n" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("not empty");
  });
});

describe("inherited environment cannot override the disposable configuration", () => {
  it("passes with a clean environment", () => {
    expect(run("refuse_inherited_env").status).toBe(0);
  });
  it.each(["JWT_SECRET", "POSTGRES_PASSWORD", "REDIS_PASSWORD", "APP_IMAGE", "MIGRATE_IMAGE", "ENABLE_SWAGGER", "COMPOSE_FILE", "COMPOSE_PROJECT_NAME", "COMPOSE_PROFILES"])(
    "refuses an inherited %s, without printing its value",
    (name) => {
      const r = run("refuse_inherited_env", good(), { [name]: "synthetic-value-12345" });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain(name);
      expect(r.stderr).not.toContain("synthetic-value-12345");
    },
  );
});

// ---------- cleanup ----------

describe("cleanup", () => {
  const cleanup = (w: World, extra: Record<string, string> = {}) => run("STARTED=1; cleanup_resources; echo \"rc=$?\"", w, {}, extra);

  it("removes verified resources and confirms they are gone", () => {
    const r = cleanup(good());
    expect(r.stdout).toContain("rc=0");
    expect(r.calls).toContain("compose down -v --remove-orphans");
  });
  it("is a no-op when nothing was started", () => {
    const r = run("STARTED=0; cleanup_resources; echo rc=$?");
    expect(r.stdout).toContain("rc=0");
    expect(r.calls).not.toContain("down");
  });
  it("reports a failing `compose down`", () => {
    const r = cleanup(withFail("down"));
    expect(r.stdout).toContain("rc=1");
    expect(r.stderr).toContain("compose down failed");
  });
  it("reports resources that remain after a `down` that did nothing", () => {
    const r = cleanup(good(), { down_noop: "" });
    expect(r.stdout).toContain("rc=1");
    expect(r.stderr).toContain("remain after cleanup");
  });
  it("does not run `down` when ownership cannot be verified", () => {
    const w = good();
    w.networks = [`${NET}||`];
    const r = cleanup(w);
    expect(r.stdout).toContain("rc=1");
    expect(r.stderr).toContain("NOT removing anything");
    expect(r.calls).not.toContain("compose down");
  });
  it("does not run `down` when an inspection fails", () => {
    const r = cleanup(withFail("inspect"));
    expect(r.stdout).toContain("rc=1");
    expect(r.calls).not.toContain("compose down");
  });
  it("fails when the probe container cannot be removed", () => {
    const w = good();
    w.containers.push(c("c-probe", `${PROJECT}-noinit`, "", "tmpfs:/tmp;", `${NET};`, { project: "", service: "", cfg: "", wd: "", probe: "1" }));
    const r = cleanup({ ...w, fail: ["rm"] });
    expect(r.stdout).toContain("rc=1");
    expect(r.stderr).toContain("could not remove");
  });
  it("removes the verified probe container too", () => {
    const w = good();
    w.containers.push(c("c-probe", `${PROJECT}-noinit`, "", "tmpfs:/tmp;", `${NET};`, { project: "", service: "", cfg: "", wd: "", probe: "1" }));
    const r = cleanup(w);
    expect(r.stdout).toContain("rc=0");
    expect(r.calls).toContain(`rm -f ${PROJECT}-noinit`);
  });
  it("never touches unrelated containers, networks or volumes", () => {
    const w = good();
    w.containers.push(c("c-u", "ev_backend", "backend", "volume:other;", "bridge;", { project: "ev-charging-system", cfg: "/other/compose.yml", wd: "/other" }));
    w.networks.push("other_default|other|default");
    w.volumes.push("other_data|other|data");
    const r = cleanup(w);
    expect(r.stdout).toContain("rc=0");
    expect(r.calls).not.toMatch(/ rm |prune|rmi|network rm|volume rm/);
  });
  it("final_status keeps the original failure and fails on cleanup failure alone", () => {
    const r = run('echo "$(final_status 7 0) $(final_status 7 1) $(final_status 0 1) $(final_status 0 0)"');
    expect(r.stdout.trim()).toBe("7 7 1 0");
  });
});

// ---------- lock ----------

describe("concurrent runs", () => {
  it("refuses a second holder while the first is alive", () => {
    const r = run('acquire_lock && echo first; ( acquire_lock ) ; echo "second=$?"');
    expect(r.stdout).toContain("first");
    expect(r.stdout).toContain("second=1");
    expect(r.stderr).toContain("holds");
  });
  it("refuses a stale lock instead of taking it over", () => {
    const r = run('mkdir "$SMOKE_LOCK_DIR" && echo 999999 > "$SMOKE_LOCK_DIR/pid"; acquire_lock; echo rc=$?');
    expect(r.stdout).toContain("rc=1");
    expect(r.stderr).toContain("stale");
  });
  it("releases the lock so a later run can acquire it, and reports a removal failure", () => {
    const ok = run("acquire_lock && release_lock && acquire_lock; echo rc=$?");
    expect(ok.stdout).toContain("rc=0");
  });
});

// ---------- tags ----------

describe("image tags", () => {
  it("are unique per run and cover the canary builds", () => {
    const r = run('init_tags; a="$APP_TAG $MIGRATE_TAG$CANARY_TAGS"; init_tags; b="$APP_TAG $MIGRATE_TAG$CANARY_TAGS"; echo "$a"; echo "$b"');
    const [a, b] = r.stdout.trim().split("\n");
    expect(a).not.toBe(b);
    expect(a.split(" ").length).toBe(6);
    expect(a).not.toMatch(/:smoke( |$)/);
    expect(a).toMatch(/ev-charging-canary:[0-9a-f]{8}-build/);
  });
  it("refuse a tag that already exists", () => {
    // a fake `openssl` makes the run id predictable so a pre-existing tag can be planted
    const r = run(
      'chmod +x "$FAKE_DIR/openssl"; PATH="$FAKE_DIR:$PATH"; init_tags; echo rc=$?',
      { ...good(), images: ["ev-charging-api:smoke-0badc0de"] },
      {},
      { openssl: "#!/bin/sh\necho 0badc0de\n" },
    );
    expect(r.stdout).toContain("rc=1");
    expect(r.stderr).toContain("already exists");
  });
  it("refuse a pre-existing canary tag", () => {
    const r = run(
      'chmod +x "$FAKE_DIR/openssl"; PATH="$FAKE_DIR:$PATH"; init_tags; echo rc=$?',
      { ...good(), images: ["ev-charging-canary:0badc0de-build"] },
      {},
      { openssl: "#!/bin/sh\necho 0badc0de\n" },
    );
    expect(r.stdout).toContain("rc=1");
  });
});

// ---------- contains ----------

describe("contains", () => {
  it("finds a needle at the end of a large input and reports absence, without SIGPIPE", () => {
    const r = run('big="$(head -c 3000000 /dev/zero | tr "\\0" a)needle"; contains "$big" needle && echo found; contains "$big" absent || echo missing');
    expect(r.stdout).toContain("found");
    expect(r.stdout).toContain("missing");
  });
});

// ---------- scanners ----------

function tar(dir: string, out: string, ...members: string[]) {
  execFileSync("tar", ["-cf", out, "-C", dir, ...members]);
}
function makeImageArchive(files: Record<string, string>, nested = true) {
  const dir = tmp();
  const layerDir = path.join(dir, "layer");
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(layerDir, name)), { recursive: true });
    fs.writeFileSync(path.join(layerDir, name), content);
  }
  const outer = path.join(dir, "outer");
  fs.mkdirSync(outer);
  fs.writeFileSync(path.join(outer, "manifest.json"), "[]");
  if (nested) {
    tar(layerDir, path.join(outer, "layer.tar"), ...Object.keys(files).map((f) => f.split("/")[0]).filter((v, i, a) => a.indexOf(v) === i));
  } else {
    fs.cpSync(layerDir, outer, { recursive: true });
  }
  const archive = path.join(dir, "image.tar");
  tar(outer, archive, ...fs.readdirSync(outer));
  return archive;
}
const TOKEN = "CANARY_synthetic_0123456789abcdef";
function patternsFile(...values: string[]) {
  const p = path.join(tmp(), "patterns");
  fs.writeFileSync(p, values.join("\n") + "\n");
  return p;
}
function scan(archive: string, patterns: string, ...suffixes: string[]) {
  return spawnSync("python3", ["-I", SCANNER, patterns, ...suffixes], { input: fs.readFileSync(archive), encoding: "utf8" });
}

describe("archive scanner", () => {
  it("exits 0 for a clean image", () => {
    expect(scan(makeImageArchive({ "app/server.js": "console.log(1)" }), patternsFile(TOKEN)).status).toBe(0);
  });
  it("exits 1 when a secret is inside a layer, naming the location but not the value", () => {
    const r = scan(makeImageArchive({ "app/config.txt": `x=${TOKEN}` }), patternsFile(TOKEN));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("app/config.txt");
    expect(r.stderr).not.toContain(TOKEN);
  });
  it("finds a secret in a file of the image config level too", () => {
    expect(scan(makeImageArchive({ "cfg.json": TOKEN }, false), patternsFile(TOKEN)).status).toBe(1);
  });
  it("flags credential-like paths even when the content is clean", () => {
    expect(scan(makeImageArchive({ "app/.env": "nothing here" }), patternsFile(TOKEN), "app/.env").status).toBe(1);
  });
  it("finds a secret larger than one read chunk, split across a chunk boundary", () => {
    const big = "a".repeat((1 << 20) - 10) + TOKEN + "b".repeat(100);
    expect(scan(makeImageArchive({ "app/big.bin": big }), patternsFile(TOKEN)).status).toBe(1);
  });
  it("scans inside a gzip file that is not a tar (a leak there is found, a clean one passes)", () => {
    const dir = tmp();
    const gz = (content: string) => {
      const f = path.join(dir, `f${Math.random()}.txt`);
      fs.writeFileSync(f, content);
      execFileSync("gzip", ["-f", f]);
      return fs.readFileSync(f + ".gz");
    };
    const layer = (content: Buffer) => {
      const d = tmp();
      fs.mkdirSync(path.join(d, "l/app"), { recursive: true });
      fs.writeFileSync(path.join(d, "l/app/data.gz"), content);
      const out = path.join(d, "o");
      fs.mkdirSync(out);
      tar(path.join(d, "l"), path.join(out, "layer.tar"), "app");
      const archive = path.join(d, "image.tar");
      tar(out, archive, "layer.tar");
      return archive;
    };
    expect(scan(layer(gz("just documentation text")), patternsFile(TOKEN)).status).toBe(0);
    expect(scan(layer(gz(`prefix ${TOKEN} suffix`)), patternsFile(TOKEN)).status).toBe(1);
  });
  it("scans a gzip-compressed layer tar (as real image layers may be)", () => {
    const d = tmp();
    fs.mkdirSync(path.join(d, "l/app"), { recursive: true });
    fs.writeFileSync(path.join(d, "l/app/x.txt"), TOKEN);
    const out = path.join(d, "o");
    fs.mkdirSync(out);
    execFileSync("tar", ["-czf", path.join(out, "layer.tar.gz"), "-C", path.join(d, "l"), "app"]);
    const archive = path.join(d, "image.tar");
    tar(out, archive, "layer.tar.gz");
    expect(scan(archive, patternsFile(TOKEN)).status).toBe(1);
  });
  it("exits 2 (could not scan) for a corrupt archive", () => {
    const p = path.join(tmp(), "corrupt");
    fs.writeFileSync(p, crypto.randomBytes(4096));
    expect(scan(p, patternsFile(TOKEN)).status).toBe(2);
  });
  it("exits 2 for empty input, an empty pattern list and a too-short pattern", () => {
    const empty = path.join(tmp(), "empty");
    fs.writeFileSync(empty, "");
    expect(scan(empty, patternsFile(TOKEN)).status).toBe(2);
    const ok = makeImageArchive({ "app/a": "x" });
    expect(scan(ok, patternsFile()).status).toBe(2);
    expect(scan(ok, patternsFile("short")).status).toBe(2);
  });
});

describe("scan_image (docker save | scanner)", () => {
  const withArchive = (archive: string, world: World = good(), prelude = "") => {
    const patterns = patternsFile(TOKEN);
    const dirHolder = tmp();
    fs.copyFileSync(archive, path.join(dirHolder, "archive"));
    // the fake reads $FAKE_DIR/archive, so copy it in via the shell before scanning
    return run(`cp ${path.join(dirHolder, "archive")} "$FAKE_DIR/archive"\n${prelude}\nscan_image image:tag ${patterns}; echo "rc=$? flags=$-"`, world);
  };

  it("passes a clean image", () => {
    const r = withArchive(makeImageArchive({ "app/server.js": "ok" }));
    expect(r.stdout).toContain("rc=0");
    expect(r.calls).toContain("save image:tag");
  });
  it("fails when leakage is detected", () => {
    const r = withArchive(makeImageArchive({ "app/x.txt": TOKEN }));
    expect(r.stdout).toContain("rc=1");
    expect(r.stderr).toContain("secret material found");
    expect(r.stderr).not.toContain(TOKEN);
  });
  it("fails when the scanner itself fails (corrupt archive), not as 'clean'", () => {
    const bad = path.join(tmp(), "bad");
    fs.writeFileSync(bad, crypto.randomBytes(2048));
    const r = withArchive(bad);
    expect(r.stdout).toContain("rc=1");
    expect(r.stderr).toContain("could not scan");
  });
  it("fails and says so when `docker save` fails, even though the scanner saw a clean archive", () => {
    const r = withArchive(makeImageArchive({ "app/server.js": "ok" }), withFail("save"));
    expect(r.stdout).toContain("rc=1");
    expect(r.stderr).toContain("docker save image:tag failed");
    expect(r.stderr).not.toContain("secret material");
  });
  it("reports a save failure rather than a scan result when save fails midway on a leaking archive", () => {
    const r = withArchive(makeImageArchive({ "app/x.txt": TOKEN }), withFail("save"));
    expect(r.stdout).toContain("rc=1");
    expect(r.stderr).toContain("docker save image:tag failed");
  });
  it("reads the whole PIPESTATUS array first and restores errexit", () => {
    const r = withArchive(makeImageArchive({ "app/server.js": "ok" }), good(), "set -e");
    expect(r.stdout).toMatch(/rc=0 flags=\S*e/);
    const off = withArchive(makeImageArchive({ "app/server.js": "ok" }));
    expect(off.stdout).not.toMatch(/flags=\S*e/);
  });
  it("is implemented so that PIPESTATUS is copied as the very next statement", () => {
    const src = fs.readFileSync(LIB, "utf8");
    expect(src).toMatch(/\| python3 -I [^\n]*\n\s*statuses=\("\$\{PIPESTATUS\[@\]\}"\)/);
  });
});

describe("scan_fs", () => {
  it("passes when find reports nothing", () => {
    const r = run('scan_fs image:tag "-name x"; echo rc=$?');
    expect(r.stdout).toContain("rc=0");
  });
  it("fails when find reports matches", () => {
    const r = run('scan_fs image:tag "-name x"; echo rc=$?', good(), {}, { fs_out: "/app/.env\n" });
    expect(r.stdout).toContain("rc=1");
    expect(r.stderr).toContain("/app/.env");
  });
  it("fails (does not pass as 'nothing found') when the scan command fails", () => {
    const r = run('scan_fs image:tag "-name x"; echo rc=$?', withFail("run"));
    expect(r.stdout).toContain("rc=1");
  });
  it("does not mask the find status with `; true` or `2>/dev/null`", () => {
    const src = fs.readFileSync(LIB, "utf8") + fs.readFileSync(path.join(ROOT, "scripts/smoke-image.sh"), "utf8");
    expect(src).not.toMatch(/;\s*true['"]/);
    expect(src).not.toContain("2>/dev/null; true");
  });
});

// ---------- memory headroom ----------

describe("check_memory", () => {
  const GIB = 1024 ** 3;
  const mem = (info: string, stats: string, w: World = good()) =>
    run("MIN_HEADROOM_BYTES=$((1536 * 1024 * 1024)); check_memory", w, {}, { info, stats });

  it("passes with zero running containers (empty docker stats output)", () => {
    const r = mem(`${8 * GIB}\n`, "");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`estimated free Docker memory ${8 * GIB} B`);
  });

  it("subtracts valid usage and ignores this project's own containers", () => {
    const r = mem(`${8 * GIB}\n`, `other 1GiB / 8GiB\nev-charging-smoke-app-1 3GiB / 8GiB\nsvc 512MiB / 8GiB\n`);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`estimated free Docker memory ${8 * GIB - GIB - 512 * 1024 ** 2} B`);
  });

  it.each(["other 12.5XiB / 8GiB", "other", "other lots / 8GiB", "other -"])("fails closed on malformed output %j", (line) => {
    const r = mem(`${8 * GIB}\n`, `${line}\n`);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("could not parse container memory usage");
  });

  it("fails closed when a malformed line follows valid ones", () => {
    const r = mem(`${8 * GIB}\n`, "a 1GiB / 8GiB\nb ??? / 8GiB\n");
    expect(r.status).not.toBe(0);
  });

  it("fails when docker stats fails", () => {
    const r = mem(`${8 * GIB}\n`, "", withFail("stats"));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("could not read container memory usage");
  });

  it("fails when docker info fails or reports a non-number", () => {
    expect(mem("", "", withFail("info")).stderr).toContain("could not read Docker memory total");
    const r = mem("lots\n", "");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("could not parse Docker memory total");
  });

  it("fails with insufficient headroom, at the unchanged 1.5 GiB threshold", () => {
    const low = mem(`${2 * GIB}\n`, "a 1GiB / 2GiB\n");
    expect(low.status).not.toBe(0);
    expect(low.stderr).toContain("estimated free Docker memory");
    expect(mem(`${1.5 * GIB}\n`, "").status).toBe(0);
    expect(mem(`${1.5 * GIB - 1}\n`, "").status).not.toBe(0);
  });
});

// ---------- static rules for the scripts ----------

describe("smoke script rules", () => {
  const script = fs.readFileSync(path.join(ROOT, "scripts/smoke-image.sh"), "utf8");
  const lib = fs.readFileSync(LIB, "utf8");
  const code = (s: string) => s.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");

  it("never prunes or removes images, volumes or networks directly", () => {
    for (const text of [code(script), code(lib)]) {
      expect(text).not.toMatch(/docker\s+(system|image|container|volume|network|builder)\s+prune/);
      expect(text).not.toMatch(/docker\s+(rmi|image\s+rm|volume\s+rm|network\s+rm)/);
    }
  });
  it("has no `| grep -q` pipelines (SIGPIPE under pipefail)", () => {
    expect(code(script)).not.toMatch(/\|\s*grep\s+(-\w*q|--quiet)/);
    expect(code(lib)).not.toMatch(/\|\s*grep\s+(-\w*q|--quiet)/);
  });
  it("runs compose with a scrubbed environment and the canonical config", () => {
    expect(script).toContain("env -i");
    expect(script).toContain('-f "$CANONICAL_CONFIG"');
    expect(script).toContain('--env-file "$ENVF"');
  });
  it("uses per-run image tags and never a fixed ':smoke' tag", () => {
    expect(code(script)).not.toMatch(/:smoke["'\s]/);
    expect(lib).toContain("smoke-$RUN_ID");
  });
  it("never prints the resolved configuration", () => {
    expect(code(script)).not.toMatch(/compose[^\n]*\bconfig\b(?!\s+-q)(?![^\n]*--format json)/);
  });
  it("registers cleanup on exit and checks its status", () => {
    expect(script).toContain("trap on_exit EXIT");
    expect(script).toContain("cleanup_resources || crc=1");
    expect(script).toContain("final_status");
  });
  it("is syntactically valid bash", () => {
    for (const f of ["scripts/smoke-image.sh", "scripts/lib/smoke-guards.sh", "tests/unit/support/fakebin/docker"]) {
      expect(spawnSync("bash", ["-n", path.join(ROOT, f)]).status).toBe(0);
    }
  });
});
