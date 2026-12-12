// Synthetic fixtures in temporary directories only. No database, no real env files, no app clients.
// Child processes get a minimal environment, so nothing from the parent can leak in.
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { loadDevEnv } from "../../src/config/loadDevEnv";

const ROOT = path.resolve(__dirname, "../..");
const PRISMA_CLI = path.join(ROOT, "node_modules", "prisma", "build", "index.js");
// .invalid never resolves (RFC 2606): a connection is impossible even by mistake.
const FAKE_URL = "postgresql://synthetic:synthetic@db.invalid:5432/synthetic";
const ENV_BODY = `DATABASE_URL=${FAKE_URL}\nSENTINEL=from_file\n`;

const dirs: string[] = [];
function fixture(envFileName: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "envfixture-"));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, "package.json"), '{"name":"env-fixture","private":true}');
  fs.mkdirSync(path.join(dir, "prisma"));
  fs.writeFileSync(
    path.join(dir, "prisma", "schema.prisma"),
    [
      'generator client {\n  provider = "prisma-client-js"\n  output   = "../client"\n}',
      'datasource db {\n  provider = "postgresql"\n  url      = env("DATABASE_URL")\n}',
      "model Item {\n  id Int @id\n}",
    ].join("\n"),
  );
  fs.writeFileSync(path.join(dir, envFileName), ENV_BODY);
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"), "dir");
  return dir;
}

function run(cwd: string, args: string[], extraEnv: Record<string, string> = {}) {
  return spawnSync(process.execPath, args, {
    cwd,
    encoding: "utf8",
    timeout: 90000,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      CHECKPOINT_DISABLE: "1",
      PRISMA_HIDE_UPDATE_MESSAGE: "1",
      PRISMA_GENERATE_SKIP_AUTOINSTALL: "1",
      // Unreachable on purpose: a missing engine must fail, never download.
      PRISMA_ENGINES_MIRROR: "http://engines.invalid",
      ...extraEnv,
    },
  });
}

afterAll(() => {
  // rmSync removes the node_modules symlink itself, never its target.
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe("loadDevEnv", () => {
  it("loads .env.local in development without overriding existing variables", () => {
    const env: Record<string, string | undefined> = {
      NODE_ENV: "development",
      DATABASE_URL: "already_set",
    };
    loadDevEnv(env, { cwd: fixture(".env.local") });
    expect(env.SENTINEL).toBe("from_file");
    expect(env.DATABASE_URL).toBe("already_set");
  });

  it.each(["production", "test", "staging", undefined])("loads nothing when NODE_ENV=%s", (nodeEnv) => {
    const env: Record<string, string | undefined> = { NODE_ENV: nodeEnv };
    loadDevEnv(env, { cwd: fixture(".env.local") });
    expect(env.SENTINEL).toBeUndefined();
  });

  it("allows an unset NODE_ENV only for the opted-in seed, never production", () => {
    const unset: Record<string, string | undefined> = {};
    loadDevEnv(unset, { cwd: fixture(".env.local"), allowUnsetNodeEnv: true });
    expect(unset.SENTINEL).toBe("from_file");

    const production: Record<string, string | undefined> = { NODE_ENV: "production" };
    loadDevEnv(production, { cwd: fixture(".env.local"), allowUnsetNodeEnv: true });
    expect(production.SENTINEL).toBeUndefined();
  });

  it("does not fail when the file is missing", () => {
    const env = { NODE_ENV: "development" };
    expect(() => loadDevEnv(env, { cwd: os.tmpdir() + "/does-not-exist" })).not.toThrow();
  });
});

describe("node --env-file (used by db:migrate)", () => {
  it("keeps existing environment variables over the file", () => {
    const dir = fixture(".env.local");
    const result = run(
      dir,
      ["--env-file=.env.local", "-e", "console.log(process.env.SENTINEL, process.env.DATABASE_URL)"],
      { SENTINEL: "from_shell" },
    );
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(`from_shell ${FAKE_URL}`);
  });
});

// `validate` uses the same env loader as `migrate deploy` and never connects to a database.
describe("Prisma CLI env auto-loading", () => {
  it("positive control: loads .env", () => {
    const result = run(fixture(".env"), [PRISMA_CLI, "validate"]);
    expect(result.status).toBe(0);
    expect(result.stdout + result.stderr).toContain("Environment variables loaded from .env");
  }, 120000);

  it("negative control: ignores .env.local", () => {
    const result = run(fixture(".env.local"), [PRISMA_CLI, "validate"]);
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).not.toContain("Environment variables loaded");
    expect(result.stdout + result.stderr).toContain("Environment variable not found: DATABASE_URL");
  }, 120000);
});

// Generates a throwaway client inside the fixture (custom output); the project client is untouched.
describe("generated Prisma client env auto-loading", () => {
  const probe =
    "const { PrismaClient } = require('./client'); new PrismaClient(); console.log('SENTINEL=' + process.env.SENTINEL)";

  it.each([
    [".env", "from_file"], // positive control
    [".env.local", "undefined"], // negative control
  ])("with %s present, the constructor sees SENTINEL=%s", (envFile, expected) => {
    const dir = fixture(envFile);
    const generate = run(dir, [PRISMA_CLI, "generate"], { DATABASE_URL: FAKE_URL });
    expect(generate.status).toBe(0);
    // Fresh process without DATABASE_URL/SENTINEL; constructing a client does not connect.
    const result = run(dir, ["-e", probe]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`SENTINEL=${expected}`);
  }, 120000);
});
