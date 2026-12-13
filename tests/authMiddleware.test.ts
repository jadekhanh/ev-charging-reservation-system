/**
 * The token's role claim is never the authority: every router acts on the stored role.
 *
 * The global rate limiter allows 100 requests per test file: keep HTTP tests under that.
 */
import {
  ConnectorType,
  NotificationType,
  PowerLevel,
  UserRole,
} from "@prisma/client";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import request from "supertest";
import app from "../src/app";
import { env } from "../src/config/env";
import prisma from "../src/config/prisma";
import { resetState } from "./support/resetState";

function bearer(userId: string, claimedRole: UserRole) {
  return `Bearer ${jwt.sign({ userId, role: claimedRole }, env.JWT_SECRET, { expiresIn: "1d" })}`;
}

const makeUser = (role: UserRole = UserRole.CUSTOMER) =>
  prisma.user.create({
    data: { email: `user-${crypto.randomUUID()}@test.com`, passwordHash: "unused", role },
  });

/** A customer with a reservation, session, payment and notification. */
async function ownedRecords() {
  const owner = await makeUser();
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
  const charger = await prisma.charger.create({
    data: { stationId: station.id, connectorType: ConnectorType.NACS, powerLevel: PowerLevel.DC_FAST },
  });
  const ids = { userId: owner.id, stationId: station.id, chargerId: charger.id };
  const reservation = await prisma.reservation.create({
    data: {
      ...ids,
      startTime: new Date(Date.now() + 3_600_000),
      endTime: new Date(Date.now() + 7_200_000),
    },
  });
  const session = await prisma.chargingSession.create({
    data: { ...ids, reservationId: reservation.id },
  });
  const payment = await prisma.payment.create({
    data: {
      sessionId: session.id,
      userId: owner.id,
      reservationId: reservation.id,
      amountCents: 500,
    },
  });
  const notification = await prisma.notification.create({
    data: {
      userId: owner.id,
      type: NotificationType.RESERVATION_CONFIRMED,
      title: "synthetic",
      body: "synthetic",
    },
  });
  return { station, charger, reservation, session, payment, notification };
}

type Descriptor = { method: "get" | "post" | "patch" | "delete"; url: string };

const get = (url: string): Descriptor => ({ method: "get", url });

/**
 * One admin-only or other-people's request per router. Descriptors, not requests: Supertest opens
 * a server as soon as a request is built, and only sending it closes the server again.
 */
function privileged(r: Awaited<ReturnType<typeof ownedRecords>>): Descriptor[] {
  return [
    get(`/api/stations/${r.station.id}`),
    { method: "delete", url: `/api/chargers/${r.charger.id}` },
    get("/api/users"),
    get(`/api/reservations/${r.reservation.id}`),
    get("/api/sessions"),
    get(`/api/sessions/${r.session.id}`),
    { method: "post", url: `/api/sessions/${r.session.id}/abort` },
    get("/api/billing/payments"),
    get(`/api/billing/payments/${r.payment.id}`),
    get("/api/notifications"),
    get(`/api/notifications/${r.notification.id}`),
    { method: "patch", url: `/api/notifications/${r.notification.id}/read` },
  ];
}

const snapshot = async () => ({
  chargers: await prisma.charger.findMany(),
  sessions: await prisma.chargingSession.findMany(),
  notifications: await prisma.notification.findMany(),
});

/** Builds each request only as it is sent. */
async function statuses(auth: string, attempts: Descriptor[]) {
  const result: number[] = [];
  for (const { method, url } of attempts) {
    result.push((await request(app)[method](url).set("Authorization", auth)).status);
  }
  return result;
}

beforeEach(async () => {
  await resetState();
});

describe("current database role", () => {
  it("refuses a demoted admin on every router", async () => {
    const records = await ownedRecords();
    const demoted = await makeUser();
    const before = await snapshot();
    const attempts = privileged(records);

    const result = await statuses(bearer(demoted.id, UserRole.ADMIN), attempts);

    expect(result).toEqual(attempts.map(() => 403));
    expect(await snapshot()).toEqual(before);
  });

  it("gives a promoted customer admin access with their old token", async () => {
    const records = await ownedRecords();
    const promoted = await makeUser(UserRole.ADMIN);
    const reads = privileged(records).filter(({ method }) => method === "get");

    const result = await statuses(bearer(promoted.id, UserRole.CUSTOMER), reads);

    expect(result).toEqual(reads.map(() => 200));
  });

  it("refuses a deleted user everywhere, own profile included", async () => {
    const records = await ownedRecords();
    const deleted = await makeUser(UserRole.ADMIN);
    const auth = bearer(deleted.id, UserRole.ADMIN);
    await prisma.user.delete({ where: { id: deleted.id } });
    const before = await snapshot();
    const attempts = [
      ...privileged(records),
      get("/api/auth/me"),
      get("/api/stations"),
    ];

    const result = await statuses(auth, attempts);

    expect(result).toEqual(attempts.map(() => 401));
    expect(await snapshot()).toEqual(before);
  });
});

describe("login", () => {
  it("returns the same shape, and its token works", async () => {
    const password = "synthetic-password";
    const user = await prisma.user.create({
      data: { email: "login@test.com", passwordHash: await bcrypt.hash(password, 4) },
    });

    const login = await request(app).post("/api/auth/login").send({ email: user.email, password });

    expect(login.body.data).toEqual({
      user: { id: user.id, email: user.email, role: UserRole.CUSTOMER },
      token: expect.any(String),
    });
    const me = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${login.body.data.token}`);
    expect(me.status).toBe(200);
  });
});
