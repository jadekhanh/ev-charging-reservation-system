/**
 * Refund safety and recovery (Step 4d): full refunds of keyed charges only, requested atomically,
 * claimed with a lease, sent with one stable key per refund generation, finalized conditionally
 * with an audit event, recovered with bounds, and never returned to PAID without definitive
 * evidence. Synthetic rows, a scripted fake provider and the process-local mock only; time moves
 * by writing database timestamps, never by sleeping.
 */
import {
  NotificationChannel,
  NotificationType,
  PaymentStatus,
  UserRole,
} from "@prisma/client";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/config/prisma";
import {
  exhaustRefunds,
  MAX_ATTEMPTS,
  MAX_REFUND_GENERATIONS,
  processDueRefunds,
  recoverRefund,
  refundKeyFor,
  refundPayment,
} from "../src/modules/billing/billing.service";
import { paymentProvider } from "../src/modules/billing/payment.provider";
import {
  FakeProvider,
  createUser,
  eventsOf,
  gate,
  load,
  makeRefundDue,
  minutesAgo,
  paidFixture,
  paymentFixture,
  refundPendingFixture,
  refundReviewFixture,
  tokenFor,
  unknownOutcomeFixture,
  unpricedFixture,
  until,
} from "./support/paymentFixtures";
import { resetState } from "./support/resetState";

let adminId: string;
let adminToken: string;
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

const post = (path: string, body?: object, token = adminToken) =>
  request(app).post(`/api/billing/payments/${path}`).set("Authorization", `Bearer ${token}`).send(body);
const refundNotices = (userId: string) =>
  prisma.notification.count({
    where: { userId, type: NotificationType.PAYMENT_REFUNDED, channel: NotificationChannel.IN_APP },
  });
const expireRefundClaim = (id: string) =>
  prisma.payment.update({
    where: { id },
    data: { refundClaimExpiresAt: minutesAgo(1), refundNextAttemptAt: minutesAgo(1) },
  });
const secondsUntilRefundAttempt = async (id: string) => {
  const [row] = await prisma.$queryRaw<{ secs: number }[]>`
    SELECT EXTRACT(EPOCH FROM ("refundNextAttemptAt" - clock_timestamp()))::float8 AS secs
    FROM "Payment" WHERE id = ${id}`;
  return row.secs;
};
const types = async (id: string) => (await eventsOf(id)).map((e) => e.type);
const asAdmin = () => ({ id: adminId });

