/**
 * Who may read and change reservations, and what an update may change. Authorization uses the role
 * stored in the database, so several tests sign tokens whose role claim disagrees with it.
 *
 * The global rate limiter allows 100 requests per test file: keep HTTP tests under that.
 */
import {
  ChargerStatus,
  ConnectorType,
  PowerLevel,
  Prisma,
  PrismaClient,
  ReservationStatus,
  SessionStatus,
  UserRole,
} from "@prisma/client";
import jwt from "jsonwebtoken";
import request from "supertest";
import app from "../src/app";
import { env } from "../src/config/env";
import prisma from "../src/config/prisma";
import redis from "../src/config/redis";
import { assertSafeDatabaseUrl } from "../src/config/testTargets";
import {
  cancelReservation,
  deleteReservation,
  getAllReservations,
  getReservationById,
  updateReservation,
} from "../src/modules/reservations/reservations.service";
import { withChargerLock } from "../src/utils/chargerLock";
import { createHoldKey } from "../src/utils/reservationHolds";
import { resetState } from "./support/resetState";

const HOUR = 3_600_000;
// one base per run, so equal offsets are equal instants
const BASE = Date.now() + 24 * HOUR;
const at = (hours: number) => new Date(BASE + hours * HOUR);

function bearer(userId: string, claimedRole: UserRole) {
  return `Bearer ${jwt.sign({ userId, role: claimedRole }, env.JWT_SECRET, { expiresIn: "1d" })}`;
}

async function makeUser(role: UserRole = UserRole.CUSTOMER) {
  const user = await prisma.user.create({
    data: { email: `user-${crypto.randomUUID()}@test.com`, passwordHash: "unused", role },
  });
  return { id: user.id, auth: bearer(user.id, role) };
}

async function makeCharger(status: ChargerStatus = ChargerStatus.AVAILABLE) {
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
    data: {
      stationId: station.id,
      connectorType: ConnectorType.NACS,
      powerLevel: PowerLevel.DC_FAST,
      status,
    },
  });
}

