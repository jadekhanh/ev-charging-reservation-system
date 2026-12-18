/**
 * Check-out records what is owed, atomically and once. Synthetic data and the mock provider only.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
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
import prisma from "../src/config/prisma";
import { refundPayment } from "../src/modules/billing/billing.service";
import { paymentProvider } from "../src/modules/billing/payment.provider";
import { checkInSession, checkOutSession } from "../src/modules/sessions/sessions.service";
import { createLockObserver } from "./support/dbLocks";
import { resetState } from "./support/resetState";

const observer = createLockObserver();

type Rule = { billingType: BillingType; rateCents: number };
const PER_MINUTE: Rule = { billingType: BillingType.PER_MINUTE, rateCents: 30 };
const PER_KWH: Rule = { billingType: BillingType.PER_KWH, rateCents: 45 };

/** A checked-in session, with at most one global pricing rule. */
async function charging(rule: Rule | null = PER_MINUTE) {
  const user = await prisma.user.create({
    data: { email: `user-${crypto.randomUUID()}@test.com`, passwordHash: "unused" },
  });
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
  const reservation = await prisma.reservation.create({
    data: {
      userId: user.id,
      stationId: station.id,
      chargerId: charger.id,
      startTime: new Date(),
      endTime: new Date(Date.now() + 3_600_000),
    },
  });
  const ruleRow = rule ? await prisma.pricingRule.create({ data: rule }) : null;
  const actor = { id: user.id };
  const session = await checkInSession(reservation.id, actor);
  const checkOut = (kwhDelivered?: number) =>
    checkOutSession({ sessionId: session.id, kwhDelivered }, actor);
  return { user, charger, reservation, session, rule: ruleRow, checkOut };
}

type Charging = Awaited<ReturnType<typeof charging>>;

/** The charger is free and the session over, whatever happened to the money. */
async function expectReleased({ charger, reservation, session }: Charging) {
  expect(
    (await prisma.charger.findUniqueOrThrow({ where: { id: charger.id } })).status,
  ).toBe(ChargerStatus.AVAILABLE);
  expect(
    (await prisma.reservation.findUniqueOrThrow({ where: { id: reservation.id } })).status,
  ).toBe(ReservationStatus.COMPLETED);
  expect(
    (await prisma.chargingSession.findUniqueOrThrow({ where: { id: session.id } })).status,
  ).toBe(SessionStatus.COMPLETED);
}

const obligations = () => prisma.payment.findMany();

/** A payment row as the previous version wrote it. */
const legacyPayment = (s: Charging, status: PaymentStatus = PaymentStatus.PENDING) =>
  prisma.payment.create({
    data: {
      sessionId: s.session.id,
      userId: s.user.id,
      reservationId: s.reservation.id,
      amountCents: 500,
      status,
    },
  });

/** An administrator, as the refund workflow requires. */
const admin = async () => ({
  id: (
    await prisma.user.create({
      data: { email: `admin-${crypto.randomUUID()}@test.com`, passwordHash: "unused", role: UserRole.ADMIN },
    })
  ).id,
});

beforeEach(async () => {
  await resetState();
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  await observer.close();
});

