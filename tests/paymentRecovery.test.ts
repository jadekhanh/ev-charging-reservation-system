/**
 * Payment recovery (Step 4c): due-time and attempt limits enforced in the claim, bounded batches,
 * exhaustion, multi-worker safety and exclusions. Synthetic rows and a scripted fake provider
 * only; time is moved by writing database timestamps, never by sleeping.
 */
import { NotificationChannel, NotificationType, PaymentStatus, UserRole } from "@prisma/client";
import prisma from "../src/config/prisma";
import {
  exhaustPayments,
  idempotencyKeyFor,
  MAX_ATTEMPTS,
  processDuePayments,
  recoverPayment,
  resolvePayment,
} from "../src/modules/billing/billing.service";
import {
  FakeProvider,
  createUser,
  eventsOf,
  gate,
  load,
  makeDue,
  minutesAgo,
  paymentFixture,
  until,
  unpricedFixture,
} from "./support/paymentFixtures";
import { resetState } from "./support/resetState";

beforeEach(async () => {
  await resetState();
});
afterEach(() => {
  jest.restoreAllMocks();
});

const secondsUntilNextAttempt = async (id: string) => {
  const [row] = await prisma.$queryRaw<{ secs: number }[]>`
    SELECT EXTRACT(EPOCH FROM ("nextAttemptAt" - clock_timestamp()))::float8 AS secs
    FROM "Payment" WHERE id = ${id}`;
  return row.secs;
};

describe("scheduling", () => {
  it("backs off exponentially, bounded below by the lease, using the database clock", async () => {
    const { payment } = await paymentFixture();
    const provider = new FakeProvider();
    provider.alwaysUnknown();

    // lease 90s dominates the first backoff (60s); then 120, 240, 480
    for (const expected of [90, 120, 240, 480]) {
      await processDuePayments({ provider });
      const secs = await secondsUntilNextAttempt(payment.id);
      expect(secs).toBeGreaterThan(expected - 10);
      expect(secs).toBeLessThanOrEqual(expected + 1); // millisecond storage rounding
      await makeDue(payment.id);
    }
    expect(provider.chargePayment).toHaveBeenCalledTimes(4);
  });

  it("does not claim a payment before it is due, even when asked directly", async () => {
    const { payment } = await paymentFixture({
      attemptCount: 1,
      nextAttemptAt: new Date(Date.now() + 10 * 60_000),
    });
    const provider = new FakeProvider();

    expect((await processDuePayments({ provider })).attempted).toBe(0);
    await recoverPayment(payment.id, { provider }); // bypasses selection: the claim itself refuses
    expect(provider.chargePayment).not.toHaveBeenCalled();
    expect((await load(payment.id)).attemptCount).toBe(1);
  });

  it("does not claim a payment that used all its attempts, even when due", async () => {
    const { payment } = await paymentFixture({ attemptCount: MAX_ATTEMPTS, nextAttemptAt: minutesAgo(5) });
    const provider = new FakeProvider();

    await recoverPayment(payment.id, { provider });
    expect(provider.chargePayment).not.toHaveBeenCalled();
    expect((await load(payment.id)).attemptCount).toBe(MAX_ATTEMPTS);
  });

  it("recovers a fresh obligation whose first attempt never happened, once it is old enough", async () => {
    const young = await paymentFixture({ snapshotAt: new Date() });
    const old = await paymentFixture({ snapshotAt: minutesAgo(3) });
    const provider = new FakeProvider();

    const result = await processDuePayments({ provider });

    expect(result.attempted).toBe(1);
    expect(provider.inputs.map((i) => i.paymentId)).toEqual([old.payment.id]);
    expect(provider.inputs[0].idempotencyKey).toBe(idempotencyKeyFor(old.payment.id, 1));
    expect((await load(young.payment.id)).status).toBe(PaymentStatus.PENDING);
    expect((await load(old.payment.id)).status).toBe(PaymentStatus.PAID);
  });

  it("recovers an interrupted claim with the same key and leaves a live claim alone", async () => {
    const dead = await paymentFixture({
      attemptCount: 1,
      claimToken: "dead-worker",
      claimExpiresAt: minutesAgo(1),
      nextAttemptAt: minutesAgo(1),
      firstAttemptAt: minutesAgo(5),
    });
    const live = await paymentFixture({
      attemptCount: 1,
      claimToken: "live-worker",
      claimExpiresAt: new Date(Date.now() + 60_000),
      nextAttemptAt: minutesAgo(1),
      firstAttemptAt: minutesAgo(1),
    });
    const provider = new FakeProvider();

    await processDuePayments({ provider });

    expect(provider.inputs.map((i) => i.idempotencyKey)).toEqual([idempotencyKeyFor(dead.payment.id, 1)]);
    expect((await load(dead.payment.id)).status).toBe(PaymentStatus.PAID);
    expect(await load(live.payment.id)).toMatchObject({ status: PaymentStatus.PENDING, claimToken: "live-worker" });
  });

  it("keeps the replay window: past it only reconciliation runs", async () => {
    const { payment } = await paymentFixture({
      attemptCount: 1,
      firstAttemptAt: new Date(Date.now() - 24 * 3_600_000),
      nextAttemptAt: minutesAgo(1),
    });
    const provider = new FakeProvider();

    await processDuePayments({ provider });

    expect(provider.chargePayment).not.toHaveBeenCalled();
    expect(provider.reconcileCharge).toHaveBeenCalledTimes(1);
    expect((await load(payment.id)).status).toBe(PaymentStatus.REQUIRES_REVIEW);
  });
});