function book(
  userId: string,
  charger: { id: string; stationId: string },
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

const addSession = (
  r: { id: string; userId: string; chargerId: string; stationId: string },
  status: SessionStatus,
) =>
  prisma.chargingSession.create({
    data: {
      reservationId: r.id,
      userId: r.userId,
      chargerId: r.chargerId,
      stationId: r.stationId,
      status,
    },
  });

const rows = () => prisma.reservation.findMany({ orderBy: { id: "asc" } });
const row = (id: string) => prisma.reservation.findUniqueOrThrow({ where: { id } });
const put = (id: string, auth: string, body: object) =>
  request(app).put(`/api/reservations/${id}`).set("Authorization", auth).send(body);

/** An admin, a customer, and the customer's reservation from hour 0 to hour 1. */
async function scenario() {
  const admin = await makeUser(UserRole.ADMIN);
  const owner = await makeUser();
  const charger = await makeCharger();
  const reservation = await book(owner.id, charger, 0, 1);
  return { admin, owner, charger, reservation };
}

beforeEach(async () => {
  await resetState();
});

describe("reservation access", () => {
  /** Every read and write that someone other than the owner or an admin must not do. */
  const foreignAttempts = (r: { id: string; userId: string; chargerId: string; stationId: string }) => [
    request(app).get("/api/reservations"),
    request(app).get(`/api/reservations/${r.id}`),
    request(app).get(`/api/users/${r.userId}/reservations`),
    request(app).get(`/api/stations/${r.stationId}/reservations`),
    request(app).get(`/api/chargers/${r.chargerId}/reservations`),
    request(app).put(`/api/reservations/${r.id}`).send({ endTime: at(2) }),
    request(app).post(`/api/reservations/${r.id}/cancel`),
    request(app).delete(`/api/reservations/${r.id}`),
  ];

  async function expectAll(status: number, auth: string, attempts: request.Test[]) {
    for (const attempt of attempts) {
      expect((await attempt.set("Authorization", auth)).status).toBe(status);
    }
  }

  it("refuses another customer and changes nothing", async () => {
    const { reservation } = await scenario();
    const other = await makeUser();
    const before = await rows();

    await expectAll(403, other.auth, foreignAttempts(reservation));

    const mine = await request(app).get("/api/reservations/me").set("Authorization", other.auth);
    expect(mine.body.data).toEqual([]);
    expect(await rows()).toEqual(before);
  });

  it("refuses a demoted admin still holding an ADMIN token", async () => {
    const { reservation } = await scenario();
    const demoted = await makeUser();
    const before = await rows();

    await expectAll(403, bearer(demoted.id, UserRole.ADMIN), foreignAttempts(reservation));

    expect(await rows()).toEqual(before);
  });

  it("rejects the token of a deleted admin", async () => {
    const { reservation } = await scenario();
    const before = await rows();

    await expectAll(401, bearer(crypto.randomUUID(), UserRole.ADMIN), foreignAttempts(reservation));

    expect(await rows()).toEqual(before);
  });

  it("lets the owner read but not update their reservation", async () => {
    const { owner, reservation } = await scenario();

    for (const url of [`/api/reservations/${reservation.id}`, "/api/reservations/me"]) {
      expect((await request(app).get(url).set("Authorization", owner.auth)).status).toBe(200);
    }
    expect((await put(reservation.id, owner.auth, { endTime: at(2) })).status).toBe(403);
    expect(await row(reservation.id)).toEqual(reservation);
  });

  it("gives a promoted user with a CUSTOMER token admin access", async () => {
    const { admin, reservation } = await scenario();
    const auth = bearer(admin.id, UserRole.CUSTOMER);

    expect((await request(app).get("/api/reservations").set("Authorization", auth)).status).toBe(200);
    expect((await put(reservation.id, auth, { endTime: at(2) })).status).toBe(200);
  });

  it("enforces authorization on direct service calls", async () => {
    const { reservation } = await scenario();
    const other = { id: (await makeUser()).id };
    const before = await rows();

    const calls = [
      () => getAllReservations(other),
      () => getReservationById(other, reservation.id),
      () => updateReservation(other, reservation.id, { endTime: at(2) }),
      () => cancelReservation(other, reservation.id),
      () => deleteReservation(other, reservation.id),
    ];
    for (const call of calls) {
      await expect(call()).rejects.toMatchObject({ statusCode: 403 });
    }

    expect(await rows()).toEqual(before);
  });
});

describe("reservation updates", () => {
  it("changes only the supplied fields and derives the station from the charger", async () => {
    const { admin, owner, charger, reservation } = await scenario();
    const destination = await makeCharger();
    const unchanged = { userId: owner.id, status: ReservationStatus.CONFIRMED };

    expect((await put(reservation.id, admin.auth, { endTime: at(3) })).status).toBe(200);
    expect(await row(reservation.id)).toMatchObject({
      ...unchanged,
      startTime: at(0),
      endTime: at(3),
      chargerId: charger.id,
    });

    expect((await put(reservation.id, admin.auth, { startTime: at(2) })).status).toBe(200);
    expect(await row(reservation.id)).toMatchObject({ startTime: at(2), endTime: at(3) });

    expect((await put(reservation.id, admin.auth, { chargerId: destination.id })).status).toBe(200);
    expect(await row(reservation.id)).toMatchObject({
      ...unchanged,
      startTime: at(2),
      endTime: at(3),
      chargerId: destination.id,
      stationId: destination.stationId,
    });
    expect(await redis.exists(`lock:${destination.id}`)).toBe(0);
  });

  it("rejects protected fields, even beside a valid one", async () => {
    const { admin, reservation } = await scenario();
    const before = await rows();

    for (const field of [
      { userId: admin.id },
      { stationId: crypto.randomUUID() },
      { status: ReservationStatus.CANCELLED },
      { id: crypto.randomUUID() },
      { createdAt: at(0) },
    ]) {
      expect((await put(reservation.id, admin.auth, { endTime: at(2), ...field })).status).toBe(400);
      await expect(
        updateReservation({ id: admin.id }, reservation.id, { endTime: at(2), ...field }),
      ).rejects.toMatchObject({ statusCode: 400 });
    }

    expect(await rows()).toEqual(before);
  });

  it("rejects invalid times, judged against the stored values for partial updates", async () => {
    const { admin, reservation } = await scenario();
    const before = await rows();

    for (const body of [
      {},
      { startTime: null },
      { startTime: "tomorrow" },
      { startTime: at(1) }, // equals the stored end
      { startTime: at(2) }, // after the stored end
      { endTime: at(0) }, // equals the stored start
      { endTime: at(-1) },
      { startTime: at(5), endTime: at(4) },
      { startTime: new Date(Date.now() - HOUR) },
    ]) {
      expect((await put(reservation.id, admin.auth, body)).status).toBe(400);
    }
    await expect(
      updateReservation({ id: admin.id }, reservation.id, { startTime: new Date("x") }),
    ).rejects.toMatchObject({ statusCode: 400 });

    expect(await rows()).toEqual(before);
  });

  it("only updates confirmed reservations without a charging session", async () => {
    const { admin, owner, charger } = await scenario();
    const cancelled = await book(owner.id, charger, 2, 3, ReservationStatus.CANCELLED);
    const completed = await book(owner.id, charger, 4, 5, ReservationStatus.COMPLETED);
    const started = await book(owner.id, charger, 6, 7);
    await addSession(started, SessionStatus.ACTIVE);
    const before = await rows();

    for (const r of [cancelled, completed, started]) {
      const response = await put(r.id, admin.auth, { endTime: new Date(r.endTime.getTime() + 1) });
      expect(response.status).toBe(409);
    }
    expect((await put(crypto.randomUUID(), admin.auth, { endTime: at(9) })).status).toBe(404);

    expect(await rows()).toEqual(before);
  });

  it("requires an existing destination charger that is in service", async () => {
    const { admin, reservation } = await scenario();
    const broken = await makeCharger(ChargerStatus.OUT_OF_SERVICE);
    const before = await rows();

    const missing = await put(reservation.id, admin.auth, { chargerId: crypto.randomUUID() });
    expect(missing.status).toBe(404);
    const outOfService = await put(reservation.id, admin.auth, { chargerId: broken.id });
    expect(outOfService.status).toBe(409);

    expect(await rows()).toEqual(before);
  });

  it("rejects overlaps but ignores itself, cancelled bookings and adjacent slots", async () => {
    const { admin, owner, charger, reservation } = await scenario();
    const destination = await makeCharger();
    await book(owner.id, charger, 3, 4);
    await book(owner.id, charger, 2, 3, ReservationStatus.CANCELLED);
    await book(owner.id, destination, 0, 1);
    const before = await rows();

    expect((await put(reservation.id, admin.auth, { endTime: at(3.5) })).status).toBe(409);
    expect((await put(reservation.id, admin.auth, { chargerId: destination.id })).status).toBe(409);
    expect(await rows()).toEqual(before);

    // overlaps its own old slot and a cancelled booking, and ends where the next one starts
    const allowed = await put(reservation.id, admin.auth, { endTime: at(3) });
    expect(allowed.status).toBe(200);
  });

  it("rejects a slot with an active hold and leaves the hold in place", async () => {
    const { admin, owner, charger, reservation } = await scenario();
    const key = createHoldKey(charger.id, at(1), at(2));
    const hold = JSON.stringify({ userId: owner.id, startTime: at(1), endTime: at(2) });
    await redis.set(key, hold, { EX: 300 });

    expect((await put(reservation.id, admin.auth, { endTime: at(1.5) })).status).toBe(409);

    expect(await row(reservation.id)).toEqual(reservation);
    expect(await redis.get(key)).toBe(hold);
    expect(await redis.exists(`lock:${charger.id}`)).toBe(0);
  });

  it("refuses while the charger is locked and does not remove the other lock", async () => {
    const { admin, charger, reservation } = await scenario();
    await redis.set(`lock:${charger.id}`, "someone-else", { EX: 30 });

    expect((await put(reservation.id, admin.auth, { endTime: at(2) })).status).toBe(409);

    expect(await row(reservation.id)).toEqual(reservation);
    expect(await redis.get(`lock:${charger.id}`)).toBe("someone-else");
  });
});

describe("charger lock release", () => {
  it("removes its own lock, also when the work fails", async () => {
    const id = crypto.randomUUID();

    await withChargerLock(id, async () => {
      expect(await redis.exists(`lock:${id}`)).toBe(1);
    });
    expect(await redis.exists(`lock:${id}`)).toBe(0);

    await expect(
      withChargerLock(id, async () => {
        throw new Error("synthetic failure");
      }),
    ).rejects.toThrow("synthetic failure");
    expect(await redis.exists(`lock:${id}`)).toBe(0);
  });

  it("leaves a lock that someone else took while the work ran", async () => {
    const id = crypto.randomUUID();

    await withChargerLock(id, async () => {
      await redis.set(`lock:${id}`, "next-holder", { EX: 30 });
    });

    expect(await redis.get(`lock:${id}`)).toBe("next-holder");
  });
});

describe("state changes while an update waits for the reservation", () => {
  /**
   * Locks the row on a separate client, starts the update, and applies `change` once the update is
   * blocked on that lock, so its checks must see the new state.
   */
  async function changeWhileWaiting(
    reservationId: string,
    update: () => Promise<unknown>,
    change: (tx: Prisma.TransactionClient) => Promise<unknown>,
  ) {
    assertSafeDatabaseUrl(process.env.DATABASE_URL);
    const holder = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
    let attempt: Promise<unknown> = Promise.resolve();
    let outcome: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await holder.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${reservationId} FOR UPDATE`;
          attempt = update();
          outcome = Promise.allSettled([attempt]);

          const deadline = Date.now() + 2000;
          for (;;) {
            const [row] = await prisma.$queryRaw<{ waiting: number }[]>`
              SELECT count(*)::int AS waiting FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`;
            if (row.waiting > 0) break;
            if (Date.now() > deadline) throw new Error("The update never waited on the row");
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          await change(tx);
        },
        { timeout: 10000 },
      );
      return (await outcome!)[0];
    } finally {
      await Promise.allSettled([attempt]);
      await holder.$disconnect();
    }
  }

  it("refuses a reservation cancelled in the meantime", async () => {
    const { admin, reservation } = await scenario();

    const result = await changeWhileWaiting(
      reservation.id,
      () => updateReservation({ id: admin.id }, reservation.id, { endTime: at(2) }),
      (tx) =>
        tx.reservation.update({
          where: { id: reservation.id },
          data: { status: ReservationStatus.CANCELLED },
        }),
    );

    expect(result).toMatchObject({ status: "rejected", reason: { statusCode: 409 } });
    expect((await row(reservation.id)).endTime).toEqual(at(1));
  }, 30000);

  it("refuses an admin demoted in the meantime", async () => {
    const { admin, reservation } = await scenario();

    const result = await changeWhileWaiting(
      reservation.id,
      () => updateReservation({ id: admin.id }, reservation.id, { endTime: at(2) }),
      (tx) => tx.user.update({ where: { id: admin.id }, data: { role: UserRole.CUSTOMER } }),
    );

    expect(result).toMatchObject({ status: "rejected", reason: { statusCode: 403 } });
    expect(await row(reservation.id)).toEqual(reservation);
  }, 30000);
});

describe("cancel and delete rules are unchanged", () => {
  it("cancels for an admin, including an already cancelled reservation", async () => {
    const { admin, reservation } = await scenario();

    await cancelReservation({ id: admin.id }, reservation.id);
    await cancelReservation({ id: admin.id }, reservation.id);

    expect((await row(reservation.id)).status).toBe(ReservationStatus.CANCELLED);
  });

  it("refuses to cancel completed reservations and active sessions", async () => {
    const { owner, charger } = await scenario();
    const completed = await book(owner.id, charger, 2, 3, ReservationStatus.COMPLETED);
    const started = await book(owner.id, charger, 4, 5);
    await addSession(started, SessionStatus.ACTIVE);
    const before = await rows();

    for (const r of [completed, started]) {
      await expect(cancelReservation({ id: owner.id }, r.id)).rejects.toMatchObject({
        statusCode: 409,
      });
    }

    expect(await rows()).toEqual(before);
  });

  it("answers 404 for a missing reservation", async () => {
    const { admin } = await scenario();
    const auth = admin.auth;
    const id = crypto.randomUUID();

    for (const attempt of [
      request(app).post(`/api/reservations/${id}/cancel`),
      request(app).delete(`/api/reservations/${id}`),
    ]) {
      expect((await attempt.set("Authorization", auth)).status).toBe(404);
    }
  });
});