describe("requesting a refund", () => {
  it("refunds in full with a stable key, the original charge reference and one notification", async () => {
    const { payment, user } = await paidFixture();
    const provider = new FakeProvider();

    const refunded = await refundPayment(payment.id, asAdmin(), "customer request", { provider });

    expect(refunded).toMatchObject({ status: PaymentStatus.REFUNDED, stripeRefundId: "re_fake_1" });
    expect(provider.refundInputs).toEqual([
      {
        paymentId: payment.id,
        stripePaymentIntentId: payment.stripePaymentIntentId,
        amountCents: 500,
        currency: "USD",
        idempotencyKey: refundKeyFor(payment.id, 1),
        generation: 1,
      },
    ]);
    const events = await eventsOf(payment.id);
    expect(events.map((e) => e.type)).toEqual(["REFUND_REQUESTED", "REFUND_COMPLETED"]);
    expect(events[0]).toMatchObject({ actorId: adminId, fromStatus: "PAID", toStatus: "REFUND_PENDING", generation: 1, note: "customer request" });
    expect(events[1]).toMatchObject({ actorId: null, toStatus: "REFUNDED", providerReference: "re_fake_1" });
    expect(await refundNotices(user.id)).toBe(1);

    // the charge's record and the priced snapshot are untouched
    const after = await load(payment.id);
    expect(after).toMatchObject({
      stripePaymentIntentId: payment.stripePaymentIntentId,
      amountCents: payment.amountCents,
      currency: payment.currency,
      billingType: payment.billingType,
      rateCents: payment.rateCents,
      durationMinutes: payment.durationMinutes,
      snapshotAt: payment.snapshotAt,
      paidAt: payment.paidAt,
      chargeGeneration: payment.chargeGeneration,
      attemptCount: payment.attemptCount,
      refundClaimToken: null,
    });
    expect(after.refundedAt).not.toBeNull();
  });

  it("moves to REFUND_PENDING before the provider is called", async () => {
    const { payment } = await paidFixture();
    const provider = new FakeProvider();
    let seen: PaymentStatus | undefined;
    provider.refundScript.push(async () => {
      seen = (await load(payment.id)).status;
      return { status: "REFUNDED", stripeRefundId: "re_1" };
    });

    await refundPayment(payment.id, asAdmin(), undefined, { provider });

    expect(seen).toBe(PaymentStatus.REFUND_PENDING);
  });

  it.each([
    ["a charge still pending", () => paymentFixture()],
    ["a declined charge", () => paymentFixture({ status: PaymentStatus.FAILED })],
    ["a refund already in progress", () => refundPendingFixture()],
    ["a refunded payment", () => paidFixture({ status: PaymentStatus.REFUNDED, stripeRefundId: "re_done", refundedAt: new Date(), refundGeneration: 1 })],
    ["an unpriced payment", () => unpricedFixture()],
    ["an unknown charge outcome", () => unknownOutcomeFixture()],
    ["an unknown refund outcome", () => refundReviewFixture()],
    ["a zero-cost payment", () => paidFixture({ amountCents: 0 })],
    ["a legacy payment with no snapshot", () => paidFixture({ snapshotAt: null, chargeProtocol: null })],
    ["a payment charged before keyed charging", () => paidFixture({ chargeProtocol: null })],
    ["a keyed payment with no charge reference", () => paidFixture({ stripePaymentIntentId: null })],
    ["a payment out of refund generations", () => paidFixture({ refundGeneration: MAX_REFUND_GENERATIONS })],
  ])("refuses %s and changes nothing", async (_label, make) => {
    const { payment } = await make();
    const before = await load(payment.id);
    const provider = new FakeProvider();

    await expect(refundPayment(payment.id, asAdmin(), undefined, { provider })).rejects.toMatchObject({
      statusCode: 409,
    });

    expect(provider.refundPayment).not.toHaveBeenCalled();
    expect(await load(payment.id)).toEqual(before);
    expect(await eventsOf(payment.id)).toHaveLength(0);
  });

  it("accepts nothing but a note: a partial amount is a validation error", async () => {
    const { payment } = await paidFixture();
    for (const body of [{ amountCents: 100 }, { amount: 1 }, { note: "x", currency: "EUR" }]) {
      expect((await post(`${payment.id}/refund`, body)).status).toBe(400);
    }
    expect((await load(payment.id)).status).toBe(PaymentStatus.PAID);
  });

  it("is admin only, by the current database role", async () => {
    const { payment } = await paidFixture();
    const refund = jest.spyOn(paymentProvider, "refundPayment");
    expect((await post(`${payment.id}/refund`, undefined, customerToken)).status).toBe(403);
    expect((await request(app).post(`/api/billing/payments/${payment.id}/refund`)).status).toBe(401);
    const customer = await createUser(UserRole.CUSTOMER);
    expect((await post(`${payment.id}/refund`, undefined, tokenFor(customer.id, UserRole.ADMIN))).status).toBe(403);
    // the service re-reads the role itself, inside its transaction
    await expect(refundPayment(payment.id, { id: customer.id })).rejects.toMatchObject({ statusCode: 403 });
    expect(refund).not.toHaveBeenCalled();
    expect((await load(payment.id)).status).toBe(PaymentStatus.PAID);
  });

  it("refunds once, with one key, when two requests race", async () => {
    const { payment, user } = await paidFixture();
    const refund = jest.spyOn(paymentProvider, "refundPayment");

    const results = await Promise.all([post(`${payment.id}/refund`), post(`${payment.id}/refund`)]);

    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(refund).toHaveBeenCalledTimes(1);
    expect(await types(payment.id)).toEqual(["REFUND_REQUESTED", "REFUND_COMPLETED"]);
    expect((await load(payment.id)).refundGeneration).toBe(1);
    expect(await refundNotices(user.id)).toBe(1);
  });

  it("rolls back the request when its audit event cannot be written", async () => {
    const { payment } = await paidFixture();
    await prisma.$executeRawUnsafe(`
      CREATE FUNCTION test_reject_refund_event() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic audit failure'; END $$`);
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER test_reject_refund_event BEFORE INSERT ON "PaymentEvent" FOR EACH ROW EXECUTE FUNCTION test_reject_refund_event()`,
    );
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    const refund = jest.spyOn(paymentProvider, "refundPayment");
    try {
      expect((await post(`${payment.id}/refund`)).status).toBe(500);
      expect(await load(payment.id)).toMatchObject({
        status: PaymentStatus.PAID,
        refundGeneration: 0,
        refundRequestedAt: null,
        refundProtocol: null,
      });
      expect(refund).not.toHaveBeenCalled();
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER test_reject_refund_event ON "PaymentEvent"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION test_reject_refund_event()`);
    }
  });
});

