/**
 * Only the user who created a hold may confirm it, and a refused attempt changes nothing: not the
 * database, not the stored hold, not its remaining lifetime.
 *
 * The global rate limiter allows 100 requests per test file: keep HTTP tests under that.
 */
import { ConnectorType, PowerLevel, ReservationStatus, UserRole } from "@prisma/client";
import jwt from "jsonwebtoken";
import request from "supertest";
import app from "../src/app";
import { env } from "../src/config/env";
import prisma from "../src/config/prisma";
import redis from "../src/config/redis";
import {
  confirmReservation,
  createReservationHold,
} from "../src/modules/reservations/reservations.service";
import { compareAndDelete } from "../src/utils/compareAndDelete";
import { createHoldKey } from "../src/utils/reservationHolds";
import { resetState } from "./support/resetState";

const HOUR = 3_600_000;
const startTime = new Date(Date.now() + 24 * HOUR);
const endTime = new Date(startTime.getTime() + HOUR);
/** Shorter than a new hold's 300s, so a reset or extension would show. */
const SHORT_TTL_SECONDS = 100;

function bearer(userId: string, role: UserRole) {
  return `Bearer ${jwt.sign({ userId, role }, env.JWT_SECRET, { expiresIn: "1d" })}`;
}

async function makeUser(role: UserRole = UserRole.CUSTOMER) {
  const user = await prisma.user.create({
    data: { email: `user-${crypto.randomUUID()}@test.com`, passwordHash: "unused", role },
  });
  return { id: user.id, auth: bearer(user.id, role) };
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

const post = (path: "hold" | "confirm", auth: string, body: object) =>
  request(app).post(`/api/reservations/${path}`).set("Authorization", auth).send(body);
const reservationCount = () => prisma.reservation.count();
const holdKeys = () => redis.keys("hold:*");

/** An owner with a hold created through the API. */
async function held() {
  const owner = await makeUser();
  const charger = await makeCharger();
  const body = {
    userId: owner.id,
    stationId: charger.stationId,
    chargerId: charger.id,
    startTime,
    endTime,
  };
  const response = await post("hold", owner.auth, body);
  expect(response.status).toBe(201);
  const key = createHoldKey(charger.id, startTime, endTime);
  await redis.expire(key, SHORT_TTL_SECONDS);
  return { owner, charger, body, key, value: (await redis.get(key))!, response };
}

async function expectUntouched(key: string, value: string) {
  expect(await redis.get(key)).toBe(value);
  const ttl = await redis.pTTL(key);
  expect(ttl).toBeGreaterThan(0);
  expect(ttl).toBeLessThanOrEqual(SHORT_TTL_SECONDS * 1000);
  expect(await reservationCount()).toBe(0);
}

beforeEach(async () => {
  await resetState();
});

describe("confirming a hold", () => {
  it("lets the owner confirm it, using the stored values", async () => {
    const { owner, body, key, value, response } = await held();
    expect(response.body.data).toEqual({
      holdKey: key,
      expiresInSeconds: 300,
      userId: owner.id,
      stationId: body.stationId,
      chargerId: body.chargerId,
      startTime: startTime.toISOString(),
      endTime: endTime.toISOString(),
    });
    expect(JSON.parse(value).holdId).toEqual(expect.any(String));

    const confirmed = await post("confirm", owner.auth, body);

    expect(confirmed.status).toBe(201);
    const stored = await prisma.reservation.findUniqueOrThrow({
      where: { id: confirmed.body.data.id },
    });
    expect(stored).toMatchObject({ ...body, status: ReservationStatus.CONFIRMED });
    expect(await redis.exists(key)).toBe(0);
  });

  it("lets an admin confirm their own hold", async () => {
    const admin = await makeUser(UserRole.ADMIN);
    const charger = await makeCharger();
    const data = { stationId: charger.stationId, chargerId: charger.id, startTime, endTime };

    await createReservationHold({ id: admin.id }, data);
    const reservation = await confirmReservation({ id: admin.id }, data);

    expect(reservation.userId).toBe(admin.id);
  });

  it("refuses other users, admins included, and leaves the hold to its owner", async () => {
    const { owner, body, key, value } = await held();
    const other = await makeUser();
    const admin = await makeUser(UserRole.ADMIN);

    for (const intruder of [other, admin]) {
      for (const userId of [intruder.id, owner.id]) {
        const response = await post("confirm", intruder.auth, { ...body, userId });
        expect(response.status).toBe(403);
      }
      await expect(
        confirmReservation({ id: intruder.id }, { ...body, userId: undefined }),
      ).rejects.toMatchObject({ statusCode: 403 });
    }

    await expectUntouched(key, value);
    expect((await post("confirm", owner.auth, body)).status).toBe(201);
  });

  it("refuses values that conflict with the stored hold", async () => {
    const { owner, body, key, value } = await held();
    const other = await makeUser();
    const elsewhere = await makeCharger();

    for (const conflict of [{ userId: other.id }, { stationId: elsewhere.stationId }]) {
      expect((await post("confirm", owner.auth, { ...body, ...conflict })).status).toBe(409);
    }
    // a different charger or time finds no hold at all
    for (const conflict of [{ chargerId: elsewhere.id }, { endTime: new Date(+endTime + 1) }]) {
      expect((await post("confirm", owner.auth, { ...body, ...conflict })).status).toBe(409);
    }

    await expectUntouched(key, value);
  });

  it("refuses a charger that has moved to another station since the hold", async () => {
    const { owner, charger, body, key, value } = await held();
    const elsewhere = await makeCharger();
    await prisma.charger.update({
      where: { id: charger.id },
      data: { stationId: elsewhere.stationId },
    });

    expect((await post("confirm", owner.auth, body)).status).toBe(409);

    await expectUntouched(key, value);
  });

  it("keeps the hold when the slot has been reserved meanwhile", async () => {
    const { owner, body, key, value } = await held();
    const other = await makeUser();
    await prisma.reservation.create({ data: { ...body, userId: other.id } });

    expect((await post("confirm", owner.auth, body)).status).toBe(409);

    expect(await redis.get(key)).toBe(value);
    expect(await redis.pTTL(key)).toBeLessThanOrEqual(SHORT_TTL_SECONDS * 1000);
    expect(await reservationCount()).toBe(1);
  });

  it("keeps the hold when the database fails the insert", async () => {
    const { owner, body, key, value } = await held();
    // a real database error, raised only on the disposable test database
    await prisma.$executeRawUnsafe(
      "CREATE FUNCTION test_fail_insert() RETURNS trigger LANGUAGE plpgsql AS " +
        "$$ BEGIN RAISE EXCEPTION 'synthetic insert failure'; END $$",
    );
    try {
      await prisma.$executeRawUnsafe(
        'CREATE TRIGGER test_fail_insert BEFORE INSERT ON "Reservation" ' +
          "FOR EACH ROW EXECUTE FUNCTION test_fail_insert()",
      );

      expect((await post("confirm", owner.auth, body)).status).toBe(500);

      await expectUntouched(key, value);
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS test_fail_insert ON "Reservation"');
      await prisma.$executeRawUnsafe("DROP FUNCTION IF EXISTS test_fail_insert()");
    }

    expect((await post("confirm", owner.auth, body)).status).toBe(201);
  });

  it("refuses an expired hold", async () => {
    const { owner, body, key } = await held();
    await redis.pExpire(key, 20);
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect((await post("confirm", owner.auth, body)).status).toBe(409);

    expect(await reservationCount()).toBe(0);
  });

  it("refuses malformed stored data without touching it", async () => {
    const { owner, body, key, value } = await held();
    const good = JSON.parse(value);
    const bad = [
      "not json",
      "null",
      "{}",
      JSON.stringify({ ...good, userId: undefined }),
      JSON.stringify({ ...good, startTime: "soon" }),
      JSON.stringify({ ...good, chargerId: crypto.randomUUID() }),
    ];

    for (const stored of bad) {
      await redis.set(key, stored, { EX: SHORT_TTL_SECONDS });
      const response = await post("confirm", owner.auth, body);
      expect(response.status).toBe(409);
      expect(response.body.message).toBe("Reservation hold is invalid");
      await expectUntouched(key, stored);
    }
  });

  it("requires the actor to exist", async () => {
    const { body, key, value } = await held();
    const ghost = crypto.randomUUID();

    const response = await post("confirm", bearer(ghost, UserRole.ADMIN), body);
    expect(response.status).toBe(401);
    await expect(confirmReservation({ id: ghost }, body)).rejects.toMatchObject({
      statusCode: 401,
    });

    await expectUntouched(key, value);
  });
});

describe("creating a hold", () => {
  it("refuses bad input without storing anything", async () => {
    const owner = await makeUser();
    const other = await makeUser();
    const charger = await makeCharger();
    const elsewhere = await makeCharger();
    const body = {
      userId: owner.id,
      stationId: charger.stationId,
      chargerId: charger.id,
      startTime,
      endTime,
    };

    for (const [change, status] of [
      [{ stationId: elsewhere.stationId }, 409],
      [{ chargerId: crypto.randomUUID() }, 404],
      [{ userId: other.id }, 409],
      [{ endTime: startTime }, 400],
      [{ startTime: endTime, endTime: startTime }, 400],
    ] as const) {
      expect((await post("hold", owner.auth, { ...body, ...change })).status).toBe(status);
    }
    await expect(
      createReservationHold({ id: owner.id }, { ...body, endTime: new Date("x") }),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(createReservationHold({ id: crypto.randomUUID() }, body)).rejects.toMatchObject({
      statusCode: 401,
    });

    expect(await holdKeys()).toEqual([]);
    expect(await reservationCount()).toBe(0);
  });
});

describe("hold identity", () => {
  it("does not delete a replacement hold with the same booking details", async () => {
    const { owner, body, key, value } = await held();
    await redis.del(key);
    await createReservationHold({ id: owner.id }, body);
    const replacement = (await redis.get(key))!;

    await compareAndDelete(key, value);

    const { holdId: oldId, ...oldDetails } = JSON.parse(value);
    const { holdId: newId, ...newDetails } = JSON.parse(replacement);
    expect(newDetails).toEqual(oldDetails);
    expect(newId).not.toBe(oldId);
    expect(await redis.get(key)).toBe(replacement);
  });
});
