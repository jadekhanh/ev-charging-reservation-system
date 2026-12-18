/**
 * Booking changes are serialized by the charger's database row, and the Redis hold is rechecked
 * under that lock. Interleavings are forced, never left to timing.
 *
 * The global rate limiter allows 100 requests per test file: keep HTTP tests under that.
 */
import { ConnectorType, PowerLevel, Prisma, ReservationStatus, UserRole } from "@prisma/client";
import jwt from "jsonwebtoken";
import { createClient } from "redis";
import request from "supertest";
import app from "../src/app";
import { env } from "../src/config/env";
import prisma from "../src/config/prisma";
import redis from "../src/config/redis";
import { assertSafeRedisUrl } from "../src/config/testTargets";
import * as notifications from "../src/modules/notifications/notifications.service";
import {
  cancelReservation,
  deleteReservation,
  updateReservation,
} from "../src/modules/reservations/reservations.service";
import { runLockingTransaction } from "../src/utils/chargerRowLock";
import { isLockTimeout } from "../src/utils/dbErrors";
import { createHoldKey } from "../src/utils/reservationHolds";
import { createLockObserver } from "./support/dbLocks";
import { resetState } from "./support/resetState";

const HOUR = 3_600_000;
const base = Date.now() + 24 * HOUR;
const at = (hours: number) => new Date(base + hours * HOUR);

const observer = createLockObserver();
// boundedRedis takes its client from withCommandOptions, which builds on this inner object, not on
// the exported wrapper: a fault injected on `redis` itself would never be reached
const commands = (redis as unknown as { _self: typeof redis })._self;

async function makeUser(role: UserRole = UserRole.CUSTOMER) {
  const user = await prisma.user.create({
    data: { email: `user-${crypto.randomUUID()}@test.com`, passwordHash: "unused", role },
  });
  const token = jwt.sign({ userId: user.id, role }, env.JWT_SECRET, { expiresIn: "1d" });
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

function book(
  userId: string,
  charger: Charger,
  from: number,
  to: number,
  status: ReservationStatus = ReservationStatus.CONFIRMED,
) {
  return prisma.reservation.create({
    data: {
      userId,
      chargerId: charger.id,
      stationId: charger.stationId,
      startTime: at(from),
      endTime: at(to),
      status,
    },
  });
}

/** A request to hold or confirm a slot. It is sent only when started. */
function booking(user: { id: string; auth: string }, charger: Charger, from = 0, to = 1) {
  const body = {
    userId: user.id,
    stationId: charger.stationId,
    chargerId: charger.id,
    startTime: at(from),
    endTime: at(to),
  };
  const send = (path: "hold" | "confirm") =>
    request(app)
      .post(`/api/reservations/${path}`)
      .set("Authorization", user.auth)
      .send(body)
      .then((response) => response);
  return {
    key: createHoldKey(charger.id, at(from), at(to)),
    hold: () => send("hold"),
    confirm: () => send("confirm"),
  };
}

async function held() {
  const owner = await makeUser();
  const charger = await makeCharger();
  const slot = booking(owner, charger);
  expect((await slot.hold()).status).toBe(201);
  return { owner, charger, slot, value: (await redis.get(slot.key))! };
}

/** Starts the attempts while the lock is held, runs `meanwhile`, releases, returns the results. */
async function whileLocked<T>(
  lock: Awaited<ReturnType<typeof observer.hold>>,
  start: () => Promise<T>[],
  meanwhile: () => Promise<unknown> = async () => undefined,
  blocked?: number,
) {
  const attempts = start();
  const settled = Promise.allSettled(attempts);
  try {
    await observer.waitForBlocked(blocked ?? attempts.length);
    await meanwhile();
  } finally {
    await lock.release();
    await settled;
  }
  return Promise.all(attempts);
}

const holdKeys = () => redis.keys("hold:*");
const count = () => prisma.reservation.count();

beforeEach(async () => {
  await resetState();
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  await observer.close();
});

describe("state rechecked under the charger lock", () => {
  it("refuses a hold that expired while the confirm waited", async () => {
    const { charger, slot } = await held();
    const lock = await observer.holdChargers(charger.id);

    const [response] = await whileLocked(lock, () => [slot.confirm()], () => redis.del(slot.key));

    expect(response.status).toBe(409);
    expect(await count()).toBe(0);
  });

  it("refuses a replaced hold and leaves the replacement", async () => {
    const { charger, slot, value } = await held();
    const replacement = JSON.stringify({ ...JSON.parse(value), holdId: crypto.randomUUID() });
    const lock = await observer.holdChargers(charger.id);

    const [response] = await whileLocked(
      lock,
      () => [slot.confirm()],
      () => redis.set(slot.key, replacement, { EX: 100 }),
    );

    expect(response.status).toBe(409);
    expect(await count()).toBe(0);
    expect(await redis.get(slot.key)).toBe(replacement);
  });

  it("does not let an expiring hold be replaced once the confirm has checked it", async () => {
    const { charger, slot } = await held();
    const rival = booking(await makeUser(), charger);
    const lock = await observer.holdReservationWrites();
    const confirm = slot.confirm(); // checks the hold, then waits to insert
    let other: ReturnType<typeof rival.hold> | undefined;
    try {
      await observer.waitForBlocked(1);
      await redis.del(slot.key);
      other = rival.hold(); // waits for the charger row
      await observer.waitForBlocked(2);
    } finally {
      await lock.release();
      await Promise.allSettled([confirm, other]);
    }

    expect((await confirm).status).toBe(201);
    expect((await other!).status).toBe(409);
    expect(await count()).toBe(1);
    expect(await holdKeys()).toEqual([]);
  });

  it("gives one of two queued overlapping holds the slot", async () => {
    const charger = await makeCharger();
    const first = booking(await makeUser(), charger, 0, 2);
    const second = booking(await makeUser(), charger, 1, 3);
    const lock = await observer.holdChargers(charger.id);

    const responses = await whileLocked(lock, () => [first.hold(), second.hold()]);

    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await holdKeys()).toHaveLength(1);
  });
});

