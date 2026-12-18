// Infra-free: pure validation, synthetic values only. No value may ever appear in a message.
import { spawnSync } from "child_process";
import { createHash } from "crypto";
import path from "path";
import {
  assertProductionEnv,
  assertValidNodeEnv,
  checkProductionEnv,
  parseIntInRange,
  parseTrustProxy,
  safeDecode,
} from "../../src/config/productionConfig";
import { COMPROMISED_JWT_SECRET_SHA256, isCompromisedJwtSecret } from "../../src/config/compromisedSecrets";

const GOOD_SECRET = "Zq8vLm3TnXa91RcPw5YdKe7HbUs2JfGo";
const good = {
  NODE_ENV: "production",
  PORT: "5000",
  DATABASE_URL: "postgresql://app_user:Xk39vPq28LmZ@db.internal:5432/ev_prod",
  REDIS_URL: "rediss://default:Hq82Lz@cache.internal:6380/0",
  JWT_SECRET: GOOD_SECRET,
  PAYMENT_PROVIDER: "mock",
};
const errors = (over: Record<string, string | undefined>) => checkProductionEnv({ ...good, ...over }).errors;

describe("production configuration", () => {
  it("accepts a valid mock-payment production environment", () => {
    expect(checkProductionEnv(good)).toEqual({ errors: [], warnings: [] });
  });

  it("requires NODE_ENV=production and the required variables", () => {
    expect(errors({ NODE_ENV: "development" })).toContain("NODE_ENV must be 'production'");
    expect(errors({ JWT_SECRET: undefined })).toContain("JWT_SECRET is missing");
    expect(errors({ DATABASE_URL: undefined })).toContain("DATABASE_URL is missing");
    expect(errors({ REDIS_URL: undefined })).toContain("REDIS_URL is missing");
  });

  it("rejects weak, placeholder and known-compromised JWT secrets", () => {
    expect(errors({ JWT_SECRET: "short" }).join()).toContain("at least 32");
    expect(errors({ JWT_SECRET: "a".repeat(40) }).join()).toContain("distinct");
    expect(errors({ JWT_SECRET: "please-changeme-Zq8vLm3TnXa91RcPw5Yd" }).join()).toContain("placeholder");
    expect(errors({ JWT_SECRET: "test_only_jwt_secret_not_a_real_secret" }).join()).toContain("placeholder");
  });

  it("matches compromised secrets by SHA-256 fingerprint only", () => {
    const sentinel = "Synthetic-Leaked-Value-0123456789-abcdef";
    expect(isCompromisedJwtSecret(sentinel)).toBe(false);
    const digest = createHash("sha256").update(sentinel).digest("hex");
    (COMPROMISED_JWT_SECRET_SHA256 as string[]).push(digest);
    try {
      expect(isCompromisedJwtSecret(sentinel)).toBe(true);
      const messages = errors({ JWT_SECRET: sentinel }).join("\n");
      expect(messages).toContain("known compromised");
      expect(messages).not.toContain(sentinel);
    } finally {
      (COMPROMISED_JWT_SECRET_SHA256 as string[]).pop();
    }
    expect(COMPROMISED_JWT_SECRET_SHA256.every((h) => /^[0-9a-f]{64}$/.test(h))).toBe(true);
  });

  it("rejects the isolated test database and default passwords, including percent-encoded names", () => {
    const base = "postgresql://";
    const cases = [
      `${base}ev_test:Xk39vPq28LmZ@db.internal:5432/ev_prod`,
      `${base}ev%5Ftest:Xk39vPq28LmZ@db.internal:5432/ev_prod`, // encoded underscore
      `${base}app_user:Xk39vPq28LmZ@db.internal:5432/ev%5Fcharging%5Ftest`, // encoded database name
      `${base}app_user:Xk39vPq28LmZ@db.internal:55432/ev_prod`,
      `${base}postgres:password@db.internal:5432/ev_prod`,
      `${base}postgres:pass%77ord@db.internal:5432/ev_prod`, // encoded "password"
      `${base}app_user:test_only_pw@db.internal:5432/ev_prod`,
    ];
    for (const url of cases) expect(errors({ DATABASE_URL: url })).not.toEqual([]);
  });

  it("validates database URL components", () => {
    const cases: Array<[string, string]> = [
      ["mysql://u:p@h:3306/d", "valid postgresql"],
      ["not a url", "valid postgresql"],
      ["postgresql://:Xk39vPq28LmZ@db.internal:5432/ev_prod", "include a user"],
      ["postgresql://app_user@db.internal:5432/ev_prod", "include a password"],
      ["postgresql://app_user:Xk39vPq28LmZ@db.internal:5432", "include a database name"],
    ];
    for (const [url, rule] of cases) {
      expect(errors({ DATABASE_URL: url }).join()).toContain(rule);
    }
  });

  it("returns sanitized errors for malformed percent-encoding instead of throwing", () => {
    const secretish = "Xk39%zzPq28";
    for (const url of [
      `postgresql://app%zz:${secretish}@db.internal:5432/ev_prod`,
      `postgresql://app_user:${secretish}@db.internal:5432/ev_prod`,
      `postgresql://app_user:Xk39vPq28LmZ@db.internal:5432/ev%zz`,
    ]) {
      let result: string[] = [];
      expect(() => (result = errors({ DATABASE_URL: url }))).not.toThrow();
      expect(result).toContain("DATABASE_URL contains malformed percent-encoding");
      expect(result.join()).not.toContain(secretish);
    }
    for (const url of ["rediss://us%zz:pw@cache.internal:6380/0", "rediss://cache.internal:6380/%zz"]) {
      let result: string[] = [];
      expect(() => (result = errors({ REDIS_URL: url }))).not.toThrow();
      expect(result).toContain("REDIS_URL contains malformed percent-encoding");
    }
    expect(safeDecode("%zz")).toBeUndefined();
    expect(safeDecode("a%20b")).toBe("a b");
  });

  it("validates Redis URL components and rejects the test Redis", () => {
    expect(errors({ REDIS_URL: "http://cache.internal:6379" }).join()).toContain("valid redis");
    expect(errors({ REDIS_URL: "rediss://:@:6379" }).length).toBeGreaterThan(0);
    expect(errors({ REDIS_URL: "rediss://cache.internal:6380/abc" }).join()).toContain("database index");
    expect(errors({ REDIS_URL: "redis://127.0.0.1:56379/0" }).join()).toContain("test Redis");
    expect(errors({ REDIS_URL: "redis://localhost:56379" }).join()).toContain("test Redis");
  });

  it("warns, without failing, about plain redis:// to a remote host", () => {
    const check = checkProductionEnv({ ...good, REDIS_URL: "redis://cache.internal:6379/0" });
    expect(check.errors).toEqual([]);
    expect(check.warnings.join()).toContain("not TLS");
  });

  it("allows only mock payments in production", () => {
    expect(errors({ PAYMENT_PROVIDER: undefined }).join()).toContain("PAYMENT_PROVIDER must be set to 'mock'");
    expect(errors({ PAYMENT_PROVIDER: "stripe", STRIPE_SECRET_KEY: "sk_live_synthetic" }).join()).toContain("mock");
    expect(errors({ STRIPE_SECRET_KEY: "sk_test_synthetic" }).join()).toContain("STRIPE_SECRET_KEY must not be set");
  });

  it("bounds scheduler and shutdown settings in production", () => {
    for (const [name, value] of [
      ["PAYMENT_RECOVERY_BATCH_SIZE", "101"],
      ["PAYMENT_RECOVERY_INTERVAL_SECONDS", "1"],
      ["NO_SHOW_GRACE_MINUTES", "5000"],
      ["SHUTDOWN_TIMEOUT_MS", "10"],
      ["PORT", "70000"],
    ]) {
      expect(errors({ [name]: value }).join()).toContain(name);
    }
  });

  it("assertProductionEnv lists every problem by name and never a value", () => {
    const secret = "weak-Value-9";
    try {
      assertProductionEnv({ ...good, JWT_SECRET: secret, PAYMENT_PROVIDER: "stripe" });
      throw new Error("expected a throw");
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain("JWT_SECRET");
      expect(message).toContain("PAYMENT_PROVIDER");
      expect(message).not.toContain(secret);
    }
  });

  it("env.ts refuses to start in production with unsafe values and prints no value", () => {
    const secret = "ChangeMe-Synthetic-Value";
    const result = spawnSync(
      process.execPath,
      ["-r", "ts-node/register/transpile-only", "-e", "require('./src/config/env')"],
      {
        cwd: path.resolve(__dirname, "../.."),
        encoding: "utf8",
        timeout: 30000,
        env: { PATH: process.env.PATH, ...good, JWT_SECRET: secret, DATABASE_URL: "postgresql://postgres:password@db.internal:5432/x" },
      },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Invalid production configuration");
    expect(result.stderr).not.toContain(secret);
    expect(result.stderr).not.toContain("postgres:password");
  });
});

describe("small parsers", () => {
  it("validates NODE_ENV", () => {
    expect(() => assertValidNodeEnv(undefined)).not.toThrow();
    expect(() => assertValidNodeEnv("production")).not.toThrow();
    expect(() => assertValidNodeEnv("staging")).toThrow("NODE_ENV");
  });

  it("parseIntInRange falls back, bounds and names the variable", () => {
    expect(parseIntInRange("X", undefined, 7, 1, 10)).toBe(7);
    expect(parseIntInRange("X", "3", 7, 1, 10)).toBe(3);
    expect(() => parseIntInRange("X", "11", 7, 1, 10)).toThrow("X");
    expect(() => parseIntInRange("X", "1.5", 7, 1, 10)).toThrow("X");
  });

  it("parseTrustProxy is off by default and accepts only a hop count", () => {
    for (const off of [undefined, "", "false", "0"]) expect(parseTrustProxy(off)).toBe(false);
    expect(parseTrustProxy("1")).toBe(1);
    expect(parseTrustProxy("10")).toBe(10);
    for (const bad of ["true", "*", "loopback", "10.0.0.0/8", "1,2", "11", "-1", "1.5"]) {
      expect(() => parseTrustProxy(bad)).toThrow("TRUST_PROXY");
    }
  });
});