describe("outcomes", () => {
  it("answers 200 when refunded, 202 while uncertain, 409 with the reason when rejected", async () => {
    const done = await paidFixture();
    expect((await post(`${done.payment.id}/refund`)).status).toBe(200);

    const uncertain = await paidFixture();
    jest.spyOn(paymentProvider, "refundPayment").mockResolvedValueOnce({ status: "UNKNOWN" });
    const res = await post(`${uncertain.payment.id}/refund`);
    expect(res.status).toBe(202);
    expect(res.body.data.status).toBe(PaymentStatus.REFUND_PENDING);

    const rejected = await paidFixture();
    jest
      .spyOn(paymentProvider, "refundPayment")
      .mockResolvedValueOnce({ status: "REJECTED", failureReason: "synthetic rejection" });
    const bad = await post(`${rejected.payment.id}/refund`);
    expect(bad.status).toBe(409);
    expect(bad.body.message).toBe("synthetic rejection");
    expect((await load(rejected.payment.id)).status).toBe(PaymentStatus.PAID);
  });

  it("returns to PAID only on a definitive rejection, and the next request uses a new key", async () => {
    const { payment } = await paidFixture();
    const provider = new FakeProvider();
    provider.refundScript.push(async () => ({ status: "REJECTED", failureReason: "synthetic rejection" }));

    await expect(refundPayment(payment.id, asAdmin(), undefined, { provider })).rejects.toMatchObject({
      statusCode: 409,
      message: "synthetic rejection",
    });
    expect(await load(payment.id)).toMatchObject({
      status: PaymentStatus.PAID,
      refundGeneration: 1,
      refundClaimToken: null,
      refundFailureReason: "synthetic rejection",
    });
    expect(await types(payment.id)).toEqual(["REFUND_REQUESTED", "REFUND_FAILED"]);

    expect((await refundPayment(payment.id, asAdmin(), undefined, { provider })).status).toBe(PaymentStatus.REFUNDED);
    expect(provider.refundInputs.map((i) => i.idempotencyKey)).toEqual([
      refundKeyFor(payment.id, 1),
      refundKeyFor(payment.id, 2),
    ]);
    expect(await load(payment.id)).toMatchObject({ refundGeneration: 2, refundFailureReason: null });
  });

  it("stops after three generations of definitive rejections", async () => {
    const { payment } = await paidFixture();
    const provider = new FakeProvider();
    for (let i = 0; i < MAX_REFUND_GENERATIONS; i++) {
      provider.refundScript.push(async () => ({ status: "REJECTED", failureReason: "synthetic" }));
      await expect(refundPayment(payment.id, asAdmin(), undefined, { provider })).rejects.toMatchObject({ statusCode: 409 });
    }
    await expect(refundPayment(payment.id, asAdmin(), undefined, { provider })).rejects.toMatchObject({
      statusCode: 409,
      message: "This payment has used all its refund attempts",
    });
    expect(provider.refundPayment).toHaveBeenCalledTimes(MAX_REFUND_GENERATIONS);
  });

  it.each([
    ["reports UNKNOWN", async () => ({ status: "UNKNOWN" }) as const],
    ["throws", async () => { throw new Error("synthetic"); }],
  ])("never returns to PAID, nor to a new key, when the provider %s", async (_label, answer) => {
    const { payment } = await paidFixture();
    const provider = new FakeProvider();
    provider.refundScript.push(answer as never);

    const pending = await refundPayment(payment.id, asAdmin(), undefined, { provider });

    expect(pending.status).toBe(PaymentStatus.REFUND_PENDING);
    expect(await load(payment.id)).toMatchObject({ refundClaimToken: expect.any(String), refundAttemptCount: 1 });
    // another request cannot start a second refund while this one is unsettled
    await expect(refundPayment(payment.id, asAdmin(), undefined, { provider })).rejects.toMatchObject({
      statusCode: 409,
      message: "A refund of this payment is already in progress",
    });
    expect(provider.refundPayment).toHaveBeenCalledTimes(1);
    expect(await types(payment.id)).toEqual(["REFUND_REQUESTED"]);
  });

  it("sends a conflicting answer to review, never to PAID, and never recovers it", async () => {
    const { payment } = await paidFixture();
    const provider = new FakeProvider();
    provider.refundScript.push(async () => ({ status: "CONFLICT", failureReason: "synthetic conflict" }));

    await expect(refundPayment(payment.id, asAdmin(), undefined, { provider })).rejects.toMatchObject({ statusCode: 409 });

    expect(await load(payment.id)).toMatchObject({
      status: PaymentStatus.REQUIRES_REVIEW,
      reviewReason: "REFUND_OUTCOME_UNKNOWN",
      refundClaimToken: null,
    });
    expect(await types(payment.id)).toEqual(["REFUND_REQUESTED", "REFUND_REVIEW"]);
    expect((await processDueRefunds({ provider })).attempted).toBe(0);
    await expect(refundPayment(payment.id, asAdmin(), undefined, { provider })).rejects.toMatchObject({ statusCode: 409 });
    expect(provider.refundPayment).toHaveBeenCalledTimes(1);
  });

  it("treats a local timeout as uncertain, and ignores the late answer", async () => {
    const { payment } = await refundPendingFixture({ refundAttemptCount: 1, refundNextAttemptAt: minutesAgo(1) });
    const provider = new FakeProvider();
    const release = gate();
    provider.refundScript.push(async () => {
      await release.opened;
      return { status: "REFUNDED", stripeRefundId: "re_late" };
    });

    expect((await recoverRefund(payment.id, { provider, timeoutMs: 10 })).status).toBe(PaymentStatus.REFUND_PENDING);
    release.open();
    await new Promise((r) => setTimeout(r, 20));

    expect(await load(payment.id)).toMatchObject({
      status: PaymentStatus.REFUND_PENDING,
      stripeRefundId: null,
      refundClaimToken: expect.any(String),
    });
  });
});

