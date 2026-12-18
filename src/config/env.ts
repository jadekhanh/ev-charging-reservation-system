import {
  assertProductionEnv,
  assertValidNodeEnv,
  parseAccessLog,
  parseCorsOrigins,
  parseEnableSwagger,
  parseIntInRange,
  parseTrustProxy,
} from "./productionConfig";
import { loadDevEnv } from "./loadDevEnv";
import { assertSafeTestTargets } from "./testTargets";

// Test: tests/support/loadTestEnv.ts supplies .env.test. Development: .env.local.
// Production: injected variables only.
assertValidNodeEnv(process.env.NODE_ENV);

if (process.env.NODE_ENV === "test") {
  assertSafeTestTargets(process.env); // throws before any client is created
} else {
  loadDevEnv();
  if (process.env.NODE_ENV === "production") {
    // fail fast, naming variables and rules only (never values)
    for (const warning of assertProductionEnv(process.env)) {
      console.warn(`Configuration warning: ${warning}`);
    }
  }
}

/**
 * A function to check for required environments once at start up
 * @param name
 * @returns
 */
function requireEnv(name: string): string {
  const value = process.env[name];

  if (!value) {
    throw new Error(`Missing environment variable: ${name}`);
  }

  return value;
}

/**
 * A function to check for optional environments once at start up
 * Used for Stripe secret key, which is optional in development
 */
function optionalEnv(name: string): string | undefined {
  return process.env[name];
}

/**
 * Reads a numeric env var, validates it, and falls back to a default value if not set
 */
function parsePositiveInt(name: string, fallback: number): number {
  const value = process.env[name];

  if (!value) {
    return fallback;
  }

  const parsed = Number(value);

  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Environment variable ${name} must be a positive integer`);
  }

  return parsed;
}

export const env = {
  // use port specified in .env or fallbacks to 5000
  PORT: parseIntInRange("PORT", process.env.PORT, 5000, 1, 65535),
  NODE_ENV: process.env.NODE_ENV || "development",
  // the rest are required
  DATABASE_URL: requireEnv("DATABASE_URL"),
  JWT_SECRET: requireEnv("JWT_SECRET"),
  REDIS_URL: requireEnv("REDIS_URL"),
  STRIPE_SECRET_KEY: optionalEnv("STRIPE_SECRET_KEY"),
  PAYMENT_PROVIDER:
    process.env.PAYMENT_PROVIDER === "stripe" ? "stripe" : "mock",
  NO_SHOW_GRACE_MINUTES: parsePositiveInt("NO_SHOW_GRACE_MINUTES", 15),
  CHECK_IN_EARLY_MINUTES: parsePositiveInt("CHECK_IN_EARLY_MINUTES", 15),
  NO_SHOW_PROCESS_INTERVAL_MINUTES: parsePositiveInt(
    "NO_SHOW_PROCESS_INTERVAL_MINUTES",
    5,
  ),
  PAYMENT_RECOVERY_INTERVAL_SECONDS: parsePositiveInt(
    "PAYMENT_RECOVERY_INTERVAL_SECONDS",
    60,
  ),
  PAYMENT_RECOVERY_BATCH_SIZE: parsePositiveInt("PAYMENT_RECOVERY_BATCH_SIZE", 20),
  // numeric hop count of trusted proxies, or false (default). See parseTrustProxy.
  TRUST_PROXY: parseTrustProxy(process.env.TRUST_PROXY),
  // exact browser origins allowed by CORS (production: https only; none by default)
  CORS_ORIGINS: parseCorsOrigins(process.env.CORS_ORIGINS, process.env.NODE_ENV === "production"),
  // one access-log line per request; off in tests unless a targeted test sets ACCESS_LOG=true
  ACCESS_LOG: parseAccessLog(process.env.ACCESS_LOG, process.env.NODE_ENV === "test"),
  // API docs: on outside production, off in production unless ENABLE_SWAGGER=true
  ENABLE_SWAGGER: parseEnableSwagger(process.env.ENABLE_SWAGGER, process.env.NODE_ENV === "production"),
  SHUTDOWN_TIMEOUT_MS: parseIntInRange("SHUTDOWN_TIMEOUT_MS", process.env.SHUTDOWN_TIMEOUT_MS, 25000, 1000, 120000),
  READINESS_TIMEOUT_MS: parseIntInRange("READINESS_TIMEOUT_MS", process.env.READINESS_TIMEOUT_MS, 2000, 100, 30000),
  REQUEST_TIMEOUT_MS: parseIntInRange("REQUEST_TIMEOUT_MS", process.env.REQUEST_TIMEOUT_MS, 30000, 1000, 600000),
  HEADERS_TIMEOUT_MS: parseIntInRange("HEADERS_TIMEOUT_MS", process.env.HEADERS_TIMEOUT_MS, 15000, 1000, 600000),
  KEEP_ALIVE_TIMEOUT_MS: parseIntInRange("KEEP_ALIVE_TIMEOUT_MS", process.env.KEEP_ALIVE_TIMEOUT_MS, 65000, 1000, 600000),
  AUTH_LOGIN_LIMIT: parseIntInRange("AUTH_LOGIN_LIMIT", process.env.AUTH_LOGIN_LIMIT, 10, 1, 1000000),
  AUTH_REGISTER_LIMIT: parseIntInRange("AUTH_REGISTER_LIMIT", process.env.AUTH_REGISTER_LIMIT, 10, 1, 1000000),
};

if (env.HEADERS_TIMEOUT_MS > env.REQUEST_TIMEOUT_MS) {
  throw new Error("HEADERS_TIMEOUT_MS must not exceed REQUEST_TIMEOUT_MS");
}
