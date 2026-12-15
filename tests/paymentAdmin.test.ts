/**
 * Admin retry and resolve (Step 4c), through the HTTP API where a role matters. Synthetic rows,
 * the process-local mock provider and fakes only; no network. Only definitively declined, keyed
 * payments get a new generation; an unknown outcome is never given a new key.
 */
import { NotificationChannel, NotificationType, PaymentStatus, UserRole } from "@prisma/client";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/config/prisma";
import { idempotencyKeyFor, MAX_GENERATIONS, retryPayment } from "../src/modules/billing/billing.service";
import { paymentProvider } from "../src/modules/billing/payment.provider";
import {
  createUser,
  eventsOf,
  load,
  minutesAgo,
  paymentFixture,
  tokenFor,
  unknownOutcomeFixture,
  unpricedFixture,
} from "./support/paymentFixtures";
import { resetState } from "./support/resetState";

let adminToken: string;
let adminId: string;
let customerToken: string;

beforeEach(async () => {
  await resetState();
  const admin = await createUser(UserRole.ADMIN);
  const customer = await createUser(UserRole.CUSTOMER);
  adminId = admin.id;
  adminToken = tokenFor(admin.id, UserRole.ADMIN);
  customerToken = tokenFor(customer.id, UserRole.CUSTOMER);
});
afterEach(() => {
  jest.restoreAllMocks();
});

const post = (path: string, body: object = {}, token = adminToken) =>
  request(app).post(`/api/billing/payments/${path}`).set("Authorization", `Bearer ${token}`).send(body);
const paidNotices = (userId: string) =>
  prisma.notification.count({
    where: { userId, type: NotificationType.PAYMENT_PAID, channel: NotificationChannel.IN_APP },
  });
const failed = (over = {}) =>
  paymentFixture({ status: PaymentStatus.FAILED, attemptCount: 1, stripePaymentIntentId: "pi_declined", ...over });
const pricingRule = (rateCents: number, billingType: "PER_MINUTE" | "PER_KWH" = "PER_MINUTE") =>
  prisma.pricingRule.create({ data: { billingType, rateCents } });

describe("retry", () => {
  it("starts a new generation for a declined payment, with a new key and reset attempts", async () => {
    const { payment } = await failed();
    const charge = jest.spyOn(paymentProvider, "chargePayment").mockResolvedValue({ status: "UNKNOWN" });

    const res = await post(`${payment.id}/retry`, { note: "customer fixed their card" });

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe(PaymentStatus.PENDING);
    expect(charge).toHaveBeenCalledTimes(1);
    expect(charge.mock.calls[0][0]).toMatchObject({
      idempotencyKey: idempotencyKeyFor(payment.id, 2),
      generation: 2,
      amountCents: 500,
      currency: "USD",
    });
    expect(await load(payment.id)).toMatchObject({
      chargeGeneration: 2,
      attemptCount: 1, // the inline attempt of the new generation
      stripePaymentIntentId: null,
    });
    const [event] = await eventsOf(payment.id);
    expect(event).toMatchObject({
      type: "RETRY",
      actorId: adminId,
      fromStatus: "FAILED",
      toStatus: "PENDING",
      generation: 2,
      providerReference: "pi_declined",
      note: "customer fixed their card",
    });
  });

  it("settles through the provider when the new attempt succeeds", async () => {
    const { payment, user } = await failed();
    const res = await post(`${payment.id}/retry`);
    expect(res.body.data.status).toBe(PaymentStatus.PAID);
    expect(await paidNotices(user.id)).toBe(1);
  });

  it.each([
    ["a pending payment", () => paymentFixture()],
    ["a paid payment", () => paymentFixture({ status: PaymentStatus.PAID, paidAt: new Date() })],
    ["an unknown outcome", () => unknownOutcomeFixture()],
    ["an unpriced payment", () => unpricedFixture()],
    ["a declined payment from before keyed charging", () => failed({ chargeProtocol: null })],
    ["a legacy declined payment", () => failed({ chargeProtocol: null, snapshotAt: null })],
    ["a payment out of generations", () => failed({ chargeGeneration: MAX_GENERATIONS })],
  ])("refuses %s and changes nothing", async (_label, make) => {
    const { payment } = await make();
    const before = await load(payment.id);
    const charge = jest.spyOn(paymentProvider, "chargePayment");

    const res = await post(`${payment.id}/retry`);

    expect(res.status).toBe(409);
    expect(charge).not.toHaveBeenCalled();
    expect(await load(payment.id)).toEqual(before);
    expect(await eventsOf(payment.id)).toHaveLength(0);
  });

  it("is admin only, by the current database role", async () => {
    const { payment } = await failed();
    expect((await post(`${payment.id}/retry`, {}, customerToken)).status).toBe(403);
    expect((await request(app).post(`/api/billing/payments/${payment.id}/retry`)).status).toBe(401);

    // a token that claims ADMIN for a user who is a customer in the database
    const customer = await createUser(UserRole.CUSTOMER);
    expect((await post(`${payment.id}/retry`, {}, tokenFor(customer.id, UserRole.ADMIN))).status).toBe(403);

    // the service rechecks the role itself, inside its transaction
    await expect(retryPayment(payment.id, { id: customer.id })).rejects.toMatchObject({ statusCode: 403 });
    expect((await load(payment.id)).status).toBe(PaymentStatus.FAILED);
  });

  it("rejects unknown fields", async () => {
    const { payment } = await failed();
    expect((await post(`${payment.id}/retry`, { generation: 9 })).status).toBe(400);
  });

  it("starts one generation when two retries race", async () => {
    const { payment } = await failed();
    const charge = jest.spyOn(paymentProvider, "chargePayment").mockResolvedValue({ status: "UNKNOWN" });

    const results = await Promise.all([post(`${payment.id}/retry`), post(`${payment.id}/retry`)]);

    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await load(payment.id)).chargeGeneration).toBe(2);
    expect(await eventsOf(payment.id)).toHaveLength(1);
    expect(charge).toHaveBeenCalledTimes(1);
  });

  it("rolls back the change when its audit event cannot be written", async () => {
    const { payment } = await failed();
    await prisma.$executeRawUnsafe(`
      CREATE FUNCTION test_reject_event() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic audit failure'; END $$`);
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER test_reject_event BEFORE INSERT ON "PaymentEvent" FOR EACH ROW EXECUTE FUNCTION test_reject_event()`,
    );
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const res = await post(`${payment.id}/retry`);
      expect(res.status).toBe(500);
      expect(await load(payment.id)).toMatchObject({ status: PaymentStatus.FAILED, chargeGeneration: 1 });
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER test_reject_event ON "PaymentEvent"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION test_reject_event()`);
    }
  });
});