describe("recovery", () => {
  it("does not claim a refund before it is due, or after its attempts, even when asked directly", async () => {
    const early = await refundPendingFixture({
      refundAttemptCount: 1,
      refundNextAttemptAt: new Date(Date.now() + 10 * 60_000),
    });
    const spent = await refundPendingFixture({ refundAttemptCount: MAX_ATTEMPTS, refundNextAttemptAt: minutesAgo(5) });
    const provider = new FakeProvider();

    // asked directly first: processDueRefunds would move the spent one to review before the claim ran
    await recoverRefund(early.payment.id, { provider });
    await recoverRefund(spent.payment.id, { provider });
    expect(provider.refundPayment).not.toHaveBeenCalled();
    expect((await load(early.payment.id)).refundAttemptCount).toBe(1);
    expect(await load(spent.payment.id)).toMatchObject({
      status: PaymentStatus.REFUND_PENDING,
      refundAttemptCount: MAX_ATTEMPTS,
    });

    expect((await processDueRefunds({ provider })).attempted).toBe(0);
    expect(provider.refundPayment).not.toHaveBeenCalled();
  });

  it("backs off exponentially on the database clock and keeps one key throughout", async () => {
    const { payment } = await refundPendingFixture();
    const provider = new FakeProvider();
    provider.alwaysUnknownRefund();

    for (const expected of [90, 120, 240, 480]) {
      expect((await processDueRefunds({ provider })).attempted).toBe(1);
      const secs = await secondsUntilRefundAttempt(payment.id);
      expect(secs).toBeGreaterThan(expected - 10);
      expect(secs).toBeLessThanOrEqual(expected + 1);
      await makeRefundDue(payment.id);
    }
    expect(new Set(provider.refundInputs.map((i) => i.idempotencyKey))).toEqual(
      new Set([refundKeyFor(payment.id, 1)]),
    );
    expect(provider.refundInputs).toHaveLength(4);
  });

  it("makes five attempts, then moves to review once, never to PAID and never to a new key", async () => {
    const { payment } = await refundPendingFixture();
    const provider = new FakeProvider();
    provider.alwaysUnknownRefund();

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      expect((await processDueRefunds({ provider })).attempted).toBe(1);
      await makeRefundDue(payment.id);
    }
    expect(await processDueRefunds({ provider })).toMatchObject({ attempted: 0, exhausted: 1 });

    expect(provider.refundPayment).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    expect(await load(payment.id)).toMatchObject({
      status: PaymentStatus.REQUIRES_REVIEW,
      reviewReason: "REFUND_OUTCOME_UNKNOWN",
      refundClaimToken: null,
      refundNextAttemptAt: null,
    });
    const events = await eventsOf(payment.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "REFUND_EXHAUSTED", actorId: null, fromStatus: "REFUND_PENDING", toStatus: "REQUIRES_REVIEW" });

    await processDueRefunds({ provider });
    expect(provider.refundPayment).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    expect(await eventsOf(payment.id)).toHaveLength(1);
    await expect(refundPayment(payment.id, asAdmin(), undefined, { provider })).rejects.toMatchObject({ statusCode: 409 });
  });

  it("waits for a live claim to lapse before exhausting, and bounds each run", async () => {
    const live = await refundPendingFixture({
      refundAttemptCount: MAX_ATTEMPTS,
      refundClaimToken: "last-worker",
      refundClaimExpiresAt: new Date(Date.now() + 60_000),
    });
    expect(await exhaustRefunds()).toBe(0);
    expect((await load(live.payment.id)).status).toBe(PaymentStatus.REFUND_PENDING);

    for (let i = 0; i < 4; i++) await refundPendingFixture({ refundAttemptCount: MAX_ATTEMPTS });
    expect(await exhaustRefunds(2)).toBe(2);
    expect(await exhaustRefunds(2)).toBe(2);
    expect(await exhaustRefunds(2)).toBe(0);
  });

  it("writes one exhaustion event per refund when two runs race", async () => {
    const rows = [];
    for (let i = 0; i < 3; i++) rows.push(await refundPendingFixture({ refundAttemptCount: MAX_ATTEMPTS }));

    const [a, b] = await Promise.all([exhaustRefunds(), exhaustRefunds()]);

    expect(a + b).toBe(3);
    for (const r of rows) expect(await eventsOf(r.payment.id)).toHaveLength(1);
  });

  it("handles at most the limit, oldest first, and is safe with two workers at once", async () => {
    const rows = [];
    for (let i = 0; i < 5; i++) {
      rows.push(await refundPendingFixture({ refundAttemptCount: 1, refundNextAttemptAt: minutesAgo(50 - i * 10) }));
    }
    const bounded = new FakeProvider();
    expect((await processDueRefunds({ provider: bounded, limit: 2 })).attempted).toBe(2);
    expect(bounded.refundInputs.map((i) => i.paymentId)).toEqual([rows[0].payment.id, rows[1].payment.id]);

    // two workers over the remaining three (one provider, so refund ids stay unique)
    const provider = bounded;
    provider.refundPayment.mockClear();
    provider.refundInputs.length = 0;
    const release = gate();
    provider.refundScript.push(async () => {
      await release.opened;
      return { status: "REFUNDED", stripeRefundId: "re_slow" };
    });
    const first = processDueRefunds({ provider });
    await until(() => provider.refundPayment.mock.calls.length === 1);
    await processDueRefunds({ provider }); // takes the others, skips the one held
    release.open();
    await first;

    expect(provider.refundPayment).toHaveBeenCalledTimes(3);
    expect(new Set(provider.refundInputs.map((i) => i.paymentId)).size).toBe(3);
    const settled = [];
    for (const r of rows) {
      const row = await load(r.payment.id);
      settled.push([row.status, row.reviewReason, (await types(r.payment.id)).join()]);
    }
    expect(settled).toEqual(rows.map(() => [PaymentStatus.REFUNDED, null, "REFUND_COMPLETED"]));
  });

  it("isolates a failing refund from the rest", async () => {
    await refundPendingFixture({ refundAttemptCount: 1, refundNextAttemptAt: minutesAgo(20) });
    const second = await refundPendingFixture({ refundAttemptCount: 1, refundNextAttemptAt: minutesAgo(10) });
    const provider = new FakeProvider();
    // calls 1 and 2 are the exhaustion and due selections; call 3 is the first refund's claim
    const original = prisma.$queryRaw.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
    let calls = 0;
    jest.spyOn(prisma, "$queryRaw").mockImplementation(((...args: unknown[]) =>
      ++calls === 3 ? Promise.reject(new Error("synthetic")) : original(...args)) as never);
    jest.spyOn(console, "error").mockImplementation(() => undefined);

    expect(await processDueRefunds({ provider })).toMatchObject({ attempted: 2, failed: 1 });
    expect((await load(second.payment.id)).status).toBe(PaymentStatus.REFUNDED);
  });

  it("recovers an interrupted claim with the same key and leaves a live claim alone", async () => {
    const dead = await refundPendingFixture({
      refundAttemptCount: 1,
      refundClaimToken: "dead-worker",
      refundClaimExpiresAt: minutesAgo(1),
      refundNextAttemptAt: minutesAgo(1),
      refundFirstAttemptAt: minutesAgo(5),
    });
    const live = await refundPendingFixture({
      refundAttemptCount: 1,
      refundClaimToken: "live-worker",
      refundClaimExpiresAt: new Date(Date.now() + 60_000),
      refundNextAttemptAt: minutesAgo(1),
      refundFirstAttemptAt: minutesAgo(1),
    });
    const provider = new FakeProvider();

    await processDueRefunds({ provider });

    expect(provider.refundInputs.map((i) => i.idempotencyKey)).toEqual([refundKeyFor(dead.payment.id, 1)]);
    expect((await load(dead.payment.id)).status).toBe(PaymentStatus.REFUNDED);
    expect(await load(live.payment.id)).toMatchObject({ status: PaymentStatus.REFUND_PENDING, refundClaimToken: "live-worker" });
  });

  it("finds a refund that succeeded after a pending answer instead of replaying the cached one", async () => {
    // a provider replays its first answer for a key, so a refund first seen pending is looked up
    const { payment, user } = await refundPendingFixture({ refundAttemptCount: 1, refundNextAttemptAt: minutesAgo(1) });
    const provider = new FakeProvider();
    provider.reconcileRefundResult = { status: "REFUNDED", stripeRefundId: "re_settled" };

    const result = await recoverRefund(payment.id, { provider });

    expect(result).toMatchObject({ status: PaymentStatus.REFUNDED, stripeRefundId: "re_settled" });
    expect(provider.refundPayment).not.toHaveBeenCalled();
    expect(await types(payment.id)).toEqual(["REFUND_COMPLETED"]);
    expect(await refundNotices(user.id)).toBe(1);
  });

  it("does not look first on the very first attempt, and replays the same key when nothing is found", async () => {
    const first = await paidFixture();
    const p1 = new FakeProvider();
    p1.alwaysUnknownRefund();
    await refundPayment(first.payment.id, asAdmin(), undefined, { provider: p1 });
    expect(p1.reconcileRefund).not.toHaveBeenCalled();

    await makeRefundDue(first.payment.id);
    await recoverRefund(first.payment.id, { provider: p1 });
    expect(p1.reconcileRefund).toHaveBeenCalledTimes(1);
    expect(p1.refundInputs.map((i) => i.idempotencyKey)).toEqual([
      refundKeyFor(first.payment.id, 1),
      refundKeyFor(first.payment.id, 1),
    ]);
  });

  describe("past the replay window", () => {
    const old = () =>
      refundPendingFixture({
        refundAttemptCount: 1,
        refundFirstAttemptAt: new Date(Date.now() - 24 * 3_600_000),
        refundNextAttemptAt: minutesAgo(1),
      });

    it("never replays the refund and finalizes only a verified succeeded refund", async () => {
      const { payment, user } = await old();
      const provider = new FakeProvider();
      provider.reconcileRefundResult = { status: "REFUNDED", stripeRefundId: "re_found" };

      const result = await recoverRefund(payment.id, { provider });

      expect(provider.refundPayment).not.toHaveBeenCalled();
      expect(provider.reconcileRefund).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ status: PaymentStatus.REFUNDED, stripeRefundId: "re_found" });
      expect(await types(payment.id)).toEqual(["REFUND_COMPLETED"]);
      expect(await refundNotices(user.id)).toBe(1);
    });

    it("sends an unresolved lookup to review, never to PAID or a new charge of the key", async () => {
      const { payment } = await old();
      const provider = new FakeProvider();

      const result = await recoverRefund(payment.id, { provider });

      expect(provider.refundPayment).not.toHaveBeenCalled();
      expect(result).toMatchObject({ status: PaymentStatus.REQUIRES_REVIEW, reviewReason: "REFUND_OUTCOME_UNKNOWN" });
      expect(await types(payment.id)).toEqual(["REFUND_REVIEW"]);
    });

    it("keeps the claim when the lookup itself fails", async () => {
      const { payment } = await old();
      const provider = new FakeProvider();
      provider.reconcileRefund.mockRejectedValue(new Error("synthetic"));
      jest.spyOn(console, "error").mockImplementation(() => undefined);

      expect((await recoverRefund(payment.id, { provider })).status).toBe(PaymentStatus.REFUND_PENDING);
      expect(provider.refundPayment).not.toHaveBeenCalled();
    });
  });

  it("never touches refunds it does not own, or charges", async () => {
    const base = { refundAttemptCount: MAX_ATTEMPTS + 2, refundNextAttemptAt: minutesAgo(5) };
    const rows = [
      await refundPendingFixture({ ...base, refundProtocol: null }), // not keyed refunding
      await paidFixture({ ...base }),
      await paymentFixture({ attemptCount: 1, nextAttemptAt: minutesAgo(5) }), // a charge, due
      await refundReviewFixture(),
    ];
    const before = await Promise.all(rows.map((r) => load(r.payment.id)));
    const provider = new FakeProvider();

    expect(await processDueRefunds({ provider })).toEqual({ exhausted: 0, attempted: 0, failed: 0 });

    expect(provider.refundPayment).not.toHaveBeenCalled();
    expect(await Promise.all(rows.map((r) => load(r.payment.id)))).toEqual(before);
    expect(await prisma.paymentEvent.count()).toBe(0);
  });
});

