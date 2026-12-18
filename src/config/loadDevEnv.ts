import dotenv from "dotenv";
import path from "path";

/**
 * The private development env file. It is deliberately NOT named `.env`: Prisma (CLI and generated
 * client) auto-loads `.env`, which would leak development values into test runs.
 */
export const DEV_ENV_FILE = ".env.local";

/**
 * Loads .env.local only when NODE_ENV is "development". Production and test rely on injected
 * variables. Variables that are already set always win. A missing file is not an error.
 *
 * `allowUnsetNodeEnv` is for the dev seed only, after its explicit shell opt-in.
 */
export function loadDevEnv(
  env: Record<string, string | undefined> = process.env,
  { cwd = process.cwd(), allowUnsetNodeEnv = false } = {},
): void {
  const allowed =
    env.NODE_ENV === "development" || (allowUnsetNodeEnv && !env.NODE_ENV);
  if (!allowed) return;
  dotenv.config({
    path: path.join(cwd, DEV_ENV_FILE),
    processEnv: env as Record<string, string>,
  });
}
