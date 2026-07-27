import {
  BillingType,
  ChargerStatus,
  ConnectorType,
  NotificationChannel,
  NotificationStatus,
  NotificationType,
  PowerLevel,
  ReservationStatus,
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
  address: "246 Jade Street",
  city: "Annoying Town",
  state: "MA",
  zipCode: "12345",
  latitude: 42.3601,
  longitude: -71.0589,
};

/**
 * Test suite for notifications API
 */
describe("Notifications API", () => {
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

  it("should get current user's notifications", async () => {
    // create a customer and token
    const customer = await prisma.user.create({
      data: {
        email: `customer-${Date.now()}@test.com`,
        passwordHash: "hash",
        role: UserRole.CUSTOMER,
      },
    });
    const customerToken = createTestToken(customer.id, UserRole.CUSTOMER);

    // create an in-app notification for the customer
    await prisma.notification.create({
      data: {
        userId: customer.id,
        type: NotificationType.RESERVATION_CONFIRMED,
        channel: NotificationChannel.IN_APP,
        status: NotificationStatus.SENT,
        title: "Reservation confirmed",
        body: "Your charging reservation has been confirmed.",
        sentAt: new Date(),
      },
    });

    // create a response to get current user's notifications
    const response = await request(app)
      .get("/api/notifications/me") // call api endpoint to get current user's notifications
      .set("Authorization", `Bearer ${customerToken}`); // set authorization token

    // expect response status code to be 200 = success
    expect(response.statusCode).toBe(200);
    // expect response success to be true
    expect(response.body.success).toBe(true);
    // expect one notification to be returned
    expect(response.body.data).toHaveLength(1);
    // expect notification title to match
    expect(response.body.data[0].title).toBe("Reservation confirmed");
  });

  it("should mark a notification as read", async () => {
    // create a customer and token
    const customer = await prisma.user.create({
      data: {
        email: `customer-${Date.now()}@test.com`,
        passwordHash: "hash",
        role: UserRole.CUSTOMER,
      },
    });
    const customerToken = createTestToken(customer.id, UserRole.CUSTOMER);

    // create an unread notification for the customer
    const notification = await prisma.notification.create({
      data: {
        userId: customer.id,
        type: NotificationType.SESSION_CHECKED_IN,
        channel: NotificationChannel.IN_APP,
        status: NotificationStatus.SENT,
        title: "Charging session started",
        body: "You have checked in and your charging session is now active.",
        sentAt: new Date(),
      },
    });

    // create a response to mark the notification as read
    const response = await request(app)
      .patch(`/api/notifications/${notification.id}/read`) // call api endpoint to mark notification as read
      .set("Authorization", `Bearer ${customerToken}`) // set authorization token
      .send({}); // send empty body

    // expect response status code to be 200 = success
    expect(response.statusCode).toBe(200);
    // expect response success to be true
    expect(response.body.success).toBe(true);
    // expect notification to be marked as read
    expect(response.body.data.isRead).toBe(true);
    // expect readAt to be set
    expect(response.body.data.readAt).not.toBeNull();
  });

  it("should mark all current user's notifications as read", async () => {
    // create a customer and token
    const customer = await prisma.user.create({
      data: {
        email: `customer-${Date.now()}@test.com`,
        passwordHash: "hash",
        role: UserRole.CUSTOMER,
      },
    });
    const customerToken = createTestToken(customer.id, UserRole.CUSTOMER);

    // create two unread notifications for the customer
    await prisma.notification.createMany({
      data: [
        {
          userId: customer.id,
          type: NotificationType.SESSION_CHECKED_IN,
          channel: NotificationChannel.IN_APP,
          status: NotificationStatus.SENT,
          title: "Charging session started",
          body: "You have checked in and your charging session is now active.",
          sentAt: new Date(),
        },
        {
          userId: customer.id,
          type: NotificationType.PAYMENT_PAID,
          channel: NotificationChannel.IN_APP,
          status: NotificationStatus.SENT,
          title: "Payment received",
          body: "Your payment was processed successfully.",
          sentAt: new Date(),
        },
      ],
    });

    // create a response to mark all notifications as read
    const response = await request(app)
      .patch("/api/notifications/me/read-all") // call api endpoint to mark all notifications as read
      .set("Authorization", `Bearer ${customerToken}`) // set authorization token
      .send({}); // send empty body

    // expect response status code to be 200 = success
    expect(response.statusCode).toBe(200);
    // expect response success to be true
    expect(response.body.success).toBe(true);
    // expect all notifications to be marked as read
    expect(
      response.body.data.every((item: { isRead: boolean }) => item.isRead),
    ).toBe(true);
  });

  it("should allow admin to get all notifications", async () => {
    // create an admin and token
    const admin = await prisma.user.create({
      data: {
        email: `admin-${Date.now()}@test.com`,
        passwordHash: "adminhash1",
        role: UserRole.ADMIN,
      },
    });
    const adminToken = createTestToken(admin.id, UserRole.ADMIN);

    // create a customer
    const customer = await prisma.user.create({
      data: {
        email: `customer-${Date.now()}@test.com`,
        passwordHash: "hash",
        role: UserRole.CUSTOMER,
      },
    });

    // create notifications for the customer
    await prisma.notification.createMany({
      data: [
        {
          userId: customer.id,
          type: NotificationType.RESERVATION_CONFIRMED,
          channel: NotificationChannel.IN_APP,
          status: NotificationStatus.SENT,
          title: "Reservation confirmed",
          body: "Your charging reservation has been confirmed.",
          sentAt: new Date(),
        },
        {
          userId: customer.id,
          type: NotificationType.PAYMENT_PAID,
          channel: NotificationChannel.EMAIL,
          status: NotificationStatus.SENT,
          title: "Payment received",
          body: "Your payment was processed successfully.",
          sentAt: new Date(),
        },
      ],
    });

    // create a response to get all notifications
    const response = await request(app)
      .get("/api/notifications") // call api endpoint to get all notifications
      .set("Authorization", `Bearer ${adminToken}`); // set admin's authorization token

    // expect response status code to be 200 = success
    expect(response.statusCode).toBe(200);
    // expect response success to be true
    expect(response.body.success).toBe(true);
    // expect two notifications to be returned
    expect(response.body.data).toHaveLength(2);
  });

  it("should prevent customer from accessing another user's notification", async () => {
    // create two customers
    const customerOne = await prisma.user.create({
      data: {
        email: `customer-one-${Date.now()}@test.com`,
        passwordHash: "hash",
        role: UserRole.CUSTOMER,
      },
    });
    const customerTwo = await prisma.user.create({
      data: {
        email: `customer-two-${Date.now()}@test.com`,
        passwordHash: "hash",
        role: UserRole.CUSTOMER,
      },
    });
    const customerTwoToken = createTestToken(customerTwo.id, UserRole.CUSTOMER);

    // create a notification for customer one
    const notification = await prisma.notification.create({
      data: {
        userId: customerOne.id,
        type: NotificationType.RESERVATION_CONFIRMED,
        channel: NotificationChannel.IN_APP,
        status: NotificationStatus.SENT,
        title: "Reservation confirmed",
        body: "Your charging reservation has been confirmed.",
        sentAt: new Date(),
      },
    });

    // create a response to get customer one's notification with customer two token
    const response = await request(app)
      .get(`/api/notifications/${notification.id}`) // call api endpoint to get customer one's notification by id
      .set("Authorization", `Bearer ${customerTwoToken}`); // set customer two's authorization token

    // expect response status code to be 403 = forbidden
    expect(response.statusCode).toBe(403);
  });

  it("should create notifications when a reservation is confirmed", async () => {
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
      data: inputStation,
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

    // create a reservation hold
    const startTime = new Date("2026-05-20T14:30:00.000Z");
    const endTime = new Date("2026-05-20T15:30:00.000Z");
    await request(app)
      .post("/api/reservations/hold") // call api endpoint to create a reservation hold
      .set("Authorization", `Bearer ${customerToken}`) // set customer's authorization token
      .send({
        // send reservation hold data
        userId: customer.id,
        chargerId: charger.id,
        stationId: station.id,
        startTime,
        endTime,
      });

    // confirm the reservation
    const confirmResponse = await request(app)
      .post("/api/reservations/confirm") // call api endpoint to confirm a reservation
      .set("Authorization", `Bearer ${customerToken}`) // set customer's authorization token
      .send({
        // send reservation data
        userId: customer.id,
        chargerId: charger.id,
        stationId: station.id,
        startTime,
        endTime,
      });

    // expect confirm response status code to be 201 = created
    expect(confirmResponse.statusCode).toBe(201);

    // get notifications for the customer
    const notificationsResponse = await request(app)
      .get("/api/notifications/me") // call api endpoint to get current user's notifications
      .set("Authorization", `Bearer ${customerToken}`); // set customer's authorization token

    // expect notifications response status code to be 200 = success
    expect(notificationsResponse.statusCode).toBe(200);

    // expect one in-app notification (email delivery record is stored separately)
    expect(notificationsResponse.body.data).toHaveLength(1);
    expect(notificationsResponse.body.data[0].channel).toBe(
      NotificationChannel.IN_APP,
    );

    // expect notification type to be reservation confirmed
    expect(notificationsResponse.body.data[0].type).toBe(
      NotificationType.RESERVATION_CONFIRMED,
    );

    // expect reservation id to be set in metadata
    expect(notificationsResponse.body.data[0].metadata.reservationId).toBe(
      confirmResponse.body.data.id,
    );

    // create an admin and token
    const admin = await prisma.user.create({
      data: {
        email: `admin-${Date.now()}@test.com`,
        passwordHash: "adminhash1",
        role: UserRole.ADMIN,
      },
    });
    const adminToken = createTestToken(admin.id, UserRole.ADMIN);

    // create a response to get all notifications
    const adminResponse = await request(app)
      .get("/api/notifications")
      .set("Authorization", `Bearer ${adminToken}`);

    // expect admin response status code to be 200 = success
    expect(adminResponse.statusCode).toBe(200);

    // expect two notifications to be returned
    expect(adminResponse.body.data).toHaveLength(2);
  });

  it("should create notifications on session check-in and check-out with payment", async () => {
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
      data: inputStation,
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

    // create a global pricing rule
    await prisma.pricingRule.create({
      data: {
        billingType: BillingType.PER_MINUTE,
        rateCents: 20,
        currency: "USD",
        isActive: true,
      },
    });

    // create a confirmed reservation starting now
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

    // check in to the reservation
    const checkInResponse = await request(app)
      .post("/api/sessions/check-in") // call api endpoint to check in to a session
      .set("Authorization", `Bearer ${customerToken}`) // set customer's authorization token
      .send({
        // send reservation id to body
        reservationId: reservation.id,
      });

    // expect check-in response status code to be 201 = created
    expect(checkInResponse.statusCode).toBe(201);

    // check out of the session
    const checkOutResponse = await request(app)
      .post(`/api/sessions/${checkInResponse.body.data.id}/check-out`) // call api endpoint to check out of a session
      .set("Authorization", `Bearer ${customerToken}`) // set customer's authorization token
      .send({
        // send kwh delivered to body
        kwhDelivered: 12.5,
      });

    // expect check-out response status code to be 200 = success
    expect(checkOutResponse.statusCode).toBe(200);

    // get notifications for the customer
    const notificationsResponse = await request(app)
      .get("/api/notifications/me") // call api endpoint to get current user's notifications
      .set("Authorization", `Bearer ${customerToken}`); // set customer's authorization token

    // expect notifications response status code to be 200 = success
    expect(notificationsResponse.statusCode).toBe(200);

    // get notification types
    const notificationTypes = notificationsResponse.body.data.map(
      (item: { type: NotificationType }) => item.type,
    );

    // expect check-in, check-out, payment notifications to exist
    expect(notificationTypes).toContain(NotificationType.SESSION_CHECKED_IN);
    expect(notificationTypes).toContain(NotificationType.SESSION_CHECKED_OUT);
    expect(notificationTypes).toContain(NotificationType.PAYMENT_PAID);
    expect(notificationsResponse.body.data).toHaveLength(3);

    // expect all notifications to be in-app
    expect(
      notificationsResponse.body.data.every(
        (item: { channel: NotificationChannel }) =>
          item.channel === NotificationChannel.IN_APP,
      ),
    ).toBe(true);
  });
});