describe("batches", () => {
  it("handle at most the limit, oldest due first", async () => {
    const rows = [];
    for (let i = 0; i < 5; i++) {
      rows.push(await paymentFixture({ attemptCount: 1, nextAttemptAt: minutesAgo(50 - i * 10) }));
    }
    const provider = new FakeProvider();

    expect((await processDuePayments({ provider, limit: 2 })).attempted).toBe(2);
    expect(provider.inputs.map((i) => i.paymentId)).toEqual([rows[0].payment.id, rows[1].payment.id]);

    expect((await processDuePayments({ provider, limit: 2 })).attempted).toBe(2);
    expect((await processDuePayments({ provider, limit: 2 })).attempted).toBe(1);
    expect(provider.chargePayment).toHaveBeenCalledTimes(5);
  });

  it("isolate a failing payment from the rest", async () => {
    await paymentFixture({ attemptCount: 1, nextAttemptAt: minutesAgo(20) });
    const second = await paymentFixture({ attemptCount: 1, nextAttemptAt: minutesAgo(10) });
    const provider = new FakeProvider();
    // calls 1 and 2 are the exhaustion and due selections; call 3 is the first payment's claim
    const original = prisma.$queryRaw.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
    let calls = 0;
    jest.spyOn(prisma, "$queryRaw").mockImplementation(((...args: unknown[]) =>
      ++calls === 3 ? Promise.reject(new Error("synthetic")) : original(...args)) as never);
    jest.spyOn(console, "error").mockImplementation(() => undefined);

    const result = await processDuePayments({ provider });

    expect(result).toMatchObject({ attempted: 2, failed: 1 });
    expect((await load(second.payment.id)).status).toBe(PaymentStatus.PAID);
  });

  it("are safe with two workers at once: every payment is charged exactly once", async () => {
    const rows = [];
    for (let i = 0; i < 3; i++) {
      rows.push(await paymentFixture({ attemptCount: 1, nextAttemptAt: minutesAgo(30 - i) }));
    }
    const provider = new FakeProvider();
    const release = gate();
    provider.script.push(async () => {
      await release.opened;
      return { status: "PAID", stripePaymentIntentId: "pi_slow" };
    });

    const first = processDuePayments({ provider }); // holds the oldest payment's claim
    await until(() => provider.chargePayment.mock.calls.length === 1);
    await processDuePayments({ provider }); // takes the other two, skips the held one
    release.open();
    await first;

    expect(provider.chargePayment).toHaveBeenCalledTimes(3);
    expect(new Set(provider.inputs.map((i) => i.paymentId)).size).toBe(3);
    for (const r of rows) expect((await load(r.payment.id)).status).toBe(PaymentStatus.PAID);
  });
});

