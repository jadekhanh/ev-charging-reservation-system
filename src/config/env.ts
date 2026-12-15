import { loadDevEnv } from "./loadDevEnv";
import { assertSafeTestTargets } from "./testTargets";

// Test: tests/support/loadTestEnv.ts supplies .env.test. Development: .env.local.
// Production: injected variables only.
if (process.env.NODE_ENV === "test") {
  assertSafeTestTargets(process.env); // throws before any client is created
} else {
  loadDevEnv();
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
  PORT: process.env.PORT || "5000",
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
};
