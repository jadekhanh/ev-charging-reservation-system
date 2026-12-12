// Infra-free: reads files and mutates a plain object only. Synthetic values only.
import fs from "fs";
import os from "os";
import path from "path";
import { EnvSource } from "../../src/config/testTargets";
import { loadTestEnv, TEST_ENV_FILE } from "../support/loadTestEnv";

describe("loadTestEnv", () => {
  let dir: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "loadtestenv-"));
  });
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("overrides synthetic dev/shell values with the .env.test allowlisted target", () => {
    const target: EnvSource = {
      NODE_ENV: "development",
      DATABASE_URL: "postgresql://dev_user:synthetic_pw@db.example.invalid:5432/dev_db",
      REDIS_URL: "redis://cache.example.invalid:6379",
      STRIPE_SECRET_KEY: "synthetic",
      PAYMENT_PROVIDER: "stripe",
    };
    loadTestEnv(target, TEST_ENV_FILE, dir);
    expect(target.NODE_ENV).toBe("test");
    expect(target.DATABASE_URL).toBe(
      "postgresql://ev_test:test_only_pw@127.0.0.1:55432/ev_charging_test",
    );
    expect(target.REDIS_URL).toBe("redis://127.0.0.1:56379/0");
    expect(target.PAYMENT_PROVIDER).toBe("mock");
    expect(target.STRIPE_SECRET_KEY).toBeUndefined();
  });

  it("does not fall back to shell values for variables missing from the file", () => {
    const file = path.join(dir, "missing-jwt.env");
    fs.writeFileSync(
      file,
      [
        "NODE_ENV=test",
        "PORT=5000",
        "DATABASE_URL=postgresql://ev_test:test_only_pw@127.0.0.1:55432/ev_charging_test",
        "REDIS_URL=redis://127.0.0.1:56379/0",
        "PAYMENT_PROVIDER=mock",
        "NO_SHOW_GRACE_MINUTES=15",
        "CHECK_IN_EARLY_MINUTES=15",
        "NO_SHOW_PROCESS_INTERVAL_MINUTES=5",
      ].join("\n"),
    );
    const target: EnvSource = { JWT_SECRET: "from_shell" }; // present in "shell", absent in file
    expect(() => loadTestEnv(target, file, dir)).toThrow(/JWT_SECRET is missing from \.env\.test/);
  });

  it("rejects a file that points at an unsafe target", () => {
    const file = path.join(dir, "unsafe.env");
    fs.writeFileSync(
      file,
      [
        "NODE_ENV=test",
        "PORT=5000",
        "DATABASE_URL=postgresql://dev_user:synthetic_pw@db.example.invalid:5432/dev_db",
        "REDIS_URL=redis://127.0.0.1:56379/0",
        "JWT_SECRET=synthetic",
        "PAYMENT_PROVIDER=mock",
        "NO_SHOW_GRACE_MINUTES=15",
        "CHECK_IN_EARLY_MINUTES=15",
        "NO_SHOW_PROCESS_INTERVAL_MINUTES=5",
      ].join("\n"),
    );
    expect(() => loadTestEnv({}, file, dir)).toThrow(/Unsafe test target/);
  });

  it("rejects a missing file", () => {
    expect(() => loadTestEnv({}, path.join(dir, "nope.env"), dir)).toThrow(/Unsafe test target/);
  });

  it.each([".env", path.join("prisma", ".env")])(
    "refuses to run while %s exists, but allows .env.local",
    (name) => {
      const root = fs.mkdtempSync(path.join(dir, "root-"));
      fs.mkdirSync(path.join(root, "prisma"));
      fs.writeFileSync(path.join(root, ".env.local"), "SENTINEL=local\n");
      expect(() => loadTestEnv({}, TEST_ENV_FILE, root)).not.toThrow();

      fs.writeFileSync(path.join(root, name), "SENTINEL=synthetic\n");
      expect(() => loadTestEnv({}, TEST_ENV_FILE, root)).toThrow(/Unsafe test target/);
    },
  );
});
