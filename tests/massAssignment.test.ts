/**
 * Fields a route's schema does not declare must never reach the database. Each attempt mixes
 * legitimate fields with injected ones; the injected payloads are valid Prisma input for that
 * operation, so they would be written if they got through.
 */
import {
  BillingType,
  ConnectorType,
  PaymentStatus,
  PowerLevel,
  ReservationStatus,
  SessionStatus,
  UserRole,
} from "@prisma/client";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import request from "supertest";
import app from "../src/app";
import { env } from "../src/config/env";
import prisma from "../src/config/prisma";
import { resetState } from "./support/resetState";

const OLD_DATE = "2000-01-01T00:00:00.000Z";

const inputStation = {
  name: "Plushies Station",
  address: "246 Plushies Road",
  city: "Cutie City",
  state: "MA",
  zipCode: "12345",
  latitude: 42.3601,
  longitude: -71.0589,
};

const inputCharger = {
  connectorType: ConnectorType.NACS,
  powerLevel: PowerLevel.DC_FAST,
};

function createTestToken(userId: string, role: UserRole) {
  return jwt.sign({ userId, role }, env.JWT_SECRET, { expiresIn: "1d" });
}

async function createUser(role: UserRole = UserRole.CUSTOMER, password = "synthetic-password") {
  const user = await prisma.user.create({
    data: {
      email: `user-${crypto.randomUUID()}@test.com`,
      passwordHash: await bcrypt.hash(password, 4),
      role,
    },
  });
  return { user, password, auth: `Bearer ${createTestToken(user.id, role)}` };
}

async function createCharger() {
  const station = await prisma.station.create({ data: inputStation });
  const charger = await prisma.charger.create({
    data: { ...inputCharger, stationId: station.id },
  });
  return { station, charger };
}

/** A time slot `hoursAhead` from now, one hour long. */
function slot(hoursAhead: number) {
  const startTime = new Date(Date.now() + hoursAhead * 3_600_000);
  return { startTime, endTime: new Date(startTime.getTime() + 3_600_000) };
}

const userRow = (id: string) => prisma.user.findUniqueOrThrow({ where: { id } });