describe("exhaustion", () => {
  it("uses the same key for all five attempts, then moves to review without a sixth", async () => {
    const { payment } = await paymentFixture();
    const provider = new FakeProvider();
    provider.alwaysUnknown();

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      expect((await processDuePayments({ provider })).attempted).toBe(1);
      await makeDue(payment.id);
    }
    const last = await processDuePayments({ provider });

    expect(last).toMatchObject({ attempted: 0, exhausted: 1 });
    expect(provider.chargePayment).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    expect(new Set(provider.inputs.map((i) => i.idempotencyKey))).toEqual(
      new Set([idempotencyKeyFor(payment.id, 1)]),
    );
    expect(await load(payment.id)).toMatchObject({
      status: PaymentStatus.REQUIRES_REVIEW,
      reviewReason: "PROVIDER_OUTCOME_UNKNOWN",
      claimToken: null,
      nextAttemptAt: null,
    });
    const events = await eventsOf(payment.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "EXHAUSTED", actorId: null, fromStatus: "PENDING", toStatus: "REQUIRES_REVIEW" });

    // nothing more happens
    await processDuePayments({ provider });
    expect(provider.chargePayment).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    expect(await eventsOf(payment.id)).toHaveLength(1);
  });

  it("waits for a live claim to lapse", async () => {
    const { payment } = await paymentFixture({
      attemptCount: MAX_ATTEMPTS,
      claimToken: "last-worker",
      claimExpiresAt: new Date(Date.now() + 60_000),
    });

    expect(await exhaustPayments()).toBe(0);
    expect((await load(payment.id)).status).toBe(PaymentStatus.PENDING);
  });

  it("is bounded per run", async () => {
    for (let i = 0; i < 4; i++) await paymentFixture({ attemptCount: MAX_ATTEMPTS });

    expect(await exhaustPayments(2)).toBe(2);
    expect(await exhaustPayments(2)).toBe(2);
    expect(await exhaustPayments(2)).toBe(0);
  });

  it("writes one event per payment when two runs race", async () => {
    const rows = [];
    for (let i = 0; i < 3; i++) rows.push(await paymentFixture({ attemptCount: MAX_ATTEMPTS }));

    const [a, b] = await Promise.all([exhaustPayments(), exhaustPayments()]);

    expect(a + b).toBe(3);
    for (const r of rows) expect(await eventsOf(r.payment.id)).toHaveLength(1);
  });
});

describe("exclusions", () => {
  it("never touch legacy, pre-keyed, zero-cost, unpriced, declined or settled payments", async () => {
    const base = { attemptCount: MAX_ATTEMPTS + 4, nextAttemptAt: minutesAgo(5) };
    const rows = [
      await paymentFixture({ ...base, snapshotAt: null, chargeProtocol: null }), // legacy
      await paymentFixture({ ...base, chargeProtocol: null }), // written before keyed charging
      await paymentFixture({ attemptCount: 0, chargeProtocol: null }), // pre-keyed, never attempted
      await paymentFixture({ amountCents: 0, status: PaymentStatus.PAID, paidAt: new Date(), chargeProtocol: null }),
      await paymentFixture({ status: PaymentStatus.FAILED }),
      await paymentFixture({ status: PaymentStatus.PAID, paidAt: new Date() }),
      await unpricedFixture(),
    ];
    const before = await Promise.all(rows.map((r) => load(r.payment.id)));
    const provider = new FakeProvider();

    const result = await processDuePayments({ provider });

    expect(result).toEqual({ exhausted: 0, attempted: 0, failed: 0 });
    expect(provider.chargePayment).not.toHaveBeenCalled();
    expect(await Promise.all(rows.map((r) => load(r.payment.id)))).toEqual(before);
    expect(await prisma.paymentEvent.count()).toBe(0);
  });

  it("keep the priced snapshot unchanged through recovery", async () => {
    const { payment } = await paymentFixture({ attemptCount: 1, nextAttemptAt: minutesAgo(1) });
    await processDuePayments({ provider: new FakeProvider() });

    const after = await load(payment.id);
    expect(after).toMatchObject({
      amountCents: payment.amountCents,
      currency: payment.currency,
      billingType: payment.billingType,
      rateCents: payment.rateCents,
      durationMinutes: payment.durationMinutes,
      snapshotAt: payment.snapshotAt,
    });
  });
});

