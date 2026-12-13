import {
  BillingType,
  ChargerStatus,
  ConnectorType,
  PaymentStatus,
  PowerLevel,
  ReservationStatus,
  UserRole,
} from "@prisma/client";
import jwt from "jsonwebtoken";
import request from "supertest";
import app from "../src/app";
import { env } from "../src/config/env";
import prisma from "../src/config/prisma";
import { resetState } from "./support/resetState";

/**
 * Creates fake JWT token for testing protected routes
 */
function createTestToken(userId: string, role: UserRole) {
  return jwt.sign({ userId, role }, env.JWT_SECRET, { expiresIn: "1d" });
}

/**
 * Test suite for billing API
 */
describe("Billing API", () => {
  // before each test, delete all notifications, payments, sessions, pricing rules, reservations, chargers, stations, and users
  beforeEach(async () => {
    await resetState();
  });

  it("should allow admin to create a pricing rule", async () => {
    // create an admin and token
    const admin = await prisma.user.create({
      data: {
        email: `admin-${Date.now()}@test.com`,
        passwordHash: "adminhash1",
        role: UserRole.ADMIN,
      },
    });
    const adminToken = createTestToken(admin.id, UserRole.ADMIN);

    // create a response to create a pricing rule
    const response = await request(app)
      .post("/api/billing/pricing")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        billingType: BillingType.PER_MINUTE,
        rateCents: 20,
        currency: "USD",
        isActive: true,
      });

    // expect response status code to be 201 = created
    expect(response.statusCode).toBe(201);
    // expect response success to be true
    expect(response.body.success).toBe(true);
    // expect pricing rule rate to match request
    expect(response.body.data.rateCents).toBe(20);
  });

  it("should estimate session cost", async () => {
    // create a customer and token
    const customer = await prisma.user.create({
      data: {
        email: `customer-${Date.now()}@test.com`,
        passwordHash: "hash",
        role: UserRole.CUSTOMER,
      },
    });
    const customerToken = createTestToken(customer.id, UserRole.CUSTOMER);

    // create a station
    const station = await prisma.station.create({
      data: {
        name: "Billing Station",
        address: "1 Main St",
        city: "Boston",
        state: "MA",
        zipCode: "02108",
        latitude: 42.3601,
        longitude: -71.0589,
      },
    });

    // create a charger
    const charger = await prisma.charger.create({
      data: {
        stationId: station.id,
        connectorType: ConnectorType.NACS,
        powerLevel: PowerLevel.DC_FAST,
        status: ChargerStatus.AVAILABLE,
      },
    });

    // create a pricing rule
    await prisma.pricingRule.create({
      data: {
        billingType: BillingType.PER_MINUTE,
        rateCents: 25,
        currency: "USD",
        isActive: true,
      },
    });

    // create a response to estimate session cost
    const response = await request(app)
      .get("/api/billing/pricing/estimate")
      .set("Authorization", `Bearer ${customerToken}`)
      .query({
        stationId: station.id,
        chargerId: charger.id,
        durationMinutes: 60,
      });

    // expect response status code to be 200 = ok
    expect(response.statusCode).toBe(200);
    // expect response success to be true
    expect(response.body.success).toBe(true);
    // expect estimated amount to be 60 minutes x 25 cents
    expect(response.body.data.amountCents).toBe(1500);
  });

  it("should create and refund a payment after session checkout", async () => {
    // create an admin and token
    const admin = await prisma.user.create({
      data: {
        email: `admin-${Date.now()}@test.com`,
        passwordHash: "adminhash1",
        role: UserRole.ADMIN,
      },
    });
    const adminToken = createTestToken(admin.id, UserRole.ADMIN);

    // create a customer and token
    const customer = await prisma.user.create({
      data: {
        email: `customer-${Date.now()}@test.com`,
        passwordHash: "hash",
        role: UserRole.CUSTOMER,
      },
    });
    const customerToken = createTestToken(customer.id, UserRole.CUSTOMER);

    // create a station
    const station = await prisma.station.create({
      data: {
        name: "Billing Station",
        address: "1 Main St",
        city: "Boston",
        state: "MA",
        zipCode: "02108",
        latitude: 42.3601,
        longitude: -71.0589,
      },
    });

    // create a charger
    const charger = await prisma.charger.create({
      data: {
        stationId: station.id,
        connectorType: ConnectorType.NACS,
        powerLevel: PowerLevel.DC_FAST,
        status: ChargerStatus.AVAILABLE,
      },
    });

    // create a flat pricing rule
    await prisma.pricingRule.create({
      data: {
        billingType: BillingType.FLAT,
        rateCents: 1200,
        currency: "USD",
        isActive: true,
      },
    });

    // create a confirmed reservation
    const reservation = await prisma.reservation.create({
      data: {
        userId: customer.id,
        stationId: station.id,
        chargerId: charger.id,
        startTime: new Date(),
        endTime: new Date(Date.now() + 60 * 60 * 1000),
        status: ReservationStatus.CONFIRMED,
      },
    });

    // check in to start a session
    const checkInResponse = await request(app)
      .post("/api/sessions/check-in") // call api endpoint to check in to the reservation
      .set("Authorization", `Bearer ${customerToken}`) // set the authorization header with the customer's token
      .send({ reservationId: reservation.id }); // send the reservation id in the request body

    // get the session id from the response
    const sessionId = checkInResponse.body.data.id;

    // check out to create a payment
    const checkOutResponse = await request(app)
      .post(`/api/sessions/${sessionId}/check-out`) // call api endpoint to check out of the session with session id
      .set("Authorization", `Bearer ${customerToken}`) // set the authorization header with the customer's token
      .send({}); // nothing else in request body

    // get the payment id from the response
    const paymentId = checkOutResponse.body.data.payment.id;

    // create a response to refund the payment
    const refundResponse = await request(app)
      .post(`/api/billing/payments/${paymentId}/refund`) // call api endpoint to refund the payment with payment id
      .set("Authorization", `Bearer ${adminToken}`); // set the authorization header with the admin's token

    // expect payment to be paid after checkout
    expect(checkOutResponse.body.data.payment.status).toBe(PaymentStatus.PAID);
    // expect refund response status code to be 200 = ok
    expect(refundResponse.statusCode).toBe(200);
    // expect payment status in refund response to be refunded
    expect(refundResponse.body.data.status).toBe(PaymentStatus.REFUNDED);
  });

  it("should reject refund requests from customers", async () => {
    // create a customer and token
    const customer = await prisma.user.create({
      data: {
        email: `customer-${Date.now()}@test.com`,
        passwordHash: "hash",
        role: UserRole.CUSTOMER,
      },
    });
    const customerToken = createTestToken(customer.id, UserRole.CUSTOMER);

    // create a station
    const station = await prisma.station.create({
      data: {
        name: "Station",
        address: "1 Main",
        city: "Boston",
        state: "MA",
        zipCode: "02108",
        latitude: 42.3601,
        longitude: -71.0589,
      },
    });

    // create a charger
    const charger = await prisma.charger.create({
      data: {
        stationId: station.id,
        connectorType: ConnectorType.NACS,
        powerLevel: PowerLevel.DC_FAST,
        status: ChargerStatus.AVAILABLE,
      },
    });

    // create a completed reservation
    const reservation = await prisma.reservation.create({
      data: {
        userId: customer.id,
        stationId: station.id,
        chargerId: charger.id,
        startTime: new Date(),
        endTime: new Date(Date.now() + 60 * 60 * 1000),
        status: ReservationStatus.COMPLETED,
      },
    });

    // create a charging session
    const session = await prisma.chargingSession.create({
      data: {
        reservationId: reservation.id,
        userId: customer.id,
        chargerId: charger.id,
        stationId: station.id,
      },
    });

    // create a paid payment
    const payment = await prisma.payment.create({
      data: {
        sessionId: session.id,
        userId: customer.id,
        reservationId: reservation.id,
        amountCents: 1000,
        currency: "USD",
        status: PaymentStatus.PAID,
        paidAt: new Date(),
      },
    });

    // create a response to refund the payment as a customer
    const response = await request(app)
      .post(`/api/billing/payments/${payment.id}/refund`) // call api endpoint to refund the payment with payment id
      .set("Authorization", `Bearer ${customerToken}`) // set the authorization header with the customer's token
      .send({}); // nothing else in request body

    // expect response status code to be 403 = forbidden
    expect(response.statusCode).toBe(403);
    // expect response success to be false
    expect(response.body.success).toBe(false);
  });

  async function createAdminAuth() {
    const admin = await prisma.user.create({
      data: {
        email: `admin-${crypto.randomUUID()}@test.com`,
        passwordHash: "adminhash1",
        role: UserRole.ADMIN,
      },
    });
    return `Bearer ${createTestToken(admin.id, UserRole.ADMIN)}`;
  }

  // a non-default currency and a disabled rule, so an applied default would be visible
  const createRule = (isActive = false) =>
    prisma.pricingRule.create({
      data: {
        billingType: BillingType.PER_KWH,
        powerLevel: PowerLevel.DC_FAST,
        rateCents: 40,
        currency: "EUR",
        isActive,
      },
    });

  async function updateRule(id: string, payload: object) {
    return request(app)
      .put(`/api/billing/pricing/${id}`)
      .set("Authorization", await createAdminAuth())
      .send(payload);
  }

  const storedRule = (id: string) => prisma.pricingRule.findUniqueOrThrow({ where: { id } });

  it.each([
    ["nothing", {}],
    ["rateCents only", { rateCents: 55 }],
    ["currency only", { currency: "GBP" }],
    ["isActive only", { isActive: true }],
    ["currency and isActive", { currency: "GBP", isActive: true }],
    ["a null power level", { powerLevel: null }],
  ])("should change only what a partial update sends: %s", async (_name, payload) => {
    const rule = await createRule();

    const response = await updateRule(rule.id, payload);

    expect(response.statusCode).toBe(200);
    const { updatedAt, ...unchanged } = rule;
    expect(await storedRule(rule.id)).toMatchObject({ ...unchanged, ...payload });
  });

  it("should disable an active rule when isActive false is sent", async () => {
    const rule = await createRule(true);

    const response = await updateRule(rule.id, { isActive: false });

    expect(response.statusCode).toBe(200);
    expect(await storedRule(rule.id)).toMatchObject({ isActive: false, currency: "EUR" });
  });

  it("should leave a rule unchanged when an update is invalid", async () => {
    const rule = await createRule();

    const response = await updateRule(rule.id, { currency: "EURO", rateCents: 55 });

    expect(response.statusCode).toBe(400);
    expect(await storedRule(rule.id)).toEqual(rule);
  });

  it("should apply creation defaults when currency and isActive are omitted", async () => {
    const response = await request(app)
      .post("/api/billing/pricing")
      .set("Authorization", await createAdminAuth())
      .send({ billingType: BillingType.FLAT, rateCents: 100 });

    expect(response.statusCode).toBe(201);
    expect(await storedRule(response.body.data.id)).toMatchObject({
      currency: "USD",
      isActive: true,
    });
  });
});