describe("the obligation", () => {
  it("is stored with its snapshot and charged once", async () => {
    const s = await charging();
    const charge = jest.spyOn(paymentProvider, "chargePayment");

    const { payment } = await s.checkOut(12.5);

    expect(payment).toMatchObject({
      status: PaymentStatus.PAID,
      amountCents: 30,
      currency: "USD",
      billingType: BillingType.PER_MINUTE,
      rateCents: 30,
      pricingRuleId: s.rule!.id,
      durationMinutes: 1,
      reviewReason: null,
    });
    const [stored] = await obligations();
    expect(stored.kwhDelivered!.toNumber()).toBe(12.5);
    expect(stored.snapshotAt).not.toBeNull();
    expect(await obligations()).toHaveLength(1);
    expect(charge).toHaveBeenCalledTimes(1);
  });

  it("commits with the session or not at all", async () => {
    const s = await charging();
    await prisma.$executeRawUnsafe(
      "CREATE FUNCTION test_fail_payment() RETURNS trigger LANGUAGE plpgsql AS " +
        "$$ BEGIN RAISE EXCEPTION 'synthetic payment failure'; END $$",
    );
    try {
      await prisma.$executeRawUnsafe(
        'CREATE TRIGGER test_fail_payment BEFORE INSERT ON "Payment" ' +
          "FOR EACH ROW EXECUTE FUNCTION test_fail_payment()",
      );

      await expect(s.checkOut()).rejects.toThrow("synthetic payment failure");

      expect(
        (await prisma.chargingSession.findUniqueOrThrow({ where: { id: s.session.id } })).status,
      ).toBe(SessionStatus.ACTIVE);
      expect((await prisma.charger.findUniqueOrThrow({ where: { id: s.charger.id } })).status).toBe(
        ChargerStatus.IN_USE,
      );
      expect(await obligations()).toEqual([]);
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS test_fail_payment ON "Payment"');
      await prisma.$executeRawUnsafe("DROP FUNCTION IF EXISTS test_fail_payment()");
    }

    await s.checkOut();
    expect(await obligations()).toHaveLength(1);
  });

  it("is created once by two concurrent check-outs", async () => {
    const s = await charging();
    const charge = jest.spyOn(paymentProvider, "chargePayment");
    const lock = await observer.holdChargers(s.charger.id);
    const attempts = [s.checkOut(), s.checkOut()];
    const settled = Promise.allSettled(attempts);
    try {
      await observer.waitForBlocked(2);
    } finally {
      await lock.release();
      await settled;
    }

    expect((await settled).filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await obligations()).toHaveLength(1);
    expect(charge).toHaveBeenCalledTimes(1);
  });

  it("survives a charge that throws", async () => {
    const s = await charging();
    jest.spyOn(paymentProvider, "chargePayment").mockRejectedValue(new Error("synthetic"));

    const { payment } = await s.checkOut();

    expect(payment).toMatchObject({ status: PaymentStatus.PENDING, amountCents: 30 });
    await expectReleased(s);
  });

  it("records a declined charge", async () => {
    const s = await charging();
    jest.spyOn(paymentProvider, "chargePayment").mockResolvedValue({ status: "DECLINED" });

    expect((await s.checkOut()).payment.status).toBe(PaymentStatus.FAILED);
    await expectReleased(s);
  });
});

