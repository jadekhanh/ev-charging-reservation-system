/**
 * Pure configuration validation. No imports from the app, Prisma or Redis and no connections, so it
 * can be unit tested without services. Messages name variables and rules only: a value (secret,
 * URL, credential) never appears in an error or warning.
 */
import { isCompromisedJwtSecret } from "./compromisedSecrets";
import { TEST_DB_TARGET, TEST_REDIS_TARGET } from "./testTargets";

export type EnvSource = Record<string, string | undefined>;

export const NODE_ENVS = ["development", "test", "production"] as const;

/** Throws (names only) unless NODE_ENV, when set, is one of the supported values. */
export function assertValidNodeEnv(raw: string | undefined): void {
  if (raw !== undefined && !(NODE_ENVS as readonly string[]).includes(raw)) {
    throw new Error("NODE_ENV must be one of: development, test, production");
  }
}

/** Integer in [min, max] from an optional variable. Throws with the variable name only. */
export function parseIntInRange(
  name: string,
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`Environment variable ${name} must be an integer from ${min} to ${max}`);
  }
  return parsed;
}

/**
 * TRUST_PROXY: unset, "false" or "0" disable it (the default). An integer 1-10 is the number of
 * trusted proxy hops. Everything else (true, *, address lists, CIDRs, loopback keywords) is
 * refused.
 *
 * A hop count is safe only when the network path is controlled: every request must arrive through
 * exactly that many trusted proxies, and those proxies must overwrite or sanitize
 * X-Forwarded-For. If the app is reachable directly, or a proxy appends to a client-supplied
 * header without sanitizing it, a client can choose its own rate-limit key. Leave it unset unless
 * the deployment guarantees both.
 */
export function parseTrustProxy(raw: string | undefined): false | number {
  const invalid = "Environment variable TRUST_PROXY must be unset, or an integer hop count from 1 to 10";
  if (raw === undefined || raw === "" || raw === "false" || raw === "0") return false;
  if (!/^\d+$/.test(raw)) throw new Error(invalid);
  const hops = Number(raw);
  if (hops < 1 || hops > 10) throw new Error(invalid);
  return hops;
}

/**
 * CORS_ORIGINS: comma-separated exact, canonical origins (scheme://host[:port], lowercase, no
 * path, query, userinfo, default port or wildcard). Production requires https. Errors name the
 * variable and the rule, never an entry.
 */
export function parseCorsOrigins(raw: string | undefined, production: boolean): string[] {
  if (raw === undefined || raw.trim() === "") return [];
  const entries = raw.split(",").map((entry) => entry.trim());
  const fail = (rule: string): never => {
    throw new Error(`Environment variable CORS_ORIGINS ${rule}`);
  };
  if (entries.length > 20) fail("must list at most 20 origins");
  const origins = new Set<string>();
  for (const entry of entries) {
    if (entry === "") fail("must not contain empty entries");
    if (entry.includes("*")) fail("must not contain wildcards");
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      return fail("must contain only valid origins");
    }
    if (url.protocol !== "https:" && !(url.protocol === "http:" && !production)) {
      fail(production ? "must contain only https:// origins in production" : "must contain only http(s) origins");
    }
    if (url.origin !== entry) {
      fail("must contain canonical origins only (scheme://host[:port], lowercase, no path, query or default port)");
    }
    origins.add(url.origin);
  }
  return [...origins];
}

/** ACCESS_LOG: strictly "true" or "false"; unset is on, except in tests (targeted tests opt in). */
export function parseAccessLog(raw: string | undefined, testMode: boolean): boolean {
  if (raw === undefined || raw === "") return !testMode;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error("Environment variable ACCESS_LOG must be 'true' or 'false'");
}

/** ENABLE_SWAGGER: strictly "true" or "false"; unset is on outside production and off in production. */
export function parseEnableSwagger(raw: string | undefined, production: boolean): boolean {
  if (raw === undefined || raw === "") return !production;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error("Environment variable ENABLE_SWAGGER must be 'true' or 'false'");
}

const PLACEHOLDER_FRAGMENTS = [
  "changeme",
  "change_me",
  "change-me",
  "placeholder",
  "example",
  "test_only",
  "not_a_real",
  "your_",
  "your-",
  "password",
  "secret",
  "default",
];

/**
 * Rules for JWT_SECRET. These reject obviously weak or known values (length, character variety,
 * placeholder words and a fingerprint list of leaked values). They cannot prove a secret is
 * strong: generate one randomly, for example `openssl rand -base64 48`.
 */
export function jwtSecretProblems(secret: string): string[] {
  const problems: string[] = [];
  if (secret.length < 32) problems.push("JWT_SECRET must be at least 32 characters");
  if (new Set(secret).size < 12) problems.push("JWT_SECRET must contain at least 12 distinct characters");
  const lower = secret.toLowerCase();
  if (PLACEHOLDER_FRAGMENTS.some((fragment) => lower.includes(fragment))) {
    problems.push("JWT_SECRET looks like a placeholder or test value");
  }
  if (isCompromisedJwtSecret(secret)) {
    problems.push("JWT_SECRET is a known compromised value; generate a new one");
  }
  return problems;
}

/** Percent-decodes a URL component; undefined when the encoding is malformed (never throws). */
export function safeDecode(component: string): string | undefined {
  try {
    return decodeURIComponent(component);
  } catch {
    return undefined;
  }
}

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

export interface ProductionCheck {
  errors: string[];
  warnings: string[];
}

