// Infra-free: pure functions only. No Prisma, Redis, globalSetup or app imports. Synthetic values only.
import {
  assertSafeDatabaseUrl,
  assertSafeRedisUrl,
  assertSafeSeedTarget,
  assertSafeTestTargets,
  EnvSource,
} from "../../src/config/testTargets";

const TEST_DB = "postgresql://ev_test:test_only_pw@127.0.0.1:55432/ev_charging_test";
const TEST_REDIS = "redis://127.0.0.1:56379/0";

function testEnv(overrides: EnvSource = {}): EnvSource {
  return {
    NODE_ENV: "test",
    PORT: "5000",
    DATABASE_URL: TEST_DB,
    REDIS_URL: TEST_REDIS,
    JWT_SECRET: "synthetic_jwt",
    PAYMENT_PROVIDER: "mock",
    NO_SHOW_GRACE_MINUTES: "15",
    CHECK_IN_EARLY_MINUTES: "15",
    NO_SHOW_PROCESS_INTERVAL_MINUTES: "5",
    ...overrides,
  };
}

describe("assertSafeTestTargets", () => {
  it("accepts the exact allowlisted test target", () => {
    expect(() => assertSafeTestTargets(testEnv())).not.toThrow();
  });

  const unsafeDatabaseUrls: Record<string, string> = {
    "synthetic dev db": "postgresql://postgres:synthetic_pw@localhost:5432/ev_charging_db",
    "remote host": "postgresql://ev_test:test_only_pw@db.example.invalid:55432/ev_charging_test",
    "wrong port": "postgresql://ev_test:test_only_pw@127.0.0.1:5432/ev_charging_test",
    "wrong db name": "postgresql://ev_test:test_only_pw@127.0.0.1:55432/ev_charging_db",
    "_test suffix, wrong host": "postgresql://ev_test:test_only_pw@10.0.0.5:55432/other_test",
    "wrong user": "postgresql://postgres:test_only_pw@127.0.0.1:55432/ev_charging_test",
    "wrong password": "postgresql://ev_test:some_other_pw@127.0.0.1:55432/ev_charging_test",
    "query string": `${TEST_DB}?host=/tmp/socket`,
    "fragment": `${TEST_DB}#frag`,
    "wrong protocol": "mysql://ev_test:test_only_pw@127.0.0.1:55432/ev_charging_test",
    "not a url": "not a url",
  };
  it.each(Object.entries(unsafeDatabaseUrls))("rejects DATABASE_URL: %s", (_name, url) => {
    expect(() => assertSafeTestTargets(testEnv({ DATABASE_URL: url }))).toThrow(/Unsafe test target/);
    expect(() => assertSafeDatabaseUrl(url)).toThrow(/Unsafe test target/);
  });

  const unsafeRedisUrls: Record<string, string> = {
    "default port": "redis://127.0.0.1:6379/0",
    "db index 1": "redis://127.0.0.1:56379/1",
    "remote host": "redis://cache.example.invalid:56379/0",
    "with password": "redis://:synthetic_pw@127.0.0.1:56379/0",
    "query string": `${TEST_REDIS}?x=1`,
    "fragment": `${TEST_REDIS}#frag`,
  };
  it.each(Object.entries(unsafeRedisUrls))("rejects REDIS_URL: %s", (_name, url) => {
    expect(() => assertSafeTestTargets(testEnv({ REDIS_URL: url }))).toThrow(/Unsafe test target/);
    expect(() => assertSafeRedisUrl(url)).toThrow(/Unsafe test target/);
  });

  it("accepts an explicit Redis db index 0", () => {
    expect(() => assertSafeRedisUrl("redis://127.0.0.1:56379")).not.toThrow();
  });

  it.each([
    ["NODE_ENV=development", { NODE_ENV: "development" }],
    ["NODE_ENV unset", { NODE_ENV: undefined }],
    ["PAYMENT_PROVIDER=stripe", { PAYMENT_PROVIDER: "stripe" }],
    ["STRIPE_SECRET_KEY set", { STRIPE_SECRET_KEY: "synthetic" }],
    ["JWT_SECRET missing", { JWT_SECRET: undefined }],
    ["DATABASE_URL missing", { DATABASE_URL: undefined }],
    ["REDIS_URL missing", { REDIS_URL: undefined }],
    ["PORT missing", { PORT: undefined }],
    ["NO_SHOW_GRACE_MINUTES missing", { NO_SHOW_GRACE_MINUTES: undefined }],
  ])("rejects %s", (_name, overrides) => {
    expect(() => assertSafeTestTargets(testEnv(overrides as EnvSource))).toThrow(/Unsafe test target/);
  });

  it("never leaks URLs or credentials in error messages", () => {
    const secret = "leaky_synthetic_pw";
    const url = `postgresql://leaky_user:${secret}@db.example.invalid:5432/leaky_db`;
    let message = "";
    try {
      assertSafeTestTargets(testEnv({ DATABASE_URL: url }));
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toBe("");
    for (const leak of [secret, "leaky_user", "leaky_db", "db.example.invalid", "test_only_pw"]) {
      expect(message).not.toContain(leak);
    }
  });
});

describe("assertSafeSeedTarget", () => {
  const DEV = "postgresql://postgres:synthetic_pw@localhost:5432/ev_charging_db";
  const seedEnv = (overrides: EnvSource = {}): EnvSource => ({
    NODE_ENV: "development",
    ALLOW_DEV_SEED: "1",
    DATABASE_URL: DEV,
    ...overrides,
  });

  it.each([DEV, DEV.replace("localhost", "127.0.0.1"), `${DEV}?schema=public`])(
    "accepts the local dev target: %#",
    (url) => {
      expect(() => assertSafeSeedTarget(seedEnv({ DATABASE_URL: url }))).not.toThrow();
    },
  );

  it.each([
    ["NODE_ENV=test", { NODE_ENV: "test" }],
    ["NODE_ENV=production", { NODE_ENV: "production" }],
    ["no opt-in", { ALLOW_DEV_SEED: undefined }],
    ["opt-in not 1", { ALLOW_DEV_SEED: "true" }],
    ["the test database", { DATABASE_URL: TEST_DB }],
    ["remote host", { DATABASE_URL: DEV.replace("localhost", "db.example.invalid") }],
    ["wrong port", { DATABASE_URL: DEV.replace(":5432", ":5433") }],
    ["wrong db", { DATABASE_URL: DEV.replace("ev_charging_db", "other_db") }],
    ["wrong user", { DATABASE_URL: DEV.replace("postgres:", "admin:") }],
    ["unexpected query param", { DATABASE_URL: `${DEV}?host=/tmp/socket` }],
    ["schema other than public", { DATABASE_URL: `${DEV}?schema=other` }],
    ["extra query param", { DATABASE_URL: `${DEV}?schema=public&sslmode=disable` }],
    ["fragment", { DATABASE_URL: `${DEV}#frag` }],
    ["missing url", { DATABASE_URL: undefined }],
  ])("rejects %s", (_name, overrides) => {
    expect(() => assertSafeSeedTarget(seedEnv(overrides as EnvSource))).toThrow(/Unsafe seed target/);
  });

  it("never leaks URLs or credentials in error messages", () => {
    const url = "postgresql://leaky_user:leaky_synthetic_pw@db.example.invalid:5432/leaky_db";
    let message = "";
    try {
      assertSafeSeedTarget(seedEnv({ DATABASE_URL: url }));
    } catch (error) {
      message = (error as Error).message;
    }
    for (const leak of ["leaky_user", "leaky_synthetic_pw", "leaky_db", "db.example.invalid"]) {
      expect(message).not.toContain(leak);
    }
  });
});