describe("charger lock order", () => {
  async function twoChargers() {
    const chargers = [await makeCharger(), await makeCharger()];
    return chargers.sort((a, b) => (a.id < b.id ? -1 : 1));
  }

  it.each([
    ["towards the lower id", 1, 0],
    ["towards the higher id", 0, 1],
  ])("locks the lower id first when moving %s", async (_label, from, to) => {
    const chargers = await twoChargers();
    const admin = await makeUser(UserRole.ADMIN);
    const reservation = await book(admin.id, chargers[from], 0, 1);
    const lock = await observer.holdChargers(chargers[0].id);
    const update = updateReservation({ id: admin.id }, reservation.id, {
      chargerId: chargers[to].id,
    });
    const settled = Promise.allSettled([update]);
    let higherWasFree = false;
    try {
      await observer.waitForBlocked(1);
    } finally {
      await lock.release(async (tx) => {
        // NOWAIT fails at once if the update had taken the higher id first
        await tx.$queryRaw`SELECT id FROM "Charger" WHERE id = ${chargers[1].id} FOR NO KEY UPDATE NOWAIT`;
        higherWasFree = true;
      });
      await settled;
    }

    expect(higherWasFree).toBe(true);
    expect((await update).chargerId).toBe(chargers[to].id);
  });

  it("completes opposite moves between two chargers", async () => {
    const [low, high] = await twoChargers();
    const admin = await makeUser(UserRole.ADMIN);
    const first = await book(admin.id, low, 0, 1);
    const second = await book(admin.id, high, 2, 3);
    const lock = await observer.holdChargers(low.id, high.id);

    const moved = await whileLocked(lock, () => [
      updateReservation({ id: admin.id }, first.id, { chargerId: high.id }),
      updateReservation({ id: admin.id }, second.id, { chargerId: low.id }),
    ]);

    expect(moved.map((r) => r.chargerId)).toEqual([high.id, low.id]);
  });

  it("refuses an update whose reservation changed charger while it waited", async () => {
    const [low, high] = await twoChargers();
    const admin = await makeUser(UserRole.ADMIN);
    const reservation = await book(admin.id, low, 0, 1);
    const lock = await observer.holdChargers(low.id);
    const update = updateReservation({ id: admin.id }, reservation.id, { endTime: at(2) });
    const settled = Promise.allSettled([update]);
    try {
      await observer.waitForBlocked(1);
    } finally {
      await lock.release((tx) =>
        tx.reservation.update({ where: { id: reservation.id }, data: { chargerId: high.id } }),
      );
      await settled;
    }

    await expect(update).rejects.toMatchObject({ statusCode: 409 });
    expect(await prisma.reservation.findUnique({ where: { id: reservation.id } })).toMatchObject({
      chargerId: high.id,
      endTime: at(1),
    });
  });

  it("makes an update wait for a confirm and then see it", async () => {
    const { owner, charger, slot } = await held();
    const admin = await makeUser(UserRole.ADMIN);
    const later = await book(owner.id, charger, 4, 5);
    const lock = await observer.holdReservationWrites();
    const confirm = slot.confirm();
    let update: Promise<unknown> = Promise.resolve();
    let settled: Promise<unknown> = Promise.resolve();
    try {
      await observer.waitForBlocked(1);
      update = updateReservation({ id: admin.id }, later.id, { startTime: at(0.5) });
      settled = Promise.allSettled([update]);
      await observer.waitForBlocked(2);
    } finally {
      await lock.release();
      await Promise.allSettled([confirm, settled]);
    }

    expect((await confirm).status).toBe(201);
    await expect(update).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe("cancel and delete need no charger lock", () => {
  it.each([
    ["cancelled", cancelReservation, 409],
    ["deleted", deleteReservation, 404],
  ])("lets a waiting update see the reservation was %s", async (_label, change, statusCode) => {
    const admin = await makeUser(UserRole.ADMIN);
    const charger = await makeCharger();
    const reservation = await book(admin.id, charger, 0, 1);
    const lock = await observer.holdChargers(charger.id);
    const update = updateReservation({ id: admin.id }, reservation.id, { endTime: at(2) });
    const settled = Promise.allSettled([update]);
    try {
      await observer.waitForBlocked(1);
      await change({ id: admin.id }, reservation.id); // completes while the charger stays locked
    } finally {
      await lock.release();
      await settled;
    }

    await expect(update).rejects.toMatchObject({ statusCode });
  });
});

describe("lock timeouts", () => {
  /** The 409 mapping depends on this shape. */
  it("reaches the application as a failed raw query with SQLSTATE 55P03", async () => {
    const charger = await makeCharger();
    const lock = await observer.holdChargers(charger.id);
    let error: unknown;
    try {
      error = await runLockingTransaction(
        (tx) => tx.$queryRaw`SELECT id FROM "Charger" WHERE id = ${charger.id} FOR NO KEY UPDATE`,
      ).catch((caught: unknown) => caught);
    } finally {
      await lock.release();
    }

    expect(error).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect(error).toMatchObject({ code: "P2010", meta: { code: "55P03" } });
    expect(isLockTimeout(error)).toBe(true);
  }, 15_000);

  it("answers 409 when the charger stays locked", async () => {
    const charger = await makeCharger();
    const slot = booking(await makeUser(), charger);
    const lock = await observer.holdChargers(charger.id);
    let response;
    try {
      response = await slot.hold();
    } finally {
      await lock.release();
    }

    expect(response.status).toBe(409);
    expect(response.body.message).toBe("This charger is currently being checked");
    expect(await holdKeys()).toEqual([]);
  }, 15_000);

  it("does not call another lock timeout charger contention", async () => {
    const admin = await makeUser(UserRole.ADMIN);
    const reservation = await book(admin.id, await makeCharger(), 0, 1);
    const lock = await observer.hold(
      (tx) => tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${reservation.id} FOR UPDATE`,
    );
    let response;
    try {
      response = await request(app)
        .post(`/api/reservations/${reservation.id}/cancel`)
        .set("Authorization", admin.auth);
    } finally {
      await lock.release();
    }

    expect(response.status).toBe(500);
  }, 15_000);
});

describe("one overlap rule", () => {
  it.each([
    [ReservationStatus.CONFIRMED, 409],
    [ReservationStatus.COMPLETED, 409],
    [ReservationStatus.CANCELLED, 201],
  ])("answers a hold over a %s reservation with %i", async (status, expected) => {
    const owner = await makeUser();
    const charger = await makeCharger();
    await book(owner.id, charger, 0, 1, status);

    expect((await booking(owner, charger).hold()).status).toBe(expected);
  });
});

describe("Redis failures", () => {
  async function freeSlot() {
    return booking(await makeUser(), await makeCharger());
  }

  it.each([
    ["rejects", () => Promise.reject(new Error("synthetic"))],
    ["stalls", () => new Promise<never>(() => undefined)],
  ])("answers 503 and stores nothing when a read %s", async (_label, reply) => {
    const slot = await freeSlot();
    const fault = jest.spyOn(commands, "keys").mockImplementation(reply as never);

    expect((await slot.hold()).status).toBe(503);

    expect(fault).toHaveBeenCalledTimes(1);
    jest.restoreAllMocks();
    expect(await holdKeys()).toEqual([]);
  });

  it("removes a hold whose SET runs after the request stopped waiting", async () => {
    const slot = await freeSlot();
    assertSafeRedisUrl(env.REDIS_URL);
    const other = createClient({ url: env.REDIS_URL });
    other.on("error", () => undefined);
    await other.connect();
    /** How many times the server has executed a command. */
    const calls = async (command: string) => {
      const stats = String(await other.sendCommand(["INFO", "commandstats"]));
      return Number(new RegExp(`cmdstat_${command}:calls=(\\d+)`).exec(stats)?.[1] ?? 0);
    };
    try {
      await other.sendCommand(["CONFIG", "RESETSTAT"]);
      // writes from every client, scripts included, wait until the pause is lifted
      await other.sendCommand(["CLIENT", "PAUSE", "12000", "WRITE"]);

      expect((await slot.hold()).status).toBe(503);
      // the request has given up and the server has not run the SET yet
      expect(await other.exists(slot.key)).toBe(0);
      expect(await calls("set")).toBe(0);

      await other.sendCommand(["CLIENT", "UNPAUSE"]);
      await redis.ping(); // answered after everything queued before it on this connection

      expect(await calls("set")).toBe(1); // it did run, late
      expect(await calls("del")).toBe(1); // and the cleanup found its key and removed it
      expect(await holdKeys()).toEqual([]);
    } finally {
      await other.sendCommand(["CLIENT", "UNPAUSE"]);
      await other.close();
    }
  }, 15_000);

  it.each([
    ["removes its own hold", false],
    ["never removes a replacement", true],
  ])("after a SET with no reply, %s", async (_label, replaced) => {
    const slot = await freeSlot();
    const set = redis.set.bind(redis);
    jest.spyOn(commands, "set").mockImplementation((async (key: string, value: string) => {
      await set(key, replaced ? "replacement" : value, { EX: 100 });
      return new Promise(() => undefined);
    }) as never);

    expect((await slot.hold()).status).toBe(503);

    expect(await redis.get(slot.key)).toBe(replaced ? "replacement" : null);
  });
});

describe("failures after the commit", () => {
  it("still answers 201 when the hold cannot be removed", async () => {
    const { slot } = await held();
    const cleanup = jest.spyOn(commands, "eval").mockRejectedValue(new Error("synthetic"));
    const transaction = jest.spyOn(prisma, "$transaction");

    expect((await slot.confirm()).status).toBe(201);

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(await count()).toBe(1);
    expect(await prisma.notification.count()).toBe(2);
    expect(await holdKeys()).toHaveLength(1); // expires on its own
  });

  it("still answers 201 when the notification fails", async () => {
    const { slot } = await held();
    const notify = jest
      .spyOn(notifications, "notifyReservationConfirmed")
      .mockRejectedValue(new Error("synthetic"));
    const transaction = jest.spyOn(prisma, "$transaction");

    expect((await slot.confirm()).status).toBe(201);

    expect(notify).toHaveBeenCalledTimes(1);
    expect(transaction).toHaveBeenCalledTimes(1);

    expect(await count()).toBe(1);
    expect(await holdKeys()).toEqual([]);
  });
});
