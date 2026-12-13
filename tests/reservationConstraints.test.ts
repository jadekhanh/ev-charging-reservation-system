/**
 * The database refuses overlapping or empty reservations, whoever writes them.
 *
 * Races are forced with a SHARE table lock, which lets the application read but not insert. Every
 * wait is bounded and the lock is released even when an assertion fails.
 */
import { ConnectorType, PowerLevel, Prisma, PrismaClient, ReservationStatus } from "@prisma/client";
import jwt from "jsonwebtoken";
import request from "supertest";
import app from "../src/app";
import { env } from "../src/config/env";
import prisma from "../src/config/prisma";
import { assertSafeDatabaseUrl } from "../src/config/testTargets";
import redis from "../src/config/redis";
import { confirmReservation } from "../src/modules/reservations/reservations.service";
import { isReservationOverlapViolation } from "../src/utils/dbErrors";
import { resetState } from "./support/resetState";

const HOUR = 3_600_000;
const base = Date.now() + 24 * HOUR;
const at = (hours: number) => new Date(base + hours * HOUR);
/** Below the 5s default timeout of the blocked application transactions. */
const WAIT_MS = 3000;
const CONFLICT = { success: false, message: "This charger time slot is already reserved" };

assertSafeDatabaseUrl(env.DATABASE_URL);
// its own pool: the lock holder and the poller must never wait behind the code under test
const observer = new PrismaClient({ datasourceUrl: env.DATABASE_URL });

async function makeUser() {
  const user = await prisma.user.create({
    data: { email: `user-${crypto.randomUUID()}@test.com`, passwordHash: "unused" },
  });
  const token = jwt.sign({ userId: user.id, role: user.role }, env.JWT_SECRET, { expiresIn: "1d" });
  return { id: user.id, auth: `Bearer ${token}` };
}

async function makeCharger() {
  const station = await prisma.station.create({
    data: {
      name: "Synthetic Station",
      address: "1 Test Road",
      city: "Boston",
      state: "MA",
      zipCode: "12345",
      latitude: 42.3601,
      longitude: -71.0589,
    },
  });
  return prisma.charger.create({
    data: { stationId: station.id, connectorType: ConnectorType.NACS, powerLevel: PowerLevel.DC_FAST },
  });
}

type Charger = { id: string; stationId: string };

function reservationData(
  userId: string,
  charger: Charger,
  from: number,
  to: number,
  status: ReservationStatus = ReservationStatus.CONFIRMED,
) {
  return {
    userId,
    chargerId: charger.id,
    stationId: charger.stationId,
    startTime: at(from),
    endTime: at(to),
    status,
  };
}