describe("stale workers", () => {
  const staleResults = [
    ["a refund", { status: "REFUNDED", stripeRefundId: "re_stale" }],
    ["a rejection", { status: "REJECTED", failureReason: "synthetic" }],
    ["a conflict", { status: "CONFLICT", failureReason: "synthetic" }],
  ] as const;

  async function staleWorker(id: string, result: (typeof staleResults)[number][1]) {
    const stale = new FakeProvider();
    const release = gate();
    stale.refundScript.push(async () => {
      await release.opened;
      return result;
    });
    const slow = recoverRefund(id, { provider: stale });
    await until(() => stale.refundPayment.mock.calls.length === 1);
    return { release, slow };
  }

  it.each(staleResults)("cannot record %s over a newer result", async (_label, staleResult) => {
    const { payment, user } = await refundPendingFixture({ refundAttemptCount: 1, refundNextAttemptAt: minutesAgo(1) });
    const { release, slow } = await staleWorker(payment.id, staleResult);

    await expireRefundClaim(payment.id);
    await recoverRefund(payment.id, { provider: new FakeProvider() }); // a newer worker finishes first
    release.open();
    await slow;

    expect(await load(payment.id)).toMatchObject({ status: PaymentStatus.REFUNDED, stripeRefundId: "re_fake_1" });
    expect(await types(payment.id)).toEqual(["REFUND_COMPLETED"]);
    expect(await refundNotices(user.id)).toBe(1);
  });

  it.each(staleResults)("cannot record %s over a newer claim still in flight", async (_label, staleResult) => {
    const { payment, user } = await refundPendingFixture({ refundAttemptCount: 1, refundNextAttemptAt: minutesAgo(1) });
    const { release: staleRelease, slow: slowStale } = await staleWorker(payment.id, staleResult);

    await expireRefundClaim(payment.id);
    const fresh = new FakeProvider();
    const freshRelease = gate();
    fresh.refundScript.push(async () => {
      await freshRelease.opened;
      return { status: "REFUNDED", stripeRefundId: "re_fresh" };
    });
    const slowFresh = recoverRefund(payment.id, { provider: fresh });
    await until(() => fresh.refundPayment.mock.calls.length === 1);
    const newerToken = (await load(payment.id)).refundClaimToken;

    staleRelease.open();
    await slowStale;
    expect(await load(payment.id)).toMatchObject({
      status: PaymentStatus.REFUND_PENDING,
      refundClaimToken: newerToken,
      stripeRefundId: null,
    });
    expect(await refundNotices(user.id)).toBe(0);
    expect(await eventsOf(payment.id)).toHaveLength(0);

    freshRelease.open();
    await slowFresh;
    expect(await load(payment.id)).toMatchObject({ status: PaymentStatus.REFUNDED, stripeRefundId: "re_fresh" });
    expect(await refundNotices(user.id)).toBe(1);
  });

  it.each(staleResults)("cannot record %s over an exhausted refund", async (_label, staleResult) => {
    const { payment, user } = await refundPendingFixture({
      refundAttemptCount: MAX_ATTEMPTS - 1,
      refundNextAttemptAt: minutesAgo(1),
    });
    const { release, slow } = await staleWorker(payment.id, staleResult);
    await prisma.payment.update({ where: { id: payment.id }, data: { refundClaimExpiresAt: minutesAgo(1) } });

    expect(await exhaustRefunds()).toBe(1);
    release.open();
    await slow;

    expect(await load(payment.id)).toMatchObject({
      status: PaymentStatus.REQUIRES_REVIEW,
      reviewReason: "REFUND_OUTCOME_UNKNOWN",
      stripeRefundId: null,
    });
    expect(await types(payment.id)).toEqual(["REFUND_EXHAUSTED"]);
    expect(await refundNotices(user.id)).toBe(0);
  });
});

