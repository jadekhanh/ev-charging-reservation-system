import {
  BillingType,
  ChargerStatus,
  ConnectorType,
  PaymentStatus,
  PowerLevel,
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

/**
 * Creates fake JWT token for testing protected routes
 */
function createTestToken(userId: string, role: UserRole) {
  return jwt.sign({ userId, role }, env.JWT_SECRET, { expiresIn: "1d" });
}

/**
 * Input station data
 */
const inputStation = {
  name: "Plushies Station",
  address: "246 Plushies Road",
  city: "Cutie City",
  state: "MA",
  zipCode: "12345",
  latitude: 42.3601,
  longitude: -71.0589,
};

/**
 * Creates a customer and JWT token for testing
 */
async function createCustomerWithToken() {
  const customer = await prisma.user.create({
    data: {
      email: `user-${Date.now()}@test.com`,
      passwordHash: "rubythebabyrabbithash278",
      role: UserRole.CUSTOMER,
    },
  });

  return {
    customer,
    token: createTestToken(customer.id, UserRole.CUSTOMER),
  };
}

/**
 * Creates an admin and JWT token for testing
 */
async function createAdminWithToken() {
  const admin = await prisma.user.create({
    data: {
      email: `admin-${Date.now()}@test.com`,
      passwordHash: "adminhash1",
      role: UserRole.ADMIN,
    },
  });

  return {
    admin,
    token: createTestToken(admin.id, UserRole.ADMIN),
  };
}

/**
 * Creates a station and charger for testing
 */
async function createStationWithCharger() {
  const station = await prisma.station.create({
    data: inputStation,
  });

  const charger = await prisma.charger.create({
    data: {
      stationId: station.id,
      connectorType: ConnectorType.NACS,
      powerLevel: PowerLevel.DC_FAST,
      status: ChargerStatus.AVAILABLE,
    },
  });

  return { station, charger };
}

/**
 * Creates a confirmed reservation for testing
 */
async function createConfirmedReservation(
  userId: string,
  stationId: string,
  chargerId: string,
  startTime = new Date(), // now
) {
  // calculate the end time of the reservation
  const endTime = new Date(startTime.getTime() + 60 * 60 * 1000); // 1 hour from now

  // create the reservation
  return prisma.reservation.create({
    data: {
      userId,
      stationId,
      chargerId,
      startTime,
      endTime,
      status: ReservationStatus.CONFIRMED,
    },
  });
}

/**
 * Test suite for sessions API
 */
describe("Sessions API", () => {
  // before each test, delete all notifications, payments, sessions, pricing rules, reservations, chargers, stations, and users
  beforeEach(async () => {
    await redis.flushDb();
    await prisma.notification.deleteMany();
    await prisma.payment.deleteMany();
    await prisma.chargingSession.deleteMany();
    await prisma.pricingRule.deleteMany();
    await prisma.reservation.deleteMany();
    await prisma.charger.deleteMany();
    await prisma.station.deleteMany();
    await prisma.user.deleteMany();
  });

  it("should check in to a confirmed reservation", async () => {
    // create a customer and token
    const { customer, token } = await createCustomerWithToken();

    // create a station and charger
    const { station, charger } = await createStationWithCharger();

    // create a confirmed reservation
    const reservation = await createConfirmedReservation(
      customer.id,
      station.id,
      charger.id,
    );

    // create a response to check in to the reservation
    const response = await request(app)
      .post("/api/sessions/check-in") // call api endpoint to check in to the reservation
      .set("Authorization", `Bearer ${token}`) // set the authorization header with the customer's token
      .send({ reservationId: reservation.id }); // send the reservation id in the request body

    // expect response status code to be 201 = created
    expect(response.statusCode).toBe(201);
    // expect response success to be true
    expect(response.body.success).toBe(true);
    // expect session status to be active
    expect(response.body.data.status).toBe(SessionStatus.ACTIVE);

    // verify charger status was updated in database
    const updatedCharger = await prisma.charger.findUnique({
      where: { id: charger.id },
    });
    expect(updatedCharger?.status).toBe(ChargerStatus.IN_USE);
  });

  it("should check out an active session and create a payment", async () => {
    // create a customer and token
    const { customer, token } = await createCustomerWithToken();

    // create a station and charger
    const { station, charger } = await createStationWithCharger();

    // create a pricing rule for billing
    await prisma.pricingRule.create({
      data: {
        billingType: BillingType.PER_MINUTE,
        rateCents: 30,
        currency: "USD",
        isActive: true,
      },
    });

    // create a confirmed reservation
    const reservation = await createConfirmedReservation(
      customer.id,
      station.id,
      charger.id,
    );

    // check in to start an active session
    const checkInResponse = await request(app)
      .post("/api/sessions/check-in") // call api endpoint to check in to the reservation
      .set("Authorization", `Bearer ${token}`) // set the authorization header with the customer's token
      .send({ reservationId: reservation.id }); // send the reservation id in the request body

    // get the session id from the response
    const sessionId = checkInResponse.body.data.id;

    // create a response to check out of the session
    const response = await request(app)
      .post(`/api/sessions/${sessionId}/check-out`) // call api endpoint to check out of the session with session id
      .set("Authorization", `Bearer ${token}`) // set the authorization header with the customer's token
      .send({}); // nothing else in request body

    // expect response status code to be 200 = ok
    expect(response.statusCode).toBe(200);
    // expect response success to be true
    expect(response.body.success).toBe(true);
    // expect session to be completed and payment to be paid
    expect(response.body.data.session.status).toBe(SessionStatus.COMPLETED);
    expect(response.body.data.payment.status).toBe(PaymentStatus.PAID);
    // expect payment amount to be greater than 0
    expect(response.body.data.payment.amountCents).toBeGreaterThan(0);

    // verify reservation status was updated in database to completed
    const updatedReservation = await prisma.reservation.findUnique({
      where: { id: reservation.id },
    });
    expect(updatedReservation?.status).toBe(ReservationStatus.COMPLETED);
  });

  it("should reject check-in for non-confirmed reservations", async () => {
    // create a customer and token
    const { customer, token } = await createCustomerWithToken();

    // create a station and charger
    const { station, charger } = await createStationWithCharger();

    // create a cancelled reservation
    const reservation = await prisma.reservation.create({
      data: {
        userId: customer.id,
        stationId: station.id,
        chargerId: charger.id,
        startTime: new Date(),
        endTime: new Date(Date.now() + 60 * 60 * 1000), // 1 hour from now
        status: ReservationStatus.CANCELLED,
      },
    });

    // create a response to check in to the cancelled reservation
    const response = await request(app)
      .post("/api/sessions/check-in") // call api endpoint to check in to the reservation
      .set("Authorization", `Bearer ${token}`) // set the authorization header with the customer's token
      .send({ reservationId: reservation.id }); // send the reservation id in the request body

    // expect response status code to be 409 = conflict
    expect(response.statusCode).toBe(409);
    // expect response success to be false
    expect(response.body.success).toBe(false);
  });

  it("should reject check-in for another user's reservation", async () => {
    // create a customer and token
    const { customer, token } = await createCustomerWithToken();

    // create another customer who owns the reservation
    const otherCustomer = await prisma.user.create({
      data: {
        email: `other-${Date.now()}@test.com`,
        passwordHash: "hash",
        role: UserRole.CUSTOMER,
      },
    });

    // create a station and charger
    const { station, charger } = await createStationWithCharger();

    // create a confirmed reservation for the other customer
    const reservation = await createConfirmedReservation(
      otherCustomer.id,
      station.id,
      charger.id,
    );

    // create a response to check in using the wrong customer's token
    const response = await request(app)
      .post("/api/sessions/check-in") // call api endpoint to check in to the reservation
      .set("Authorization", `Bearer ${token}`) // set the authorization header with the customer's token
      .send({ reservationId: reservation.id }); // send the reservation id in the request body

    // expect response status code to be 403 = forbidden
    expect(response.statusCode).toBe(403);
    // expect response success to be false
    expect(response.body.success).toBe(false);
  });

  it("should process no-show reservations", async () => {
    // create an admin token
    const { token } = await createAdminWithToken();

    // create a customer with an expired reservation
    const customer = await prisma.user.create({
      data: {
        email: `customer-${Date.now()}@test.com`,
        passwordHash: "hash",
        role: UserRole.CUSTOMER,
      },
    });

    // create a station and charger
    const { station, charger } = await createStationWithCharger();

    // create a confirmed reservation for the customer with a reservation with start time 30 minutes ago, hence expired
    const reservation = await createConfirmedReservation(
      customer.id,
      station.id,
      charger.id,
      new Date(Date.now() - 30 * 60 * 1000), // 30 minutes ago
    );

    // create a response to process no-show reservations
    const response = await request(app)
      .post("/api/sessions/process-no-shows") // call api endpoint to process no-show reservations
      .set("Authorization", `Bearer ${token}`); // set the authorization header with the admin's token

    // expect response status code to be 200 = ok
    expect(response.statusCode).toBe(200);
    // expect response success to be true
    expect(response.body.success).toBe(true);
    // expect one reservation to be cancelled
    expect(response.body.data.length).toBe(1);
    // expect the cancelled reservation id to be the same as the one we created
    expect(response.body.data[0].id).toBe(reservation.id);

    // verify reservation status was updated in database to cancelled
    const updatedReservation = await prisma.reservation.findUnique({
      where: { id: reservation.id },
    });
    expect(updatedReservation?.status).toBe(ReservationStatus.CANCELLED);
  });

  it("should reject cancelling a reservation with an active session", async () => {
    // create a customer and token
    const { customer, token } = await createCustomerWithToken();

    // create a station and charger
    const { station, charger } = await createStationWithCharger();

    // create a confirmed reservation
    const reservation = await createConfirmedReservation(
      customer.id,
      station.id,
      charger.id,
    );

    // check in to start an active session
    await request(app)
      .post("/api/sessions/check-in") // call api endpoint to check in to the reservation
      .set("Authorization", `Bearer ${token}`) // set the authorization header with the customer's token
      .send({ reservationId: reservation.id }); // send the reservation id in the request body

    // create a response to cancel the reservation
    const response = await request(app)
      .post(`/api/reservations/${reservation.id}/cancel`) // call api endpoint to cancel the reservation with reservation id
      .set("Authorization", `Bearer ${token}`) // set the authorization header with the customer's token
      .send({}); // nothing else in request body

    // expect response status code to be 409 = conflict
    expect(response.statusCode).toBe(409);
    // expect response success to be false
    expect(response.body.success).toBe(false);
  });
});