describe("resolve as paid", () => {
  /** A charge the mock provider really made, so it can verify it. */
  async function realCharge(paymentId: string, generation = 1, amountCents = 500) {
    const result = await paymentProvider.chargePayment({
      paymentId,
      amountCents,
      currency: "USD",
      userEmail: "synthetic@example.test",
      idempotencyKey: idempotencyKeyFor(paymentId, generation),
      generation,
    });
    if (result.status !== "PAID") throw new Error("synthetic charge failed");
    return result.stripePaymentIntentId;
  }

  it("marks an unknown outcome paid once the provider confirms that exact charge", async () => {
    const { payment, user } = await unknownOutcomeFixture();
    const intent = await realCharge(payment.id);
    const charge = jest.spyOn(paymentProvider, "chargePayment");

    const res = await post(`${payment.id}/resolve`, { outcome: "PAID", providerReference: intent, note: "checked in dashboard" });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: PaymentStatus.PAID, stripePaymentIntentId: intent });
    expect(charge).not.toHaveBeenCalled(); // resolving never charges
    expect(await paidNotices(user.id)).toBe(1);
    const [event] = await eventsOf(payment.id);
    expect(event).toMatchObject({
      type: "RESOLVE_PAID",
      actorId: adminId,
      fromStatus: "REQUIRES_REVIEW",
      toStatus: "PAID",
      providerReference: intent,
      note: "checked in dashboard",
    });
  });

  it.each([
    ["a charge the provider does not know", async () => "pi_unknown"],
    ["another payment's charge", async () => realCharge(crypto.randomUUID())],
  ])("refuses %s and changes nothing", async (_label, reference) => {
    const { payment, user } = await unknownOutcomeFixture();
    const before = await load(payment.id);

    const res = await post(`${payment.id}/resolve`, { outcome: "PAID", providerReference: await reference(), note: "x" });

    expect(res.status).toBe(409);
    expect(await load(payment.id)).toEqual(before);
    expect(await eventsOf(payment.id)).toHaveLength(0);
    expect(await paidNotices(user.id)).toBe(0);
  });

  it("refuses a charge for a different amount or generation", async () => {
    const { payment } = await unknownOutcomeFixture();
    const wrongAmount = await realCharge(payment.id, 1, 499);
    const wrongGeneration = await realCharge(payment.id, 2, 500);
    for (const providerReference of [wrongAmount, wrongGeneration]) {
      expect((await post(`${payment.id}/resolve`, { outcome: "PAID", providerReference, note: "x" })).status).toBe(409);
    }
    expect((await load(payment.id)).status).toBe(PaymentStatus.REQUIRES_REVIEW);
  });

  it("does not ask the provider about payments that are not unknown outcomes", async () => {
    const verify = jest.spyOn(paymentProvider, "verifyCharge");
    for (const make of [
      () => paymentFixture(),
      () => paymentFixture({ status: PaymentStatus.FAILED }),
      () => unpricedFixture(),
      () => unknownOutcomeFixture({ chargeProtocol: null }),
    ]) {
      const { payment } = await make();
      const res = await post(`${payment.id}/resolve`, { outcome: "PAID", providerReference: "pi_x", note: "x" });
      expect(res.status).toBe(409);
    }
    expect(verify).not.toHaveBeenCalled();
  });

  it("refuses a charge id that already belongs to another payment", async () => {
    const other = await paymentFixture({ status: PaymentStatus.PAID, paidAt: new Date(), stripePaymentIntentId: "pi_taken" });
    const { payment } = await unknownOutcomeFixture();
    jest.spyOn(paymentProvider, "verifyCharge").mockResolvedValue({ status: "VERIFIED" });

    const res = await post(`${payment.id}/resolve`, { outcome: "PAID", providerReference: "pi_taken", note: "x" });

    expect(res.status).toBe(409);
    expect((await load(payment.id)).status).toBe(PaymentStatus.REQUIRES_REVIEW);
    expect(await eventsOf(payment.id)).toHaveLength(0);
    expect((await load(other.payment.id)).stripePaymentIntentId).toBe("pi_taken");
  });

  it("settles once, with one event and one notification, when two resolves race", async () => {
    const { payment, user } = await unknownOutcomeFixture();
    const intent = await realCharge(payment.id);
    const body = { outcome: "PAID", providerReference: intent, note: "x" };

    const results = await Promise.all([post(`${payment.id}/resolve`, body), post(`${payment.id}/resolve`, body)]);

    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await eventsOf(payment.id)).toHaveLength(1);
    expect(await paidNotices(user.id)).toBe(1);
  });

  it("has no way to declare an unknown outcome as not charged", async () => {
    const { payment } = await unknownOutcomeFixture({ firstAttemptAt: minutesAgo(60 * 48) });
    for (const body of [
      { outcome: "NOT_CHARGED", note: "x", confirmNoCharge: true },
      { outcome: "FAILED", note: "x" },
    ]) {
      expect((await post(`${payment.id}/resolve`, body)).status).toBe(400);
    }
    expect((await post(`${payment.id}/retry`)).status).toBe(409); // retry never applies to an unknown outcome
    expect((await load(payment.id)).status).toBe(PaymentStatus.REQUIRES_REVIEW);
  });

  it("is admin only", async () => {
    const { payment } = await unknownOutcomeFixture();
    const res = await post(`${payment.id}/resolve`, { outcome: "PAID", providerReference: "pi_x", note: "x" }, customerToken);
    expect(res.status).toBe(403);
  });
});