describe("stale workers", () => {
  const paidNotices = (userId: string) =>
    prisma.notification.count({
      where: { userId, type: NotificationType.PAYMENT_PAID, channel: NotificationChannel.IN_APP },
    });

  it.each([
    ["a payment", { status: "PAID", stripePaymentIntentId: "pi_stale" } as const],
    ["a decline", { status: "DECLINED", failureReason: "synthetic" } as const],
    ["a conflict", { status: "CONFLICT", failureReason: "synthetic" } as const],
  ])("cannot record %s over an exhausted payment", async (_label, staleResult) => {
    // the fifth attempt is still in flight when its lease lapses and the payment is exhausted
    const { payment, user } = await paymentFixture({ attemptCount: MAX_ATTEMPTS - 1, nextAttemptAt: minutesAgo(1) });
    const stale = new FakeProvider();
    const release = gate();
    stale.script.push(async () => {
      await release.opened;
      return staleResult;
    });
    const slow = recoverPayment(payment.id, { provider: stale });
    await until(() => stale.chargePayment.mock.calls.length === 1);
    await prisma.payment.update({ where: { id: payment.id }, data: { claimExpiresAt: minutesAgo(1) } });

    expect(await exhaustPayments()).toBe(1);
    release.open();
    await slow;

    expect(await load(payment.id)).toMatchObject({
      status: PaymentStatus.REQUIRES_REVIEW,
      reviewReason: "PROVIDER_OUTCOME_UNKNOWN",
      stripePaymentIntentId: null,
    });
    expect(await eventsOf(payment.id)).toHaveLength(1);
    expect(await paidNotices(user.id)).toBe(0);
  });

  it("cannot overwrite a payment an administrator resolved after exhaustion", async () => {
    const admin = await createUser(UserRole.ADMIN);
    const { payment, user } = await paymentFixture({ attemptCount: MAX_ATTEMPTS - 1, nextAttemptAt: minutesAgo(1) });
    const stale = new FakeProvider();
    const release = gate();
    stale.script.push(async () => {
      await release.opened;
      return { status: "DECLINED", failureReason: "synthetic" };
    });
    const slow = recoverPayment(payment.id, { provider: stale });
    await until(() => stale.chargePayment.mock.calls.length === 1);
    await prisma.payment.update({ where: { id: payment.id }, data: { claimExpiresAt: minutesAgo(1) } });
    await exhaustPayments();

    const verifier = new FakeProvider();
    verifier.verifyResult = { status: "VERIFIED" };
    await resolvePayment(
      payment.id,
      { id: admin.id },
      { outcome: "PAID", providerReference: "pi_confirmed", note: "checked" },
      verifier,
    );
    release.open();
    await slow;

    expect(await load(payment.id)).toMatchObject({
      status: PaymentStatus.PAID,
      stripePaymentIntentId: "pi_confirmed",
    });
    expect((await eventsOf(payment.id)).map((e) => e.type)).toEqual(["EXHAUSTED", "RESOLVE_PAID"]);
    expect(await paidNotices(user.id)).toBe(1);
  });
});
