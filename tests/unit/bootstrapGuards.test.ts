// Infra-free: temporary directories, synthetic values and fake clients only. Nothing connects.
import fs from "fs";
import os from "os";
import path from "path";
import { BootstrapRefused, prepareBootstrap } from "../../src/config/bootstrapGuards";
import { runBootstrapCli } from "../../src/scripts/bootstrapAdmin";

// .invalid never resolves (RFC 2606).
const URL_VALUE = "postgresql://synthetic:synthetic-db-pw@db.invalid:5432/synthetic";
const PASSWORD = "synthetic-admin-password";

const dirs: string[] = [];
function tempDir(files: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bootstrap-"));
  dirs.push(dir);
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  }
  return dir;
}

function shell(overrides: Record<string, string | undefined> = {}) {
  return {
    NODE_ENV: "production",
    ALLOW_ADMIN_BOOTSTRAP: "1",
    CONFIRM_DB_TARGET: "db.invalid:5432/synthetic/public",
    ADMIN_EMAIL: "admin@example.com",
    ADMIN_PASSWORD: PASSWORD,
    DATABASE_URL: URL_VALUE,
    ...overrides,
  } as Record<string, string | undefined>;
}

const prepare = (env: Record<string, string | undefined>, root = tempDir()) =>
  prepareBootstrap(env, { projectRoot: root, cwd: root });

afterAll(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe("prepareBootstrap", () => {
  it("accepts a confirmed target, adds timeouts and drops the password from the environment", () => {
    const env = shell();
    const input = prepare(env);
    const url = new URL(input.datasourceUrl);

    expect(input.target).toEqual({ database: "synthetic", schema: "public" });
    expect(url.searchParams.get("connect_timeout")).toBe("5");
    expect(url.searchParams.get("pool_timeout")).toBe("5");
    expect(url.searchParams.get("socket_timeout")).toBe("10");
    expect(env.ADMIN_PASSWORD).toBeUndefined();
  });

  it.each([".env", "prisma/.env"])("refuses while %s exists", (name) => {
    expect(() => prepare(shell(), tempDir({ [name]: "" }))).toThrow(BootstrapRefused);
  });

  it.each([
    ["no opt-in", { ALLOW_ADMIN_BOOTSTRAP: undefined }],
    ["no confirmation", { CONFIRM_DB_TARGET: undefined }],
    ["another database confirmed", { CONFIRM_DB_TARGET: "db.invalid:5432/other/public" }],
    ["no URL", { DATABASE_URL: undefined }],
    ["no explicit port", { DATABASE_URL: "postgresql://u:p@db.invalid/synthetic" }],
    ["a redirecting parameter", { DATABASE_URL: `${URL_VALUE}?host=other.invalid` }],
    ["another schema", { DATABASE_URL: `${URL_VALUE}?schema=other` }],
    ["DEBUG", { DEBUG: "prisma:*" }],
    ["an invalid email", { ADMIN_EMAIL: "not-an-email" }],
    ["a short password", { ADMIN_PASSWORD: "elevenchars" }],
    ["six emoji (12 UTF-16 units)", { ADMIN_PASSWORD: "\u{1F511}".repeat(6) }],
    ["73 password bytes", { ADMIN_PASSWORD: `${"é".repeat(36)}a` }],
    ["a malformed escape", { DATABASE_URL: "postgresql://u:p@db.invalid:5432/syn%zz" }],
    ["a malformed escape in the password", { DATABASE_URL: "postgresql://u:p%@db.invalid:5432/synthetic" }],
    ["an escape that is not UTF-8", { DATABASE_URL: "postgresql://u:p@db.invalid:5432/%FF" }],
    ["a repeated parameter", { DATABASE_URL: `${URL_VALUE}?sslmode=require&sslmode=disable` }],
  ])("refuses with %s", (_name, overrides) => {
    expect(() => prepare(shell(overrides))).toThrow(BootstrapRefused);
  });

  it("accepts a password of exactly 72 bytes", () => {
    expect(() => prepare(shell({ ADMIN_PASSWORD: "é".repeat(36) }))).not.toThrow();
  });

  const FILE_VALUES = {
    ALLOW_ADMIN_BOOTSTRAP: "1",
    CONFIRM_DB_TARGET: "db.invalid:5432/synthetic/public",
    ADMIN_EMAIL: "file-admin@example.com",
    ADMIN_PASSWORD: "password-from-the-env-file",
  };
  const envFile = () =>
    tempDir({
      ".env.local": Object.entries(FILE_VALUES)
        .map(([key, value]) => `${key}=${value}`)
        .join("\n"),
    });

  it.each(Object.keys(FILE_VALUES))("refuses a %s that only .env.local provides", (name) => {
    const env = shell({ NODE_ENV: "development", [name]: undefined });

    expect(() => prepare(env, envFile())).toThrow(BootstrapRefused);
    expect(env[name]).toBeUndefined();
  });

  it("uses shell credentials and never copies the file's into the environment", () => {
    const env = shell({ NODE_ENV: "development" });
    const input = prepare(env, envFile());

    expect(input.email).toBe("admin@example.com");
    expect(input.password).toBe(PASSWORD);
    expect(env.ADMIN_PASSWORD).toBeUndefined();
    expect(env.ADMIN_EMAIL).toBe("admin@example.com");
  });

  it("takes DATABASE_URL from .env.local in development only", () => {
    const root = tempDir({ ".env.local": `DATABASE_URL=${URL_VALUE}\n` });
    const withoutUrl = { DATABASE_URL: undefined };

    expect(() => prepare(shell({ ...withoutUrl, NODE_ENV: "development" }), root)).not.toThrow();
    expect(() => prepare(shell(withoutUrl), root)).toThrow("DATABASE_URL");
  });
});

describe("runBootstrapCli", () => {
  function run(env: Record<string, string | undefined>, createClient: jest.Mock) {
    const lines: string[] = [];
    const collect = (line: string) => void lines.push(line);
    const root = tempDir();
    return runBootstrapCli({
      env,
      projectRoot: root,
      cwd: root,
      createClient,
      output: { log: collect, error: collect },
    }).then((code) => ({ code, text: lines.join("\n") }));
  }

  it("does not construct a client when a check refuses", async () => {
    const createClient = jest.fn();
    const { code } = await run(shell({ ALLOW_ADMIN_BOOTSTRAP: undefined }), createClient);

    expect(code).toBe(1);
    expect(createClient).not.toHaveBeenCalled();
  });

  it("sanitizes unexpected failures and still disconnects", async () => {
    const client = {
      $transaction: jest.fn().mockRejectedValue(new Error(`${URL_VALUE} ${PASSWORD}`)),
      $disconnect: jest.fn().mockResolvedValue(undefined),
    };
    const { code, text } = await run(shell(), jest.fn().mockResolvedValue(client));

    expect(code).toBe(1);
    expect(client.$disconnect).toHaveBeenCalledTimes(1);
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain("synthetic-db-pw");
    expect(text).not.toContain("admin@example.com");
  });

  it("reports a disconnect failure without details and exits nonzero", async () => {
    const client = {
      $transaction: jest.fn().mockResolvedValue(undefined),
      $disconnect: jest.fn().mockRejectedValue(new Error(`${URL_VALUE} ${PASSWORD}`)),
    };
    const { code, text } = await run(shell(), jest.fn().mockResolvedValue(client));

    expect(code).toBe(1);
    expect(text).toContain("cleanup failed");
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain("synthetic-db-pw");
  });
});
