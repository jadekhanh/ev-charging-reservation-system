import { PrismaClient, UserRole } from "@prisma/client";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/config/prisma";
import { BootstrapRefused } from "../src/config/bootstrapGuards";
import { assertSafeDatabaseUrl, TEST_DB_TARGET } from "../src/config/testTargets";
import { ADMIN_BOOTSTRAP_LOCK, bootstrapFirstAdmin } from "../src/modules/auth/bootstrapAdmin";
import { resetState } from "./support/resetState";

const target = { database: TEST_DB_TARGET.database, schema: "public" };
const password = "synthetic-admin-password";
const newEmail = () => `admin-${crypto.randomUUID()}@test.com`;
const adminCount = () => prisma.user.count({ where: { role: UserRole.ADMIN } });

/** A client with its own connection pool, only ever for the allowlisted test database. */
function independentClient() {
  assertSafeDatabaseUrl(process.env.DATABASE_URL);
  return new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
}

/** Takes the bootstrap lock on its own client. release() is safe to call twice. */
async function holdBootstrapLock() {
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
async function waitForLockWaiters(count: number) {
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

describe("First admin bootstrap", () => {
  beforeEach(async () => {
    await resetState({ redis: false });
  });

  it("creates an admin that can log in and use an admin route", async () => {
    const email = newEmail();
    await bootstrapFirstAdmin(prisma, { email, password }, target);

    const login = await request(app).post("/api/auth/login").send({ email, password });
    expect(login.statusCode).toBe(200);
    expect(login.body.data.user.role).toBe(UserRole.ADMIN);

    const users = await request(app)
      .get("/api/users")
      .set("Authorization", `Bearer ${login.body.data.token}`);
    expect(users.statusCode).toBe(200);
  });

  it("refuses when an admin already exists", async () => {
    await bootstrapFirstAdmin(prisma, { email: newEmail(), password }, target);

    await expect(
      bootstrapFirstAdmin(prisma, { email: newEmail(), password }, target),
    ).rejects.toThrow(BootstrapRefused);
    expect(await prisma.user.count()).toBe(1);
  });

  it("leaves an existing user with the same email unchanged", async () => {
    const email = newEmail();
    const before = await prisma.user.create({
      data: { email, passwordHash: "existing-hash", role: UserRole.CUSTOMER },
    });

    await expect(bootstrapFirstAdmin(prisma, { email, password }, target)).rejects.toThrow(
      BootstrapRefused,
    );
    expect(await prisma.user.findUnique({ where: { email } })).toEqual(before);
  });

  it("writes nothing when the connected database differs from the target", async () => {
    await expect(
      bootstrapFirstAdmin(prisma, { email: newEmail(), password }, { ...target, database: "other" }),
    ).rejects.toThrow(BootstrapRefused);
    expect(await prisma.user.count()).toBe(0);
  });

  it("creates exactly one admin across concurrent independent clients", async () => {
    const clients = [independentClient(), independentClient()];
    const lock = await holdBootstrapLock();
    let attempts: Promise<void>[] = [];
    try {
      await Promise.all(clients.map((client) => client.$connect()));
      attempts = clients.map((client) =>
        bootstrapFirstAdmin(client, { email: newEmail(), password }, target),
      );
      const settled = Promise.allSettled(attempts);
      // release only once both are queued on the lock, so they really do contend
      await waitForLockWaiters(2);
      await lock.release();

      const results = await settled;
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(rejected.reason).toBeInstanceOf(BootstrapRefused);
      expect(await adminCount()).toBe(1);
    } finally {
      try {
        await lock.release();
      } finally {
        // runs even if releasing failed; the attempts are bounded by their own lock timeout
        await Promise.allSettled(attempts);
        await Promise.all(clients.map((client) => client.$disconnect()));
      }
    }
  }, 30000);

  it("fails on the lock timeout, writing nothing, while the lock is held", async () => {
    const lock = await holdBootstrapLock();
    try {
      const started = Date.now();
      await expect(
        bootstrapFirstAdmin(prisma, { email: newEmail(), password }, target),
      ).rejects.toThrow(/55P03|lock timeout/);

      expect(Date.now() - started).toBeLessThan(12000);
      expect(await prisma.user.count()).toBe(0);
    } finally {
      await lock.release();
    }
  }, 30000);
});