async function waitForBlockedInserts(count: number) {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    const [row] = await observer.$queryRaw<{ waiting: number }[]>`
      SELECT count(*)::int AS waiting FROM pg_locks
      WHERE NOT granted AND relation = '"Reservation"'::regclass`;
    if (row.waiting >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${count} blocked insert(s)`);
}

/**
 * Holds a SHARE lock on Reservation until release(). `beforeCommit` runs in the locking
 * transaction, which may still write to the table.
 */
async function lockInserts() {
  let release!: (beforeCommit?: (tx: Prisma.TransactionClient) => Promise<unknown>) => void;
  const released = new Promise<Parameters<typeof release>[0]>((resolve) => {
    release = resolve;
  });
  let locked!: () => void;
  const isLocked = new Promise<void>((resolve) => {
    locked = resolve;
  });

  const done = observer.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
      await tx.$executeRaw`LOCK TABLE "Reservation" IN SHARE MODE`;
      locked();
      const beforeCommit = await released;
      await beforeCommit?.(tx);
    },
    // the backstop: Prisma rolls back, freeing the lock, if release() is never called
    { maxWait: 2000, timeout: 10_000 },
  );

  await Promise.race([isLocked, done]);
  return {
    async release(beforeCommit?: (tx: Prisma.TransactionClient) => Promise<unknown>) {
      release(beforeCommit);
      await done;
    },
  };
}

/** An owner with a hold, and a way to start confirming it. */
async function held() {
  const owner = await makeUser();
  const charger = await makeCharger();
  const body = {
    userId: owner.id,
    stationId: charger.stationId,
    chargerId: charger.id,
    startTime: at(0),
    endTime: at(1),
  };
  const post = (path: "hold" | "confirm") =>
    request(app).post(`/api/reservations/${path}`).set("Authorization", owner.auth).send(body);
  expect((await post("hold")).status).toBe(201);
  // supertest sends only once then() is called
  return { owner, charger, body, confirm: () => post("confirm").then((response) => response) };
}

const rejection = (promise: PromiseLike<unknown>) =>
  Promise.resolve(promise).then(
    () => {
      throw new Error("Expected the write to be rejected");
    },
    (error: Error) => error,
  );

/** Checks the real shape of Prisma's error, which the HTTP mapping depends on. */
async function expectOverlapRejected(write: PromiseLike<unknown>) {
  const error = await rejection(write);
  expect(error).toBeInstanceOf(Prisma.PrismaClientUnknownRequestError);
  expect(error.message).toContain("23P01");
  expect(error.message).toContain("Reservation_no_overlap");
  expect(isReservationOverlapViolation(error)).toBe(true);
}

beforeEach(async () => {
  await resetState();
});

afterAll(async () => {
  await observer.$disconnect();
});

describe("concurrent confirmations", () => {
  it("creates one reservation when two confirms both pass the overlap check", async () => {
    const { confirm } = await held();
    const lock = await lockInserts();
    const attempts = [confirm(), confirm()];
    try {
      await waitForBlockedInserts(2);
    } finally {
      await lock.release();
      await Promise.allSettled(attempts);
    }

    const responses = await Promise.all(attempts);
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(responses.find((r) => r.status === 409)!.body).toEqual(CONFLICT);
    expect(await prisma.reservation.count()).toBe(1);
  });

  it("answers 409 when a conflicting row commits after the overlap check", async () => {
    const { charger, confirm } = await held();
    const other = await makeUser();
    const lock = await lockInserts();
    const attempt = confirm();
    let inserted = false;
    try {
      await waitForBlockedInserts(1);
      inserted = true;
    } finally {
      await lock.release(
        inserted
          ? (tx) => tx.reservation.create({ data: reservationData(other.id, charger, 0, 1) })
          : undefined,
      );
      await Promise.allSettled([attempt]);
    }

    const response = await attempt;
    expect(response.status).toBe(409);
    expect(response.body).toEqual(CONFLICT);
    expect(await prisma.reservation.count()).toBe(1);
  });
});

describe("direct database writes", () => {
  async function booked(status: ReservationStatus = ReservationStatus.CONFIRMED) {
    const user = await makeUser();
    const charger = await makeCharger();
    const create = (
      from: number,
      to: number,
      as: ReservationStatus = ReservationStatus.CONFIRMED,
      on: Charger = charger,
    ) => prisma.reservation.create({ data: reservationData(user.id, on, from, to, as) });
    const first = await create(1, 3, status);
    return { create, first };
  }

  it.each([
    ["the same slot", 1, 3],
    ["an overlapping start", 0, 2],
    ["an overlapping end", 2, 4],
    ["a slot inside it", 1.5, 2],
    ["a slot around it", 0, 4],
  ])("rejects %s", async (_label, from, to) => {
    const { create } = await booked();
    await expectOverlapRejected(create(from, to));
    expect(await prisma.reservation.count()).toBe(1);
  });

  it("rejects an update into an overlap", async () => {
    const { create } = await booked();
    const later = await create(4, 5);
    await expectOverlapRejected(
      prisma.reservation.update({ where: { id: later.id }, data: { startTime: at(2) } }),
    );
  });

  it("rejects restoring a cancelled reservation over another", async () => {
    const { create } = await booked();
    const cancelled = await create(1, 3, ReservationStatus.CANCELLED);
    await expectOverlapRejected(
      prisma.reservation.update({
        where: { id: cancelled.id },
        data: { status: ReservationStatus.CONFIRMED },
      }),
    );
  });

  it("accepts adjacent slots", async () => {
    const { create } = await booked();
    await create(0, 1);
    await create(3, 4);
    expect(await prisma.reservation.count()).toBe(3);
  });

  it("accepts the same slot on a different charger", async () => {
    const { create } = await booked();
    await create(1, 3, ReservationStatus.CONFIRMED, await makeCharger());
    expect(await prisma.reservation.count()).toBe(2);
  });

  it("frees the slot of a cancelled reservation", async () => {
    const { create } = await booked(ReservationStatus.CANCELLED);
    await create(1, 3);
    expect(await prisma.reservation.count()).toBe(2);
  });

  it("keeps the slot of a completed reservation blocked", async () => {
    const { create } = await booked(ReservationStatus.COMPLETED);
    await expectOverlapRejected(create(1, 3));
  });

  it.each([
    ["zero", 5, 5, ReservationStatus.CONFIRMED],
    ["negative", 6, 5, ReservationStatus.CONFIRMED],
    ["negative cancelled", 6, 5, ReservationStatus.CANCELLED],
  ])("rejects a %s duration", async (_label, from, to, status) => {
    const { create } = await booked();
    const error = await rejection(create(from, to, status));
    expect(error.message).toContain("Reservation_positive_duration");
    expect(isReservationOverlapViolation(error)).toBe(false);
  });

  it("applies the rule as a status changes", async () => {
    const { create, first } = await booked();
    const setStatus = (status: ReservationStatus) =>
      prisma.reservation.update({ where: { id: first.id }, data: { status } });

    await setStatus(ReservationStatus.COMPLETED);
    await expectOverlapRejected(create(1, 3));
    await setStatus(ReservationStatus.CANCELLED);
    await create(1, 3);
    await expectOverlapRejected(setStatus(ReservationStatus.COMPLETED));
  });
});

describe("deadlocked insert", () => {
  const holdKeys = () => redis.keys("hold:*");
  const writeConflict = () =>
    new Prisma.PrismaClientKnownRequestError("synthetic", { code: "P2034", clientVersion: "test" });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("is rolled back and retried once, with one reservation and one set of notifications", async () => {
    const { confirm } = await held();
    const lock = await lockInserts();
    const attempt = confirm();
    let blocked = false;
    let rowsAfterDeadlock: number | undefined;
    try {
      await waitForBlockedInserts(1);
      blocked = true;
    } finally {
      await lock.release(
        blocked
          ? async (tx) => {
              // the confirm has read Charger and waits for Reservation: asking for Charger closes
              // the cycle. Its deadlock check (1s) runs first, so it is always the victim.
              await tx.$executeRaw`SET LOCAL deadlock_timeout = '5s'`;
              // granted only once the confirm's transaction has been aborted and rolled back
              await tx.$executeRaw`LOCK TABLE "Charger" IN ACCESS EXCLUSIVE MODE`;
              rowsAfterDeadlock = await tx.reservation.count();
            }
          : undefined,
      );
      await Promise.allSettled([attempt]);
    }

    expect((await attempt).status).toBe(201);
    expect(rowsAfterDeadlock).toBe(0);
    expect(await prisma.reservation.count()).toBe(1);
    expect(await prisma.notification.count()).toBe(2); // one in-app, one email
    expect(await holdKeys()).toEqual([]);
  });

  it("is not retried a second time", async () => {
    const { owner, body } = await held();
    const transaction = prisma.$transaction.bind(prisma);
    const spy = jest.spyOn(prisma, "$transaction").mockImplementation(((
      work: (tx: unknown) => Promise<unknown>,
    ) =>
      transaction((tx) =>
        work({
          user: tx.user,
          charger: tx.charger,
          reservation: {
            findFirst: tx.reservation.findFirst,
            create: () => Promise.reject(writeConflict()),
          },
        }),
      )) as never);

    await expect(confirmReservation({ id: owner.id }, body)).rejects.toMatchObject({ code: "P2034" });

    expect(spy).toHaveBeenCalledTimes(2);
    expect(await prisma.reservation.count()).toBe(0);
    expect(await prisma.notification.count()).toBe(0);
    expect(await holdKeys()).toHaveLength(1);
  });

  it("is never assumed when the failure may follow a commit", async () => {
    const { owner, body } = await held();
    const transaction = prisma.$transaction.bind(prisma);
    const spy = jest.spyOn(prisma, "$transaction").mockImplementation((async (
      work: (tx: Prisma.TransactionClient) => Promise<unknown>,
    ) => {
      await transaction(work); // commits
      throw writeConflict();
    }) as never);

    await expect(confirmReservation({ id: owner.id }, body)).rejects.toMatchObject({ code: "P2034" });

    expect(spy).toHaveBeenCalledTimes(1);
    expect(await prisma.reservation.count()).toBe(1);
    expect(await prisma.notification.count()).toBe(0);
    expect(await holdKeys()).toHaveLength(1);
  });
});
