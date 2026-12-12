import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import {
  assertSafeTestTargets,
  EnvSource,
  REQUIRED_TEST_ENV,
} from "../../src/config/testTargets";

const PROJECT_ROOT = path.resolve(__dirname, "../..");
export const TEST_ENV_FILE = path.join(PROJECT_ROOT, ".env.test");
/** Files Prisma auto-loads. Their presence would leak values into a test run. */
const PRISMA_AUTO_ENV_FILES = [".env", path.join("prisma", ".env")];

/**
 * Loads ONLY .env.test over the given environment (default process.env), then validates it.
 * Refuses to run while a Prisma auto-loaded env file exists (existence check only, never read).
 * Every required variable must be defined in .env.test itself. No connections are made.
 */
export function loadTestEnv(
  target: EnvSource = process.env,
  file: string = TEST_ENV_FILE,
  root: string = PROJECT_ROOT,
): void {
  for (const name of PRISMA_AUTO_ENV_FILES) {
    if (fs.existsSync(path.join(root, name))) {
      throw new Error(
        `Unsafe test target: ${name} exists and Prisma would auto-load it; rename it (dev uses .env.local)`,
      );
    }
  }
  if (!fs.existsSync(file)) {
    throw new Error("Unsafe test target: .env.test is missing");
  }
  const parsed = dotenv.parse(fs.readFileSync(file));
  for (const name of REQUIRED_TEST_ENV) {
    if (!parsed[name]) {
      throw new Error(`Unsafe test target: ${name} is missing from .env.test`);
    }
  }
  Object.assign(target, parsed); // override any shell / dev values
  delete target.STRIPE_SECRET_KEY; // tests are always mock payments
  assertSafeTestTargets(target);
}