function inRange(raw: string | undefined, min: number, max: number): boolean {
  if (raw === undefined || raw === "") return true; // default applies
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max;
}

/** Validates DATABASE_URL components. Decoded values are compared, never reported. */
function databaseUrlProblems(value: string): string[] {
  const url = parseUrl(value);
  if (!url || (url.protocol !== "postgresql:" && url.protocol !== "postgres:")) {
    return ["DATABASE_URL must be a valid postgresql:// URL"];
  }
  const user = safeDecode(url.username);
  const password = safeDecode(url.password);
  const database = safeDecode(url.pathname.replace(/^\//, ""));
  if (user === undefined || password === undefined || database === undefined) {
    return ["DATABASE_URL contains malformed percent-encoding"];
  }

  const problems: string[] = [];
  if (!url.hostname) problems.push("DATABASE_URL must include a host");
  if (!user) problems.push("DATABASE_URL must include a user");
  if (!password) problems.push("DATABASE_URL must include a password");
  if (!database) problems.push("DATABASE_URL must include a database name");
  if (
    user === TEST_DB_TARGET.username ||
    database === TEST_DB_TARGET.database ||
    url.port === TEST_DB_TARGET.port
  ) {
    problems.push("DATABASE_URL points at the isolated test database");
  }
  if (password === "password" || password === TEST_DB_TARGET.password) {
    problems.push("DATABASE_URL uses a default or test password");
  }
  return problems;
}

/** Validates REDIS_URL components. Returns errors and warnings separately. */
function redisUrlProblems(value: string): ProductionCheck {
  const errors: string[] = [];
  const warnings: string[] = [];
  const url = parseUrl(value);
  if (!url || (url.protocol !== "redis:" && url.protocol !== "rediss:")) {
    return { errors: ["REDIS_URL must be a valid redis:// or rediss:// URL"], warnings };
  }
  const user = safeDecode(url.username);
  const password = safeDecode(url.password);
  const index = safeDecode(url.pathname.replace(/^\//, ""));
  if (user === undefined || password === undefined || index === undefined) {
    return { errors: ["REDIS_URL contains malformed percent-encoding"], warnings };
  }

  if (!url.hostname) errors.push("REDIS_URL must include a host");
  if (index !== "" && !/^\d+$/.test(index)) errors.push("REDIS_URL database index must be a number");
  if (isLoopback(url.hostname) && url.port === TEST_REDIS_TARGET.port) {
    errors.push("REDIS_URL points at the isolated test Redis");
  }
  if (url.protocol === "redis:" && !isLoopback(url.hostname)) {
    warnings.push("REDIS_URL is not TLS (redis://) to a non-local host; use rediss:// unless the network path is private");
  }
  return { errors, warnings };
}

/** Collects every production problem. Nothing is thrown and no value is included. */
export function checkProductionEnv(source: EnvSource): ProductionCheck {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (source.NODE_ENV !== "production") errors.push("NODE_ENV must be 'production'");

  if (!inRange(source.PORT, 1, 65535)) errors.push("PORT must be an integer from 1 to 65535");

  const jwt = source.JWT_SECRET;
  if (!jwt) errors.push("JWT_SECRET is missing");
  else errors.push(...jwtSecretProblems(jwt));

  if (!source.DATABASE_URL) errors.push("DATABASE_URL is missing");
  else errors.push(...databaseUrlProblems(source.DATABASE_URL));

  if (!source.REDIS_URL) errors.push("REDIS_URL is missing");
  else {
    const redis = redisUrlProblems(source.REDIS_URL);
    errors.push(...redis.errors);
    warnings.push(...redis.warnings);
  }

  // Real Stripe charging is not production-ready (no payment method is collected).
  if (source.PAYMENT_PROVIDER !== "mock") {
    errors.push("PAYMENT_PROVIDER must be set to 'mock' in production (real Stripe is not production-ready)");
  }
  if (source.STRIPE_SECRET_KEY) {
    errors.push("STRIPE_SECRET_KEY must not be set in production");
  }

  try {
    parseCorsOrigins(source.CORS_ORIGINS, true);
  } catch (error) {
    errors.push((error as Error).message.replace("Environment variable ", ""));
  }
  try {
    if (parseEnableSwagger(source.ENABLE_SWAGGER, true)) {
      warnings.push("ENABLE_SWAGGER=true exposes the API documentation in production");
    }
  } catch (error) {
    errors.push((error as Error).message.replace("Environment variable ", ""));
  }

  const bounds: Array<[string, number, number]> = [
    ["NO_SHOW_GRACE_MINUTES", 1, 1440],
    ["CHECK_IN_EARLY_MINUTES", 1, 1440],
    ["NO_SHOW_PROCESS_INTERVAL_MINUTES", 1, 60],
    ["PAYMENT_RECOVERY_INTERVAL_SECONDS", 5, 3600],
    ["PAYMENT_RECOVERY_BATCH_SIZE", 1, 100],
    ["SHUTDOWN_TIMEOUT_MS", 1000, 120000],
  ];
  for (const [name, min, max] of bounds) {
    if (!inRange(source[name], min, max)) errors.push(`${name} must be an integer from ${min} to ${max}`);
  }

  return { errors, warnings };
}

/** Throws one error listing every production problem (names and rules only). Returns warnings. */
export function assertProductionEnv(source: EnvSource): string[] {
  const { errors, warnings } = checkProductionEnv(source);
  if (errors.length > 0) {
    throw new Error(`Invalid production configuration:\n- ${errors.join("\n- ")}`);
  }
  return warnings;
}
