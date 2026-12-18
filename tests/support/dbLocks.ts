/**
 * Holds database locks from a second connection so tests can force an interleaving. Every wait is
 * bounded, and a lock that is never released is freed by the transaction timeout.
 */
import { Prisma, PrismaClient } from "@prisma/client";
import { env } from "../../src/config/env";
import { assertSafeDatabaseUrl } from "../../src/config/testTargets";

/** Below the lock_timeout (3s) of the blocked application transactions. */
const WAIT_MS = 2500;

type Step = (tx: Prisma.TransactionClient) => Promise<unknown>;

export function createLockObserver() {
  assertSafeDatabaseUrl(env.DATABASE_URL);
  // its own pool: the lock holder and the poller must never wait behind the code under test
  const client = new PrismaClient({ datasourceUrl: env.DATABASE_URL });

  /** Waits until this many sessions are waiting for a lock. */
  async function waitForBlocked(count: number) {
    const deadline = Date.now() + WAIT_MS;
    while (Date.now() < deadline) {
      const [row] = await client.$queryRaw<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (row.waiting >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`Timed out waiting for ${count} blocked session(s)`);
  }

  /**
   * Runs `acquire` in a transaction and keeps it open until release(). `beforeCommit` runs in the
   * same transaction, which already holds the locks.
   */
  async function hold(acquire: Step) {
    let release!: (beforeCommit?: Step) => void;
    const released = new Promise<Step | undefined>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });

    const done = client.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
        await acquire(tx);
        locked();
        await (await released)?.(tx);
      },
      { maxWait: 2000, timeout: 12_000 },
    );

    await Promise.race([isLocked, done]);
    return {
      async release(beforeCommit?: Step) {
        release(beforeCommit);
        await done;
      },
    };
  }

  return {
    hold,
    waitForBlocked,
    holdChargers: (...ids: string[]) =>
      hold(async (tx) => {
        for (const id of ids) {
          await tx.$queryRaw`SELECT id FROM "Charger" WHERE id = ${id} FOR NO KEY UPDATE`;
        }
      }),
    /** Lets the application read reservations but not write them. */
    holdReservationWrites: () =>
      hold((tx) => tx.$executeRaw`LOCK TABLE "Reservation" IN SHARE MODE`),
    close: () => client.$disconnect(),
  };
}
