import { execFileSync } from "child_process";
import path from "path";
import { TEST_DB_TARGET } from "../../src/config/testTargets";
import { loadTestEnv } from "./loadTestEnv";

const ROOT = path.resolve(__dirname, "../..");
const ATTEMPT_MS = 3000; // hard cap per connection attempt
const OVERALL_MS = 60000; // hard cap per service
const CLEANUP_MS = 3000; // hard cap on closing a client

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Bounded retries. Raw errors are swallowed: they can contain connection strings. */
async function retry(label: string, attempt: () => Promise<void>) {
  const deadline = Date.now() + OVERALL_MS;
  while (Date.now() < deadline) {
    try {
      await withTimeout(attempt(), ATTEMPT_MS);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  throw new Error(`${label} not ready within ${OVERALL_MS / 1000}s`);
}

export default async function globalSetup() {
  // 1. Load .env.test and validate targets FIRST. No connection happens before this passes.
  loadTestEnv();
  const databaseUrl = process.env.DATABASE_URL as string;
  const redisUrl = process.env.REDIS_URL as string;

  // 2a. PostgreSQL readiness + identity (targets already validated above).
  const { PrismaClient } = await import("@prisma/client");
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    await retry("PostgreSQL", async () => {
      const rows = await prisma.$queryRaw<
        { db: string; usr: string }[]
      >`SELECT current_database() AS db, current_user AS usr`;
      if (
        rows[0]?.db !== TEST_DB_TARGET.database ||
        rows[0]?.usr !== TEST_DB_TARGET.username
      ) {
        throw new Error("identity mismatch");
      }
    });
  } catch (error) {
    // Distinguish a wrong identity from "not ready" without echoing connection details.
    throw new Error(
      `Unsafe test target: PostgreSQL did not become ready as the expected test database/user (${(error as Error).message})`,
    );
  } finally {
    await withTimeout(prisma.$disconnect(), CLEANUP_MS).catch(() => undefined);
  }

  // 2b. Redis readiness. No auto-reconnect: each attempt is a single bounded connect.
  const { createClient } = await import("redis");
  try {
    await retry("Redis", async () => {
      const client = createClient({
        url: redisUrl,
        socket: { reconnectStrategy: false, connectTimeout: ATTEMPT_MS },
      });
      client.on("error", () => undefined);
      try {
        await client.connect();
        await client.ping();
      } finally {
        await withTimeout(client.quit(), CLEANUP_MS).catch(() => client.destroy());
      }
    });
  } catch (error) {
    throw new Error((error as Error).message);
  }

  // 3. Migrate the test DB only. The Prisma CLI gets a minimal explicit env (no parent env), with
  //    DATABASE_URL set to the validated test target. loadTestEnv has already refused to run if a
  //    file the CLI would auto-load (.env, prisma/.env) exists.
  try {
    execFileSync(path.join(ROOT, "node_modules", ".bin", "prisma"), ["migrate", "deploy"], {
      cwd: ROOT,
      stdio: "inherit",
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_ENV: "test",
        DATABASE_URL: databaseUrl,
      },
    });
  } catch {
    throw new Error("prisma migrate deploy failed against the test database");
  }
}