describe("resolving an unknown refund outcome", () => {
  /** A refund the mock provider really made, so it can verify it. */
  async function realRefund(id: string, pi: string, generation = 1, amountCents = 500) {
    const result = await paymentProvider.refundPayment({
      paymentId: id,
      stripePaymentIntentId: pi,
      amountCents,
      currency: "USD",
      idempotencyKey: `${refundKeyFor(id, generation)}:${amountCents}`,
      generation,
    });
    if (result.status !== "REFUNDED") throw new Error("synthetic refund failed");
    return result.stripeRefundId;
  }

  it("marks the payment refunded once the provider confirms that exact refund", async () => {
    const { payment, user } = await refundReviewFixture();
    const refundId = await realRefund(payment.id, payment.stripePaymentIntentId!);
    const refund = jest.spyOn(paymentProvider, "refundPayment");

    const res = await post(`${payment.id}/resolve`, { outcome: "REFUNDED", providerReference: refundId, note: "seen in dashboard" });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: PaymentStatus.REFUNDED, stripeRefundId: refundId });
    expect(refund).not.toHaveBeenCalled(); // resolving never refunds
    const [event] = await eventsOf(payment.id);
    expect(event).toMatchObject({
      type: "RESOLVE_REFUNDED",
      actorId: adminId,
      fromStatus: "REQUIRES_REVIEW",
      toStatus: "REFUNDED",
      providerReference: refundId,
      note: "seen in dashboard",
    });
    expect(await refundNotices(user.id)).toBe(1);
    expect(await load(payment.id)).toMatchObject({ stripePaymentIntentId: payment.stripePaymentIntentId, reviewReason: null });
  });

  it.each([
    ["a refund the provider does not know", async () => "re_unknown"],
    ["another payment's refund", async () => realRefund(crypto.randomUUID(), "pi_elsewhere")],
  ])("refuses %s and changes nothing", async (_label, reference) => {
    const { payment, user } = await refundReviewFixture();
    const before = await load(payment.id);

    const res = await post(`${payment.id}/resolve`, { outcome: "REFUNDED", providerReference: await reference(), note: "x" });

    expect(res.status).toBe(409);
    expect(await load(payment.id)).toEqual(before);
    expect(await eventsOf(payment.id)).toHaveLength(0);
    expect(await refundNotices(user.id)).toBe(0);
  });

  it("refuses a refund of a different amount, charge or generation", async () => {
    const { payment } = await refundReviewFixture();
    const wrongAmount = await realRefund(payment.id, payment.stripePaymentIntentId!, 1, 499);
    const wrongCharge = await realRefund(payment.id, "pi_another_charge");
    const wrongGeneration = await realRefund(payment.id, payment.stripePaymentIntentId!, 2);
    for (const providerReference of [wrongAmount, wrongCharge, wrongGeneration]) {
      expect((await post(`${payment.id}/resolve`, { outcome: "REFUNDED", providerReference, note: "x" })).status).toBe(409);
    }
    expect((await load(payment.id)).status).toBe(PaymentStatus.REQUIRES_REVIEW);
  });

  it("does not ask the provider about payments that are not unknown refund outcomes", async () => {
    const verify = jest.spyOn(paymentProvider, "verifyRefund");
    for (const make of [
      () => refundPendingFixture(),
      () => paidFixture(),
      () => unknownOutcomeFixture(), // an unknown CHARGE outcome is not a refund outcome
      () => unpricedFixture(),
      () => refundReviewFixture({ refundProtocol: null }),
    ]) {
      const { payment } = await make();
      const res = await post(`${payment.id}/resolve`, { outcome: "REFUNDED", providerReference: "re_x", note: "x" });
      expect(res.status).toBe(409);
    }
    expect(verify).not.toHaveBeenCalled();
  });

  it("cannot be done through the charge actions", async () => {
    const { payment } = await refundReviewFixture();
    const before = await load(payment.id);
    const verifyCharge = jest.spyOn(paymentProvider, "verifyCharge");
    const charge = jest.spyOn(paymentProvider, "chargePayment");
    await prisma.pricingRule.create({ data: { billingType: "PER_MINUTE", rateCents: 30 } });

    for (const body of [
      { outcome: "PAID", providerReference: "pi_x", note: "x" },
      { outcome: "PRICE" },
      { outcome: "WAIVE", note: "x" },
    ]) {
      expect((await post(`${payment.id}/resolve`, body)).status).toBe(409);
    }
    expect((await post(`${payment.id}/retry`, {})).status).toBe(409);

    expect(verifyCharge).not.toHaveBeenCalled();
    expect(charge).not.toHaveBeenCalled();
    expect(await load(payment.id)).toEqual(before);
    expect(await eventsOf(payment.id)).toHaveLength(0);
  });

  it("refuses a refund id already recorded on another payment", async () => {
    await paidFixture({ status: PaymentStatus.REFUNDED, stripeRefundId: "re_taken", refundedAt: new Date(), refundGeneration: 1 });
    const { payment } = await refundReviewFixture();
    jest.spyOn(paymentProvider, "verifyRefund").mockResolvedValue({ status: "VERIFIED" });

    const res = await post(`${payment.id}/resolve`, { outcome: "REFUNDED", providerReference: "re_taken", note: "x" });

    expect(res.status).toBe(409);
    expect((await load(payment.id)).status).toBe(PaymentStatus.REQUIRES_REVIEW);
    expect(await eventsOf(payment.id)).toHaveLength(0);
  });

  it("settles once, with one event and one notification, when two resolves race", async () => {
    const { payment, user } = await refundReviewFixture();
    const refundId = await realRefund(payment.id, payment.stripePaymentIntentId!);
    const body = { outcome: "REFUNDED", providerReference: refundId, note: "x" };

    const results = await Promise.all([post(`${payment.id}/resolve`, body), post(`${payment.id}/resolve`, body)]);

    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await eventsOf(payment.id)).toHaveLength(1);
    expect(await refundNotices(user.id)).toBe(1);
  });

  it("has no way to declare an unknown refund as not refunded", async () => {
    const { payment } = await refundReviewFixture({ refundFirstAttemptAt: minutesAgo(60 * 72) });
    for (const body of [
      { outcome: "NOT_REFUNDED", note: "x" },
      { outcome: "PAID", providerReference: "pi_x", note: "x", confirm: true },
      { outcome: "FAILED", note: "x" },
    ]) {
      expect((await post(`${payment.id}/resolve`, body)).status).toBe(400);
    }
    // nor can a new refund be started
    expect((await post(`${payment.id}/refund`)).status).toBe(409);
    expect((await load(payment.id)).status).toBe(PaymentStatus.REQUIRES_REVIEW);
  });

  it("is admin only", async () => {
    const { payment } = await refundReviewFixture();
    const res = await post(`${payment.id}/resolve`, { outcome: "REFUNDED", providerReference: "re_x", note: "x" }, customerToken);
    expect(res.status).toBe(403);
  });
});

