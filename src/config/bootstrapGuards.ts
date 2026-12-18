/**
 * Safety checks for the first-admin bootstrap. No Prisma import and no connections: everything here
 * runs BEFORE a client exists. Messages are safe to print and never include values.
 */
import fs from "fs";
import path from "path";
import { z } from "zod";
import { loadDevEnv } from "./loadDevEnv";

export type EnvSource = Record<string, string | undefined>;

/** An intentional refusal whose message is safe to show the operator. */
export class BootstrapRefused extends Error {}

export type BootstrapTarget = { database: string; schema: string };
export type BootstrapInput = {
  email: string;
  password: string;
  target: BootstrapTarget;
  datasourceUrl: string;
};

const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_BYTES = 72; // bcrypt silently ignores anything beyond this
const URL_TIMEOUTS = { connect_timeout: "5", pool_timeout: "5", socket_timeout: "10" };

function refuse(reason: string): never {
  throw new BootstrapRefused(reason);
}

export function assertValidCredentials(email: string, password: string): void {
  if (!z.email().safeParse(email).success) refuse("ADMIN_EMAIL is not a valid email address");
  // count code points, not UTF-16 code units, so one emoji is one character
  if ([...password].length < MIN_PASSWORD_LENGTH) {
    refuse(`ADMIN_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES) {
    refuse(`ADMIN_PASSWORD must be at most ${MAX_PASSWORD_BYTES} bytes`);
  }
  if (password.includes("\0")) refuse("ADMIN_PASSWORD must not contain a NUL byte");
}

/** Prisma auto-loads these, which would let an unintended file supply configuration. */
function assertNoPrismaEnvFiles(dirs: string[]): void {
  for (const dir of dirs) {
    for (const name of [".env", path.join("prisma", ".env")]) {
      if (fs.existsSync(path.join(dir, name))) {
        refuse(`${name} exists and Prisma would auto-load it; remove or rename it`);
      }
    }
  }
}

/** Validates the URL against the operator's confirmation and adds bounded connection timeouts. */
function confirmTarget(databaseUrl: string | undefined, confirmation: string) {
  let url: URL;
  let database: string;
  try {
    const raw = databaseUrl ?? "";
    url = new URL(raw);
    if (/%(?![0-9a-fA-F]{2})/.test(raw)) return refuse("DATABASE_URL has malformed percent encoding");
    // these throw on escapes that are not valid UTF-8
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    database = decodeURIComponent(url.pathname.slice(1));
  } catch (error) {
    if (error instanceof BootstrapRefused) throw error;
    return refuse("DATABASE_URL is missing or invalid");
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    refuse("DATABASE_URL must be a PostgreSQL URL");
  }
  if (!url.hostname || !url.port) refuse("DATABASE_URL must name an explicit host and port");
  if (!database || database.includes("/")) refuse("DATABASE_URL must name a database");
  if (url.hash) refuse("DATABASE_URL must not contain a fragment");
  const keys = [...url.searchParams.keys()];
  if (new Set(keys).size !== keys.length) refuse("DATABASE_URL repeats a query parameter");
  // Parameters such as `host` can redirect the connection, so only these are accepted.
  for (const [key, value] of url.searchParams) {
    const allowed =
      (key === "schema" && value === "public") ||
      (key === "sslmode" && ["disable", "prefer", "require"].includes(value));
    if (!allowed) refuse("DATABASE_URL contains a query parameter that is not allowed");
  }
  const schema = "public";
  if (confirmation !== `${url.hostname}:${url.port}/${database}/${schema}`) {
    refuse("CONFIRM_DB_TARGET does not match DATABASE_URL (expected host:port/database/public)");
  }
  for (const [key, value] of Object.entries(URL_TIMEOUTS)) url.searchParams.set(key, value);
  return { target: { database, schema }, datasourceUrl: url.toString() };
}

/**
 * Runs every pre-connection check. Opt-in, confirmation and credentials are captured from the shell
 * only; the only thing ever taken from .env.local is DATABASE_URL.
 */
export function prepareBootstrap(
  env: EnvSource,
  { projectRoot, cwd }: { projectRoot: string; cwd: string },
): BootstrapInput {
  assertNoPrismaEnvFiles([projectRoot, cwd]);

  const {
    ALLOW_ADMIN_BOOTSTRAP: optIn,
    CONFIRM_DB_TARGET: confirmation,
    ADMIN_EMAIL: email,
    ADMIN_PASSWORD: password,
  } = env;
  delete env.ADMIN_PASSWORD; // not needed in the environment any longer

  if (optIn !== "1") refuse("set ALLOW_ADMIN_BOOTSTRAP=1 in the shell to opt in");
  if (!confirmation) refuse("set CONFIRM_DB_TARGET in the shell");
  if (!email || !password) refuse("set ADMIN_EMAIL and ADMIN_PASSWORD in the shell");
  assertValidCredentials(email, password);

  // Read the file into a scratch object, never into the real environment: otherwise it could put
  // ADMIN_PASSWORD or a control variable back. A shell DATABASE_URL still wins.
  const fileEnv: EnvSource = { NODE_ENV: env.NODE_ENV };
  loadDevEnv(fileEnv, { cwd: projectRoot }); // no-op unless NODE_ENV=development
  if (env.DATABASE_URL === undefined && fileEnv.DATABASE_URL !== undefined) {
    env.DATABASE_URL = fileEnv.DATABASE_URL;
  }
  // Prisma debug output can include query parameters.
  if (env.DEBUG) refuse("unset DEBUG before running the bootstrap");

  return { email, password, ...confirmTarget(env.DATABASE_URL, confirmation) };
}
