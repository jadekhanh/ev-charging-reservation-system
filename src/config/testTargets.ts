/**
 * Pure safety guards for the isolated test environment and for dev seeding.
 * No imports from the app, no connections: safe to unit test without services.
 * Error messages never include URL values or credentials.
 */

export type EnvSource = Record<string, string | undefined>;

/** The only PostgreSQL and Redis targets tests may ever touch (synthetic, non-secret). */
export const TEST_DB_TARGET = {
  protocol: "postgresql:",
  username: "ev_test",
  password: "test_only_pw",
  hostname: "127.0.0.1",
  port: "55432",
  database: "ev_charging_test",
} as const;

export const TEST_REDIS_TARGET = {
  protocol: "redis:",
  hostname: "127.0.0.1",
  port: "56379",
  database: "0",
} as const;

/** Every variable env.ts needs; .env.test must define all of them itself. */
export const REQUIRED_TEST_ENV = [
  "NODE_ENV",
  "PORT",
  "DATABASE_URL",
  "REDIS_URL",
  "JWT_SECRET",
  "PAYMENT_PROVIDER",
  "NO_SHOW_GRACE_MINUTES",
  "CHECK_IN_EARLY_MINUTES",
  "NO_SHOW_PROCESS_INTERVAL_MINUTES",
] as const;

function unsafe(reason: string): never {
  throw new Error(`Unsafe test target: ${reason}`);
}

function parseUrl(label: string, value: string | undefined): URL {
  if (!value) unsafe(`${label} is missing`);
  try {
    return new URL(value);
  } catch {
    return unsafe(`${label} is not a valid URL`);
  }
}

function dbName(url: URL): string {
  return decodeURIComponent(url.pathname.replace(/^\//, ""));
}

/** Exact match on protocol, user, password, host, port, database; no query or fragment. */
export function assertSafeDatabaseUrl(value: string | undefined): void {
  const url = parseUrl("DATABASE_URL", value);
  const t = TEST_DB_TARGET;
  if (
    url.protocol !== t.protocol ||
    url.username !== t.username ||
    decodeURIComponent(url.password) !== t.password ||
    url.hostname !== t.hostname ||
    url.port !== t.port ||
    dbName(url) !== t.database ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    unsafe("DATABASE_URL does not match the allowlisted test database");
  }
}

/** Exact match on host, port and DB index 0; no credentials, query or fragment. */
export function assertSafeRedisUrl(value: string | undefined): void {
  const url = parseUrl("REDIS_URL", value);
  const t = TEST_REDIS_TARGET;
  const index = url.pathname.replace(/^\//, "") || "0";
  if (
    url.protocol !== t.protocol ||
    url.hostname !== t.hostname ||
    url.port !== t.port ||
    index !== t.database ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    unsafe("REDIS_URL does not match the allowlisted test Redis");
  }
}

/** Full test-mode validation of an environment object. */
export function assertSafeTestTargets(source: EnvSource): void {
  if (source.NODE_ENV !== "test") unsafe("NODE_ENV must be 'test'");
  for (const name of REQUIRED_TEST_ENV) {
    if (!source[name]) unsafe(`${name} is missing`);
  }
  if (source.PAYMENT_PROVIDER !== "mock") {
    unsafe("PAYMENT_PROVIDER must be 'mock'");
  }
  if (source.STRIPE_SECRET_KEY) unsafe("STRIPE_SECRET_KEY must not be set");
  assertSafeDatabaseUrl(source.DATABASE_URL);
  assertSafeRedisUrl(source.REDIS_URL);
}

/** Dev seeding policy: exact local dev target plus explicit opt-in. */
export const DEV_SEED_TARGET = {
  protocol: "postgresql:",
  username: "postgres",
  port: "5432",
  database: "ev_charging_db",
  hosts: ["localhost", "127.0.0.1"],
} as const;

export function assertSafeSeedTarget(source: EnvSource): void {
  const fail = (reason: string): never => {
    throw new Error(`Unsafe seed target: ${reason}`);
  };
  if (source.NODE_ENV !== "development") fail("NODE_ENV must be 'development'");
  if (source.ALLOW_DEV_SEED !== "1") fail("set ALLOW_DEV_SEED=1 to opt in");
  let url: URL;
  try {
    url = new URL(source.DATABASE_URL ?? "");
  } catch {
    return fail("DATABASE_URL is missing or invalid");
  }
  const t = DEV_SEED_TARGET;
  if (
    url.protocol !== t.protocol ||
    url.username !== t.username ||
    !(t.hosts as readonly string[]).includes(url.hostname) ||
    url.port !== t.port ||
    dbName(url) !== t.database
  ) {
    fail("DATABASE_URL does not match the allowlisted local dev database");
  }
  if (url.hash !== "") fail("DATABASE_URL must not contain a fragment");
  // Only Prisma's harmless `schema=public` parameter is tolerated.
  for (const [key, value] of url.searchParams) {
    if (key !== "schema" || value !== "public") {
      fail("DATABASE_URL contains an unexpected query parameter");
    }
  }
}