describe("Mass assignment protection", () => {
  beforeEach(async () => {
    await resetState();
  });

  it("confirms a reservation without the injected id, date, status or charging session", async () => {
    const { user, auth } = await createUser();
    const { station, charger } = await createCharger();
    const { startTime, endTime } = slot(24);
    const booking = {
      userId: user.id,
      stationId: station.id,
      chargerId: charger.id,
      startTime,
      endTime,
    };
    const injected = {
      id: crypto.randomUUID(),
      createdAt: OLD_DATE,
      status: ReservationStatus.COMPLETED,
      chargingSession: {
        create: {
          userId: user.id,
          chargerId: charger.id,
          stationId: station.id,
          status: SessionStatus.COMPLETED,
        },
      },
    };

    const hold = await request(app)
      .post("/api/reservations/hold")
      .set("Authorization", auth)
      .send({ ...booking, ...injected });
    expect(hold.status).toBe(201);
    expect(hold.body.data.chargingSession).toBeUndefined();

    const response = await request(app)
      .post("/api/reservations/confirm")
      .set("Authorization", auth)
      .send({ ...booking, ...injected });

    expect(response.status).toBe(201);
    const rows = await prisma.reservation.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ ...booking, status: ReservationStatus.CONFIRMED });
    expect(rows[0].id).not.toBe(injected.id);
    expect(rows[0].createdAt.toISOString()).not.toBe(OLD_DATE);
    expect(await prisma.chargingSession.count()).toBe(0);
  });

  it("never changes protected reservation fields, session or payment", async () => {
    const { user, auth } = await createUser();
    const { station, charger } = await createCharger();
    const ids = { userId: user.id, stationId: station.id, chargerId: charger.id };
    const reservation = await prisma.reservation.create({
      data: { ...ids, ...slot(24), status: ReservationStatus.CONFIRMED },
    });
    const session = await prisma.chargingSession.create({
      data: {
        ...ids,
        reservationId: reservation.id,
        status: SessionStatus.COMPLETED,
        kwhDelivered: 10,
      },
    });
    const payment = await prisma.payment.create({
      data: {
        sessionId: session.id,
        userId: user.id,
        reservationId: reservation.id,
        amountCents: 500,
        status: PaymentStatus.PAID,
      },
    });
    const { startTime, endTime } = slot(48);
    const admin = await createUser(UserRole.ADMIN);
    const injected = {
      status: ReservationStatus.COMPLETED,
      createdAt: OLD_DATE,
      chargingSession: { update: { kwhDelivered: 0 } },
      payments: {
        updateMany: {
          where: {},
          data: { amountCents: 1, status: PaymentStatus.REFUNDED },
        },
      },
    };
    const put = (token: string, body: object) =>
      request(app).put(`/api/reservations/${reservation.id}`).set("Authorization", token).send(body);

    expect((await put(auth, { startTime, endTime })).status).toBe(403);
    expect((await put(admin.auth, { startTime, endTime, ...injected })).status).toBe(400);
    // a reservation with a charging session cannot be moved at all
    expect((await put(admin.auth, { startTime, endTime })).status).toBe(409);

    expect(await prisma.reservation.findUnique({ where: { id: reservation.id } })).toEqual(
      reservation,
    );
    expect(await prisma.chargingSession.findUnique({ where: { id: session.id } })).toEqual(session);
    expect(await prisma.payment.findUnique({ where: { id: payment.id } })).toEqual(payment);
  });

  it("changes a user's own email without accepting a passwordHash", async () => {
    const { user, password, auth } = await createUser();
    const newEmail = `new-${crypto.randomUUID()}@test.com`;

    const response = await request(app)
      .put(`/api/users/${user.id}`)
      .set("Authorization", auth)
      .send({
        email: newEmail,
        currentPassword: password,
        passwordHash: await bcrypt.hash("attacker-password", 4),
        createdAt: OLD_DATE,
      });

    expect(response.status).toBe(200);
    const stored = await userRow(user.id);
    expect(stored.email).toBe(newEmail);
    expect(stored.passwordHash).toBe(user.passwordHash);
    expect(stored.createdAt).toEqual(user.createdAt);
    const login = await request(app).post("/api/auth/login").send({ email: newEmail, password });
    expect(login.status).toBe(200);
  });

  it("does not let another user's passwordHash be overwritten", async () => {
    const attacker = await createUser();
    const victim = await createUser();

    const response = await request(app)
      .put(`/api/users/${victim.user.id}`)
      .set("Authorization", attacker.auth)
      .send({
        email: victim.user.email,
        passwordHash: await bcrypt.hash("attacker-password", 4),
      });

    expect(response.status).toBe(403);
    expect(await userRow(victim.user.id)).toEqual(victim.user);
  });

  it("lets an admin update another user without accepting a passwordHash", async () => {
    const admin = await createUser(UserRole.ADMIN);
    const target = await createUser();
    const newEmail = `new-${crypto.randomUUID()}@test.com`;

    const response = await request(app)
      .put(`/api/users/${target.user.id}`)
      .set("Authorization", admin.auth)
      .send({ email: newEmail, passwordHash: await bcrypt.hash("attacker-password", 4) });

    expect(response.status).toBe(200);
    const stored = await userRow(target.user.id);
    expect(stored.email).toBe(newEmail);
    expect(stored.passwordHash).toBe(target.user.passwordHash);
  });

  it("creates and updates a station without injected ids, dates or chargers", async () => {
    const { auth } = await createUser(UserRole.ADMIN);
    const injected = {
      id: crypto.randomUUID(),
      createdAt: OLD_DATE,
      chargers: { create: [inputCharger] },
    };

    const created = await request(app)
      .post("/api/stations")
      .set("Authorization", auth)
      .send({ ...inputStation, ...injected });

    expect(created.status).toBe(201);
    const stationId = created.body.data.id;
    expect(stationId).not.toBe(injected.id);
    const before = await prisma.station.findUniqueOrThrow({ where: { id: stationId } });
    expect(before.createdAt.toISOString()).not.toBe(OLD_DATE);

    const updated = await request(app)
      .put(`/api/stations/${stationId}`)
      .set("Authorization", auth)
      .send({ name: "Renamed Station", ...injected });

    expect(updated.status).toBe(200);
    const stored = await prisma.station.findUniqueOrThrow({ where: { id: stationId } });
    expect(stored.name).toBe("Renamed Station");
    expect(stored.createdAt).toEqual(before.createdAt);
    expect(await prisma.charger.count()).toBe(0);
  });

  it("creates and updates a charger without injected ids or reservations", async () => {
    const { user, auth } = await createUser(UserRole.ADMIN);
    const station = await prisma.station.create({ data: inputStation });
    const injected = {
      id: crypto.randomUUID(),
      createdAt: OLD_DATE,
      reservations: { create: [{ userId: user.id, stationId: station.id, ...slot(24) }] },
    };

    const created = await request(app)
      .post("/api/chargers")
      .set("Authorization", auth)
      .send({ ...inputCharger, stationId: station.id, ...injected });

    expect(created.status).toBe(201);
    const chargerId = created.body.data.id;
    expect(chargerId).not.toBe(injected.id);

    const updated = await request(app)
      .put(`/api/chargers/${chargerId}`)
      .set("Authorization", auth)
      .send({ status: "OUT_OF_SERVICE", ...injected });

    expect(updated.status).toBe(200);
    const stored = await prisma.charger.findUniqueOrThrow({ where: { id: chargerId } });
    expect(stored.status).toBe("OUT_OF_SERVICE");
    expect(stored.createdAt.toISOString()).not.toBe(OLD_DATE);
    expect(await prisma.reservation.count()).toBe(0);
  });

  it("creates and updates a pricing rule without injected ids or stations", async () => {
    const { auth } = await createUser(UserRole.ADMIN);
    const injected = {
      id: crypto.randomUUID(),
      createdAt: OLD_DATE,
      station: { create: inputStation },
    };

    const created = await request(app)
      .post("/api/billing/pricing")
      .set("Authorization", auth)
      .send({ billingType: BillingType.FLAT, rateCents: 100, ...injected });

    expect(created.status).toBe(201);
    const ruleId = created.body.data.id;
    expect(ruleId).not.toBe(injected.id);

    const updated = await request(app)
      .put(`/api/billing/pricing/${ruleId}`)
      .set("Authorization", auth)
      .send({ rateCents: 250, ...injected });

    expect(updated.status).toBe(200);
    const stored = await prisma.pricingRule.findUniqueOrThrow({ where: { id: ruleId } });
    expect(stored).toMatchObject({ rateCents: 250, stationId: null });
    expect(stored.createdAt.toISOString()).not.toBe(OLD_DATE);
    expect(await prisma.station.count()).toBe(0);
  });
});
