// Infra-free static checks of the Docker build and the production Compose file (text only).
import fs from "fs";
import path from "path";

const ROOT = path.resolve(__dirname, "../..");
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), "utf8");
const dockerfile = read("Dockerfile");
const prod = read("docker-compose.prod.yml");
const ignore = read(".dockerignore").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
const code = (s: string) => s.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");

function stage(name: string): string {
  const parts = dockerfile.split(/^FROM /m).slice(1);
  const found = parts.find((p) => new RegExp(`\\sAS ${name}\\n`).test(p));
  if (!found) throw new Error(`stage ${name} not found`);
  return code(found);
}

describe("Dockerfile", () => {
  it("pins a supported Node major on Debian slim (Node 20 is end of life)", () => {
    const major = Number(/ARG NODE_VERSION=(\d+)/.exec(dockerfile)?.[1]);
    expect([22, 24]).toContain(major);
    expect(dockerfile).toContain("node:${NODE_VERSION}-bookworm-slim");
  });
  it("makes runtime the last stage and runs it as node, without npm, in exec form", () => {
    const stages = [...dockerfile.matchAll(/^FROM .* AS (\S+)/gm)].map((m) => m[1]);
    expect(stages[stages.length - 1]).toBe("runtime");
    const runtime = stage("runtime");
    expect(stage("base")).toMatch(/^USER node$/m); // runtime inherits it from base
    expect(code(dockerfile)).not.toMatch(/^USER (root|0)\b/m);
    expect(runtime).toContain('CMD ["node", "dist/server.js"]');
    expect(runtime).not.toMatch(/npm (run|start)/);
    expect(runtime).toContain("NODE_ENV=production");
  });
  it("has a HEALTHCHECK on the liveness script and a SIGTERM stop signal", () => {
    expect(stage("runtime")).toMatch(/HEALTHCHECK[^\n]*\\\n\s*CMD \["node", "scripts\/healthcheck\.js"\]/);
    expect(stage("runtime")).toContain("STOPSIGNAL SIGTERM");
    expect(read("scripts/healthcheck.js")).toContain("/healthz");
  });
  it("installs deterministically with install scripts off, and verifies the generated artifacts instead", () => {
    for (const s of ["build", "prod-deps"]) expect(stage(s)).toMatch(/npm ci [^\n]*--ignore-scripts/);
    expect(dockerfile).not.toMatch(/npm install\b/);
    const build = stage("build");
    for (const artifact of ["dist/server.js", "dist/scripts/bootstrapAdmin.js", "node_modules/.prisma/client/index.js"]) expect(build).toContain(artifact);
    expect(stage("runtime")).toContain("verify-runtime-deps.js");
  });
  it("keeps the Prisma CLI out of the runtime and production dependency stages", () => {
    expect(stage("prod-deps")).toMatch(/npm uninstall prisma --omit=dev/);
    expect(stage("prod-deps")).toMatch(/test ! -e node_modules\/prisma/);
    expect(stage("migrate")).toContain('ENTRYPOINT ["node", "node_modules/prisma/build/index.js"]');
    expect(stage("runtime")).not.toMatch(/FROM build|--from=build \/app\/node_modules\/prisma/);
  });
  it("copies only the Swagger annotation sources into the runtime image, never all of src", () => {
    expect(stage("build")).toContain("*.routes.ts");
    expect(stage("runtime")).not.toMatch(/COPY [^\n]*\bsrc\b[^\n]*\.\/src/);
  });
  it("has no secret-looking ENV or ARG", () => {
    for (const m of dockerfile.matchAll(/^\s*(?:ENV|ARG)\s+([A-Z0-9_]+)/gm)) expect(m[1]).not.toMatch(/SECRET|PASSWORD|TOKEN|KEY|URL/);
    expect(dockerfile).not.toMatch(/JWT_SECRET|DATABASE_URL|REDIS_URL/);
  });
  it("never copies .env files and starts without the package manager", () => {
    expect(code(dockerfile)).not.toMatch(/COPY [^\n]*\.env/);
  });
});