describe("sessions that cannot be priced", () => {
  it.each([
    ["no pricing rule", null, "NO_PRICING_RULE"],
    ["no delivered energy", PER_KWH, "MISSING_ENERGY"],
  ])("are kept for review with %s", async (_label, rule, reviewReason) => {
    const s = await charging(rule);
    const charge = jest.spyOn(paymentProvider, "chargePayment");

    const { payment } = await s.checkOut();

    expect(payment).toMatchObject({
      status: PaymentStatus.REQUIRES_REVIEW,
      reviewReason,
      amountCents: null,
      durationMinutes: 1,
    });
    expect(charge).not.toHaveBeenCalled();
    await expectReleased(s);
    await expect(refundPayment(payment.id, await admin())).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe("zero cost", () => {
  it("is settled without the provider and cannot be refunded", async () => {
    const s = await charging({ billingType: BillingType.PER_MINUTE, rateCents: 0 });
    const charge = jest.spyOn(paymentProvider, "chargePayment");

    const { payment } = await s.checkOut();

    expect(payment).toMatchObject({ status: PaymentStatus.PAID, amountCents: 0 });
    expect(charge).not.toHaveBeenCalled();
    await expect(refundPayment(payment.id, await admin())).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe("snapshots", () => {
  it("do not follow later pricing changes and cannot be rewritten", async () => {
    const s = await charging();
    const { payment } = await s.checkOut();

    await prisma.pricingRule.update({ where: { id: s.rule!.id }, data: { rateCents: 99 } });

    expect(await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).toMatchObject({
      amountCents: 30,
      rateCents: 30,
    });
    await expect(
      prisma.payment.update({ where: { id: payment.id }, data: { amountCents: 1 } }),
    ).rejects.toThrow("Payment snapshot is immutable");
    await prisma.pricingRule.delete({ where: { id: s.rule!.id } }); // not a foreign key
  });

  it("reject a change to any priced or identifying column", async () => {
    const s = await charging();
    const { payment } = await s.checkOut(5);
    const where = { id: payment.id };
    const before = await prisma.payment.findUniqueOrThrow({ where });
    const other = await charging();
    const changes = [
      { amountCents: 31 },
      { currency: "EUR" },
      { billingType: BillingType.FLAT },
      { rateCents: 31 },
      { pricingRuleId: "another" },
      { durationMinutes: 2 },
      { kwhDelivered: 6 },
      { kwhDelivered: null },
      { snapshotAt: null },
      { sessionId: other.session.id },
      { userId: other.user.id },
      { reservationId: other.reservation.id },
    ];

    for (const data of changes) {
      await expect(prisma.payment.update({ where, data })).rejects.toThrow(
        "Payment snapshot is immutable",
      );
    }
    expect(await prisma.payment.findUniqueOrThrow({ where })).toEqual(before);
  });

  it("let provider fields move on while unsettled, and freeze them once refunded", async () => {
    const s = await charging();
    const { payment } = await s.checkOut();

    expect((await refundPayment(payment.id, await admin())).status).toBe(PaymentStatus.REFUNDED);

    // Step 4d: this test used to move the REFUNDED payment back to FAILED and clear its refund
    // reference. That erased the evidence of money that moved, so a refunded payment is now final
    // and neither its status nor its charge or refund references can change.
    for (const data of [
      { status: PaymentStatus.FAILED },
      { stripeRefundId: null },
      { stripePaymentIntentId: null },
      { refundedAt: null },
    ]) {
      await expect(prisma.payment.update({ where: { id: payment.id }, data })).rejects.toThrow();
    }
    // writing a priced column back unchanged is still not a change
    await expect(
      prisma.payment.update({ where: { id: payment.id }, data: { amountCents: 30 } }),
    ).resolves.toMatchObject({ status: PaymentStatus.REFUNDED });

    // an unsettled payment's provider fields still move on
    const other = await charging();
    const pending = await legacyPayment(other);
    await expect(
      prisma.payment.update({
        where: { id: pending.id },
        data: { status: PaymentStatus.PAID, stripePaymentIntentId: "pi_synthetic" },
      }),
    ).resolves.toMatchObject({ status: PaymentStatus.PAID });
  });

  it("lets an unpriced obligation be priced once", async () => {
    const s = await charging(null);
    const { payment } = await s.checkOut();
    const where = { id: payment.id };

    await prisma.payment.update({
      where,
      data: { status: PaymentStatus.PENDING, reviewReason: null, amountCents: 100, currency: "USD" },
    });
    await expect(prisma.payment.update({ where, data: { amountCents: 200 } })).rejects.toThrow(
      "Payment snapshot is immutable",
    );
  });
});

describe("database rules", () => {
  it("allows one payment per session", async () => {
    const s = await charging();
    await legacyPayment(s);
    await expect(legacyPayment(s)).rejects.toMatchObject({ code: "P2002" });
  });

  it.each([
    ["a negative amount", { amountCents: -1 }, "Payment_amount_not_negative"],
    ["no amount outside review", { amountCents: null }, "Payment_amount_unless_review"],
    ["review without a reason", { status: PaymentStatus.REQUIRES_REVIEW }, "Payment_review_has_reason"],
  ])("refuses %s", async (_label, data, constraint) => {
    const s = await charging();
    const payment = await legacyPayment(s);

    await expect(prisma.payment.update({ where: { id: payment.id }, data })).rejects.toThrow(
      constraint,
    );
  });
});

describe("rows written before obligations", () => {
  it("are neither duplicated, changed nor charged by check-out", async () => {
    const s = await charging();
    const before = await legacyPayment(s);
    const charge = jest.spyOn(paymentProvider, "chargePayment");

    await s.checkOut();

    expect(await obligations()).toEqual([before]);
    expect(charge).not.toHaveBeenCalled();
    await expectReleased(s);
  });

  it("are refused by the refund workflow and left untouched", async () => {
    // Step 4d: this used to expect a legacy PAID row to be refundable. A refund needs the keyed
    // charging record to be safe, so these rows must be refunded by hand at the provider.
    const s = await charging();
    const before = await legacyPayment(s, PaymentStatus.PAID);
    const refund = jest.spyOn(paymentProvider, "refundPayment");

    await expect(refundPayment(before.id, await admin())).rejects.toMatchObject({ statusCode: 409 });

    expect(refund).not.toHaveBeenCalled();
    expect(await prisma.payment.findUniqueOrThrow({ where: { id: before.id } })).toEqual(before);
    expect(await prisma.paymentEvent.count()).toBe(0);
  });

  it("are listed by the preflight, as are unbilled sessions", async () => {
    const s = await charging();
    const before = await legacyPayment(s);
    const other = await charging();
    await prisma.chargingSession.update({
      where: { id: other.session.id },
      data: { status: SessionStatus.COMPLETED, endedAt: new Date() },
    });
    const [negative, unbilled, unsettled] = readFileSync(
      path.resolve(__dirname, "../scripts/preflight-payment-obligations.sql"),
      "utf8",
    )
      .replace(/^(--|\\).*$/gm, "")
      .split(";")
      .map((statement) => statement.trim())
      .filter((statement) => statement.startsWith("SELECT"));

    expect(await prisma.$queryRawUnsafe(negative)).toEqual([]);
    expect(await prisma.$queryRawUnsafe(unbilled)).toMatchObject([{ session_id: other.session.id }]);
    expect(await prisma.$queryRawUnsafe(unsettled)).toMatchObject([{ id: before.id }]);
  });
});