describe("database protections", () => {
  it("make a refunded payment final, with its charge and refund references fixed", async () => {
    const { payment } = await paidFixture();
    await refundPayment(payment.id, asAdmin(), undefined, { provider: new FakeProvider() });

    for (const data of [
      { status: PaymentStatus.PAID },
      { status: PaymentStatus.FAILED },
      { refundedAt: null },
      { refundGeneration: 0 },
      { stripeRefundId: null },
      { stripeRefundId: "re_other" },
      { stripePaymentIntentId: null },
      { stripePaymentIntentId: "pi_other" },
    ]) {
      await expect(prisma.payment.update({ where: { id: payment.id }, data })).rejects.toThrow();
    }
    expect(await load(payment.id)).toMatchObject({ status: PaymentStatus.REFUNDED, stripeRefundId: "re_fake_1" });
  });

  it("keep the original charge reference fixed while paid, being refunded, or in refund review", async () => {
    for (const make of [() => paidFixture(), () => refundPendingFixture(), () => refundReviewFixture()]) {
      const { payment } = await make();
      for (const stripePaymentIntentId of [null, "pi_other"]) {
        await expect(prisma.payment.update({ where: { id: payment.id }, data: { stripePaymentIntentId } })).rejects.toThrow();
      }
      // writing it back unchanged is not a change
      await expect(
        prisma.payment.update({ where: { id: payment.id }, data: { stripePaymentIntentId: payment.stripePaymentIntentId } }),
      ).resolves.toBeTruthy();
    }
  });

  it("leave a charge that is still being settled free to move on", async () => {
    const pending = await paymentFixture();
    await expect(
      prisma.payment.update({ where: { id: pending.payment.id }, data: { stripePaymentIntentId: "pi_new" } }),
    ).resolves.toBeTruthy();
    const declined = await paymentFixture({ status: PaymentStatus.FAILED, stripePaymentIntentId: "pi_declined" });
    await expect(
      prisma.payment.update({ where: { id: declined.payment.id }, data: { stripePaymentIntentId: null } }),
    ).resolves.toBeTruthy();
  });

  it("allow one payment per refund reference, and reject inconsistent refund state", async () => {
    await paidFixture({ status: PaymentStatus.REFUNDED, stripeRefundId: "re_one", refundedAt: new Date(), refundGeneration: 1 });
    const other = await paidFixture();
    await expect(
      prisma.payment.update({ where: { id: other.payment.id }, data: { stripeRefundId: "re_one" } }),
    ).rejects.toThrow();

    const claimOnPaid = prisma.payment.update({
      where: { id: other.payment.id },
      data: { refundClaimToken: "t", refundClaimExpiresAt: new Date() },
    });
    await expect(claimOnPaid).rejects.toThrow(); // a refund claim exists only while REFUND_PENDING
    await expect(
      prisma.payment.update({ where: { id: other.payment.id }, data: { refundClaimExpiresAt: new Date() } }),
    ).rejects.toThrow(); // a token and its lease go together
    await expect(
      prisma.payment.update({ where: { id: other.payment.id }, data: { status: PaymentStatus.REFUND_PENDING } }),
    ).rejects.toThrow(); // no refund generation yet
    await expect(
      prisma.payment.update({ where: { id: other.payment.id }, data: { refundAttemptCount: -1 } }),
    ).rejects.toThrow();
    expect(await load(other.payment.id)).toMatchObject({ status: PaymentStatus.PAID });
  });
});