describe(".dockerignore", () => {
  it.each(["**/.env", "**/.env.*", "**/node_modules", ".npmrc", "**/*.pem", "**/*.key", "prisma/seed.ts", "docker-compose*.yml", "tests", ".git", "scripts/lib", "scripts/smoke-image.sh"])(
    "excludes %s",
    (pattern) => expect(ignore).toContain(pattern),
  );
});

describe("docker-compose.prod.yml", () => {
  const services = (name: string) => {
    const m = new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  \\S|^\\S|$(?![\\s\\S]))`, "m").exec(code(prod));
    if (!m) throw new Error(`service ${name} not found`);
    return m[1];
  };
  it("publishes nothing for postgres, redis or migrate", () => {
    for (const s of ["postgres", "redis", "migrate"]) expect(services(s)).not.toMatch(/^\s+ports:/m);
  });
  it("binds the app to loopback by default", () => {
    expect(services("app")).toContain("${APP_BIND:-127.0.0.1}");
  });
  it("has no literal credentials: secrets are required interpolations", () => {
    for (const v of ["JWT_SECRET", "POSTGRES_PASSWORD", "REDIS_PASSWORD"]) expect(prod).toContain("${" + v + ":?");
    expect(prod).not.toMatch(/^\s+(?:\w*PASSWORD|JWT_SECRET):[ \t]*[^$\s"']/m);
  });
  it("keeps the Redis password out of the command line", () => {
    const redis = services("redis");
    expect(redis).toContain('"$$REDIS_PASSWORD"');
    expect(redis).toContain("umask 077");
    expect(redis).not.toMatch(/--requirepass/);
  });
  it("gives the app a stop grace period above its shutdown deadline", () => {
    const timeout = Number(/SHUTDOWN_TIMEOUT_MS:\s*"(\d+)"/.exec(prod)?.[1]);
    const grace = Number(/stop_grace_period:\s*(\d+)s/.exec(services("app"))?.[1]);
    expect(grace * 1000).toBeGreaterThanOrEqual(timeout + 10_000);
  });
  it("does not make the app depend on the migrate job, which is a release-profile service", () => {
    expect(services("app")).not.toMatch(/migrate/);
    expect(services("migrate")).toContain('profiles: ["release"]');
  });
  it("forces mock payments and hardens the app container", () => {
    const app = services("app");
    expect(app).toContain("PAYMENT_PROVIDER: mock");
    expect(app).toContain("read_only: true");
    expect(app).toContain("cap_drop: [ALL]");
    expect(app).toContain("no-new-privileges:true");
    expect(app).toContain("init: true");
  });
  it("uses a named volume for Postgres only", () => {
    expect(prod).toMatch(/^volumes:\n {2}pgdata:/m);
  });
});

describe(".env.production.example", () => {
  const example = read(".env.production.example");
  it("lists names only: no values after the equals sign", () => {
    for (const line of example.split("\n")) {
      const m = /^#?\s*([A-Z_]+)=(.*)$/.exec(line);
      if (!m) continue;
      const value = m[2].replace(/#.*$/, "").trim();
      expect([m[1], value]).toEqual([m[1], m[1].startsWith("APP_") || m[1].endsWith("_IMAGE") || ["POSTGRES_USER", "POSTGRES_DB", "ENABLE_SWAGGER", "TRUST_PROXY", "CORS_ORIGINS"].includes(m[1]) ? value : ""]);
    }
  });
  it("is not ignored by git, but real env files are", () => {
    const gitignore = read(".gitignore");
    expect(gitignore).toContain("!.env.production.example");
    expect(gitignore).toMatch(/^\.env\*?$|^\.env\.\*$/m);
  });
  it("documents URL-safe generation and warns against `docker compose config`", () => {
    expect(example).toContain("openssl rand -hex");
    expect(example).toContain("docker compose config");
  });
});