describe("resolve unpriced", () => {
  it("prices from the recorded usage, once, and charges the new obligation", async () => {
    // the session lasted two hours but the payment recorded 10 minutes: the record decides
    const { payment } = await unpricedFixture("NO_PRICING_RULE", { kwhDelivered: "7.5" });
    const before = await load(payment.id);
    const stillUnpriced = await post(`${payment.id}/resolve`, { outcome: "PRICE" });
    expect(stillUnpriced.status).toBe(409);
    expect(await load(payment.id)).toEqual(before);
    expect(await eventsOf(payment.id)).toHaveLength(0);

    const rule = await pricingRule(30);
    const charge = jest.spyOn(paymentProvider, "chargePayment");
    const res = await post(`${payment.id}/resolve`, { outcome: "PRICE", note: "rule added" });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      status: PaymentStatus.PAID,
      amountCents: 300,
      currency: "USD",
      pricingRuleId: rule.id,
      durationMinutes: 10,
      reviewReason: null,
    });
    expect(charge).toHaveBeenCalledTimes(1);
    expect(charge.mock.calls[0][0]).toMatchObject({ amountCents: 300, idempotencyKey: idempotencyKeyFor(payment.id, 1) });

    const after = await load(payment.id);
    expect(after.snapshotAt).toEqual(before.snapshotAt);
    expect(after.kwhDelivered?.toString()).toBe("7.5");
    expect(after.chargeProtocol).toBe(1);
    expect((await eventsOf(payment.id)).map((e) => e.type)).toEqual(["PRICED"]);

    // the amount is now immutable, and a second pricing is refused
    expect((await post(`${payment.id}/resolve`, { outcome: "PRICE" })).status).toBe(409);
    await expect(prisma.payment.update({ where: { id: payment.id }, data: { amountCents: 1 } })).rejects.toThrow();
  });

  it("leaves a payment pending for recovery when the first charge is ambiguous", async () => {
    const { payment } = await unpricedFixture();
    await pricingRule(30);
    jest.spyOn(paymentProvider, "chargePayment").mockResolvedValue({ status: "UNKNOWN" });

    const res = await post(`${payment.id}/resolve`, { outcome: "PRICE" });

    expect(res.body.data.status).toBe(PaymentStatus.PENDING);
    expect((await load(payment.id)).attemptCount).toBe(1);
  });

  it("settles a free price without the provider", async () => {
    const { payment } = await unpricedFixture();
    await pricingRule(0);
    const charge = jest.spyOn(paymentProvider, "chargePayment");

    const res = await post(`${payment.id}/resolve`, { outcome: "PRICE" });

    expect(res.body.data).toMatchObject({ status: PaymentStatus.PAID, amountCents: 0 });
    expect(charge).not.toHaveBeenCalled();
    expect((await load(payment.id)).chargeProtocol).toBeNull();
  });

  it("cannot invent missing energy", async () => {
    const { payment } = await unpricedFixture("MISSING_ENERGY");
    await pricingRule(45, "PER_KWH");
    const before = await load(payment.id);

    expect((await post(`${payment.id}/resolve`, { outcome: "PRICE" })).status).toBe(409);
    expect(await load(payment.id)).toEqual(before);
  });

  it("waives to zero without the provider and keeps the usage", async () => {
    const { payment } = await unpricedFixture();
    const charge = jest.spyOn(paymentProvider, "chargePayment");

    expect((await post(`${payment.id}/resolve`, { outcome: "WAIVE" })).status).toBe(400); // note required
    const res = await post(`${payment.id}/resolve`, { outcome: "WAIVE", note: "goodwill" });

    expect(res.body.data).toMatchObject({ status: PaymentStatus.PAID, amountCents: 0, currency: "USD", durationMinutes: 10 });
    expect(charge).not.toHaveBeenCalled();
    const [event] = await eventsOf(payment.id);
    expect(event).toMatchObject({ type: "WAIVED", actorId: adminId, note: "goodwill" });
  });

  it("applies once when two admins race", async () => {
    const { payment } = await unpricedFixture();
    await pricingRule(30);
    const charge = jest.spyOn(paymentProvider, "chargePayment");

    const results = await Promise.all([
      post(`${payment.id}/resolve`, { outcome: "PRICE" }),
      post(`${payment.id}/resolve`, { outcome: "WAIVE", note: "x" }),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await eventsOf(payment.id)).toHaveLength(1);
    expect(charge.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("refuses payments that are not unpriced, and legacy rows", async () => {
    for (const make of [
      () => paymentFixture(),
      () => unknownOutcomeFixture(),
      () => paymentFixture({ status: PaymentStatus.PAID, paidAt: new Date() }),
      () => unpricedFixture("NO_PRICING_RULE", { snapshotAt: null }),
    ]) {
      const { payment } = await make();
      await pricingRule(30);
      for (const body of [{ outcome: "PRICE" }, { outcome: "WAIVE", note: "x" }]) {
        expect((await post(`${payment.id}/resolve`, body)).status).toBe(409);
      }
      expect(await eventsOf(payment.id)).toHaveLength(0);
    }
  });
});

describe("audit trail", () => {
  it("is listed for admins in order, and rows cannot be edited", async () => {
    const { payment } = await failed();
    jest.spyOn(paymentProvider, "chargePayment").mockResolvedValue({ status: "UNKNOWN" });
    await post(`${payment.id}/retry`, { note: "first" });

    const res = await request(app)
      .get(`/api/billing/payments/${payment.id}/events`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data.map((e: { type: string }) => e.type)).toEqual(["RETRY"]);

    const customerRes = await request(app)
      .get(`/api/billing/payments/${payment.id}/events`)
      .set("Authorization", `Bearer ${customerToken}`);
    expect(customerRes.status).toBe(403);
    const missing = await request(app)
      .get(`/api/billing/payments/${crypto.randomUUID()}/events`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(missing.status).toBe(404);

    const [event] = await eventsOf(payment.id);
    await expect(prisma.paymentEvent.update({ where: { id: event.id }, data: { note: "edited" } })).rejects.toThrow();
    // DELETE remains possible: the trail is an operational record, not tamper-proof
    await expect(prisma.paymentEvent.deleteMany({ where: { id: event.id } })).resolves.toMatchObject({ count: 1 });
  });
});
