/** Helpers for tests that need sessions to really contend on the admin advisory lock. */
import { PrismaClient } from "@prisma/client";
import prisma from "../../src/config/prisma";
import { assertSafeDatabaseUrl } from "../../src/config/testTargets";
import { ADMIN_BOOTSTRAP_LOCK } from "../../src/modules/auth/bootstrapAdmin";

/** A client with its own connection pool, only ever for the allowlisted test database. */
export function independentClient() {
  assertSafeDatabaseUrl(process.env.DATABASE_URL);
  return new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
}

/** Takes the bootstrap lock on its own client. release() is safe to call twice. */
export async function holdBootstrapLock() {
  const holder = independentClient();
  const [lockClass, lockId] = ADMIN_BOOTSTRAP_LOCK;
  let unlock!: () => void;
  let locked!: () => void;
  const unlocked = new Promise<void>((resolve) => (unlock = resolve));
  const isLocked = new Promise<void>((resolve) => (locked = resolve));
  const holding = holder.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${lockClass}::int, ${lockId}::int)`;
      locked();
      await unlocked;
    },
    { timeout: 20000 },
  );

  try {
    await Promise.race([isLocked, holding]); // rejects rather than hangs if locking fails
  } catch (error) {
    await holder.$disconnect();
    throw error;
  }

  let released: Promise<void> | undefined;
  return {
    release: () =>
      (released ??= (async () => {
        unlock();
        try {
          await holding;
        } finally {
          await holder.$disconnect();
        }
      })()),
  };
}

/** Polls until `count` sessions wait on the bootstrap lock; gives up before their 5s lock timeout. */
export async function waitForLockWaiters(count: number) {
  const [lockClass, lockId] = ADMIN_BOOTSTRAP_LOCK;
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const [row] = await prisma.$queryRaw<{ waiting: number }[]>`
      SELECT count(*)::int AS waiting FROM pg_locks
      WHERE locktype = 'advisory' AND NOT granted AND objsubid = 2
        AND classid = ${lockClass}::int::oid AND objid = ${lockId}::int::oid
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
    if (row.waiting >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${count} lock waiters`);
}
