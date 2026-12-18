/**
 * Payment claims, leases and idempotency (Step 4b). Synthetic data, a scripted fake provider and
 * the process-local mock only: no network. The mock's replay memory is per process, so nothing
 * here proves idempotency across processes; that is the real provider's guarantee.
 */
import {
  ChargerStatus,
  ConnectorType,
  NotificationChannel,
  NotificationType,
  PaymentReviewReason,
  PaymentStatus,
  PowerLevel,
  BillingType,
} from "@prisma/client";
import prisma from "../src/config/prisma";
import {
  chargeObligation,
  idempotencyKeyFor,
  recoverPayment,
} from "../src/modules/billing/billing.service";
import {
  ChargePaymentInput,
  ChargePaymentResult,
  PaymentProvider,
  ReconcileResult,
  paymentProvider,
} from "../src/modules/billing/payment.provider";
import { checkInSession, checkOutSession } from "../src/modules/sessions/sessions.service";
import { createLockObserver } from "./support/dbLocks";
import { resetState } from "./support/resetState";

const observer = createLockObserver();

/** A scripted provider. Each charge call returns the next scripted result, or PAID. */
class FakeProvider implements PaymentProvider {
  inputs: ChargePaymentInput[] = [];
  reconciles: unknown[] = [];
  script: Array<() => Promise<ChargePaymentResult>> = [];
  reconcileResult: ReconcileResult = { status: "UNRESOLVED", reason: "synthetic" };
  private n = 0;

  chargePayment = jest.fn(async (input: ChargePaymentInput) => {
    this.inputs.push(input);
    const next = this.script.shift();
    return next
      ? next()
      : ({ status: "PAID", stripePaymentIntentId: `pi_fake_${++this.n}` } as ChargePaymentResult);
  });
  reconcileCharge = jest.fn(async (input: unknown) => {
    this.reconciles.push(input);
    return this.reconcileResult;
  });
  verifyCharge = jest.fn();
  refundPayment = jest.fn();
  reconcileRefund = jest.fn();
  verifyRefund = jest.fn();
}

const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
};

async function until(condition: () => boolean) {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(condition()).toBe(true);
}

/** A checked-in session priced at 30 cents per minute. */
async function charging(priced = true) {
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
  if (priced) {
    await prisma.pricingRule.create({ data: { billingType: BillingType.PER_MINUTE, rateCents: 30 } });
  }
  const actor = { id: user.id };
  const session = await checkInSession(reservation.id, actor);
  return {
    user,
    charger,
    checkOut: () => checkOutSession({ sessionId: session.id }, actor),
  };
}

/** A payment left PENDING by an ambiguous first attempt: claimed, with an unknown outcome. */
async function ambiguous() {
  const s = await charging();
  jest.spyOn(paymentProvider, "chargePayment").mockResolvedValue({ status: "UNKNOWN" });
  const { payment } = await s.checkOut();
  jest.restoreAllMocks();
  expect(payment.status).toBe(PaymentStatus.PENDING);
  return { ...s, id: payment.id };
}

const load = (id: string) => prisma.payment.findUniqueOrThrow({ where: { id } });
// the lease has lapsed and the backoff is over: recovery may take the payment
const expireClaim = (id: string) =>
  prisma.payment.update({
    where: { id },
    data: { claimExpiresAt: new Date(Date.now() - 1000), nextAttemptAt: new Date(Date.now() - 1000) },
  });
const ageFirstAttempt = (id: string, hours: number) =>
  prisma.payment.update({
    where: { id },
    data: { firstAttemptAt: new Date(Date.now() - hours * 3_600_000) },
  });
const paidNotices = (userId: string) =>
  // each notification is an IN_APP row plus an EMAIL row: count the logical notification once
  prisma.notification.count({
    where: { userId, type: NotificationType.PAYMENT_PAID, channel: NotificationChannel.IN_APP },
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

describe("claims", () => {
  it("are won by exactly one of several concurrent workers", async () => {
    const s = await ambiguous();
    await prisma.payment.update({
      where: { id: s.id },
      data: { claimToken: null, claimExpiresAt: null, nextAttemptAt: new Date(Date.now() - 1000) },
    });
    const provider = new FakeProvider();
    const release = gate();
    provider.script.push(async () => {
      await release.opened;
      return { status: "PAID", stripePaymentIntentId: "pi_one" };
    });

    const workers = Array.from({ length: 5 }, () => recoverPayment(s.id, { provider }));
    await until(() => provider.chargePayment.mock.calls.length >= 1);
    release.open();
    const results = await Promise.all(workers);

    expect(provider.chargePayment).toHaveBeenCalledTimes(1);
    // losers return the current row; none of them can carry a result other than the winner's
    for (const r of results) expect([null, "pi_one"]).toContain(r.stripePaymentIntentId);
    expect(await prisma.payment.count({ where: { attemptCount: 2 } })).toBe(1); // claimed once more, once
    expect(await load(s.id)).toMatchObject({ status: PaymentStatus.PAID, stripePaymentIntentId: "pi_one", claimToken: null });
    expect(await paidNotices(s.user.id)).toBe(1);
  });

  it("are not available while a lease is live, and then use the database clock", async () => {
    const s = await ambiguous();
    const provider = new FakeProvider();

    await recoverPayment(s.id, { provider });
    expect(provider.chargePayment).not.toHaveBeenCalled();

    // the lease is written by the database: about now + the lease, not a client time
    const row = await load(s.id);
    const [{ now }] = await prisma.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
    const left = row.claimExpiresAt!.getTime() - now.getTime();
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThanOrEqual(90_000);

    await expireClaim(s.id);
    await recoverPayment(s.id, { provider });
    expect(provider.chargePayment).toHaveBeenCalledTimes(1);
  });

  it("are refused by the database for inconsistent or settled rows", async () => {
    const s = await ambiguous();
    await expect(
      prisma.payment.update({ where: { id: s.id }, data: { claimExpiresAt: null } }),
    ).rejects.toThrow();
    await expect(
      prisma.payment.update({ where: { id: s.id }, data: { status: PaymentStatus.PAID } }),
    ).rejects.toThrow(); // a claim cannot outlive PENDING
  });
});

describe("ambiguous outcomes", () => {
  it("keep the same idempotency key and parameters when recovered after a lost response", async () => {
    const s = await charging();
    const first = new FakeProvider();
    first.script.push(async () => ({ status: "UNKNOWN", failureReason: "synthetic lost response" }));
    const { payment } = await checkOutWith(s, first);
    expect(payment.status).toBe(PaymentStatus.PENDING);
    expect(await paidNotices(s.user.id)).toBe(0);

    await expireClaim(payment.id);
    const second = new FakeProvider();
    const recovered = await recoverPayment(payment.id, { provider: second });

    expect(recovered.status).toBe(PaymentStatus.PAID);
    const [a, b] = [first.inputs[0], second.inputs[0]];
    expect(a.idempotencyKey).toBe(idempotencyKeyFor(payment.id, 1));
    expect(b).toEqual(a);
    expect(await paidNotices(s.user.id)).toBe(1);
  });

  it("treat a local timeout as UNKNOWN, not a decline, and ignore the late answer", async () => {
    const s = await ambiguous();
    await expireClaim(s.id);
    const provider = new FakeProvider();
    const release = gate();
    provider.script.push(async () => {
      await release.opened;
      return { status: "PAID", stripePaymentIntentId: "pi_late" };
    });

    const result = await recoverPayment(s.id, { provider, timeoutMs: 10 });
    expect(result.status).toBe(PaymentStatus.PENDING);
    release.open();
    await new Promise((r) => setTimeout(r, 20));

    const row = await load(s.id);
    expect(row.status).toBe(PaymentStatus.PENDING);
    expect(row.claimToken).not.toBeNull();
    expect(row.stripePaymentIntentId).toBeNull();
  });

  it.each([
    ["a provider that throws", async () => { throw new Error("synthetic"); }],
    ["a provider that reports UNKNOWN", async () => ({ status: "UNKNOWN" }) as ChargePaymentResult],
  ])("leave PENDING with the claim held for %s", async (_label, answer) => {
    const s = await charging();
    const provider = new FakeProvider();
    provider.script.push(answer);
    const { payment } = await checkOutWith(s, provider);
    expect(payment.status).toBe(PaymentStatus.PENDING);
    expect((await load(payment.id)).claimToken).not.toBeNull();
    await expectReleased(s.charger.id);
  });

  it("recover from a crash before finalization once the lease expires", async () => {
    const s = await ambiguous();
    // the crashed worker's claim is still live: nothing may charge yet
    const provider = new FakeProvider();
    await recoverPayment(s.id, { provider });
    expect(provider.chargePayment).not.toHaveBeenCalled();

    await expireClaim(s.id);
    expect((await recoverPayment(s.id, { provider })).status).toBe(PaymentStatus.PAID);
    expect(provider.chargePayment).toHaveBeenCalledTimes(1);
    expect((await load(s.id)).attemptCount).toBe(2);
  });
});

describe("stale workers", () => {
  it("cannot overwrite a newer result or notify twice", async () => {
    const s = await ambiguous();
    await expireClaim(s.id);
    const stale = new FakeProvider();
    const release = gate();
    stale.script.push(async () => {
      await release.opened;
      return { status: "PAID", stripePaymentIntentId: "pi_stale" };
    });
    const slow = recoverPayment(s.id, { provider: stale });
    await until(() => stale.chargePayment.mock.calls.length === 1);

    // its lease lapses and a newer worker finishes first
    await expireClaim(s.id);
    const fresh = new FakeProvider();
    fresh.script.push(async () => ({ status: "PAID", stripePaymentIntentId: "pi_fresh" }));
    await recoverPayment(s.id, { provider: fresh });
    release.open();
    const lateResult = await slow;

    expect(lateResult).toMatchObject({ status: PaymentStatus.PAID, stripePaymentIntentId: "pi_fresh" });
    expect(await load(s.id)).toMatchObject({ stripePaymentIntentId: "pi_fresh" });
    expect(await paidNotices(s.user.id)).toBe(1);
  });

  it("cannot turn a newer PAID into FAILED", async () => {
    const s = await ambiguous();
    await expireClaim(s.id);
    const stale = new FakeProvider();
    const release = gate();
    stale.script.push(async () => {
      await release.opened;
      return { status: "DECLINED", failureReason: "synthetic" };
    });
    const slow = recoverPayment(s.id, { provider: stale });
    await until(() => stale.chargePayment.mock.calls.length === 1);
    await expireClaim(s.id);
    await recoverPayment(s.id, { provider: new FakeProvider() });
    release.open();
    await slow;

    expect((await load(s.id)).status).toBe(PaymentStatus.PAID);
  });
});

describe("stale workers while a newer claim is still in flight", () => {
  it.each([
    ["a payment", { status: "PAID", stripePaymentIntentId: "pi_stale" } as ChargePaymentResult],
    ["a decline", { status: "DECLINED", failureReason: "synthetic" } as ChargePaymentResult],
    ["a conflict", { status: "CONFLICT", failureReason: "synthetic" } as ChargePaymentResult],
  ])("cannot record %s over the newer claim", async (_label, staleResult) => {
    const s = await ambiguous();
    await expireClaim(s.id);
    const stale = new FakeProvider();
    const staleGate = gate();
    stale.script.push(async () => {
      await staleGate.opened;
      return staleResult;
    });
    const slowStale = recoverPayment(s.id, { provider: stale });
    await until(() => stale.chargePayment.mock.calls.length === 1);

    // the stale lease lapses; a newer worker claims and is still waiting on the provider
    await expireClaim(s.id);
    const fresh = new FakeProvider();
    const freshGate = gate();
    fresh.script.push(async () => {
      await freshGate.opened;
      return { status: "PAID", stripePaymentIntentId: "pi_fresh" };
    });
    const slowFresh = recoverPayment(s.id, { provider: fresh });
    await until(() => fresh.chargePayment.mock.calls.length === 1);
    const newerToken = (await load(s.id)).claimToken;
    expect(newerToken).not.toBeNull();

    // the stale worker finishes first: nothing changes, nothing is sent
    staleGate.open();
    await slowStale;
    expect(await load(s.id)).toMatchObject({
      status: PaymentStatus.PENDING,
      claimToken: newerToken,
      stripePaymentIntentId: null,
    });
    expect(await paidNotices(s.user.id)).toBe(0);

    freshGate.open();
    await slowFresh;
    expect(await load(s.id)).toMatchObject({ status: PaymentStatus.PAID, stripePaymentIntentId: "pi_fresh" });
    expect(await paidNotices(s.user.id)).toBe(1);
  });
});

describe("definitive outcomes", () => {
  it("record a decline as FAILED and never retry it", async () => {
    const s = await charging();
    const provider = new FakeProvider();
    provider.script.push(async () => ({ status: "DECLINED", failureReason: "synthetic" }));
    const { payment } = await checkOutWith(s, provider);
    expect(payment.status).toBe(PaymentStatus.FAILED);
    expect((await load(payment.id)).claimToken).toBeNull();

    await recoverPayment(payment.id, { provider });
    expect(provider.chargePayment).toHaveBeenCalledTimes(1);
  });

  it("send a key reused with other parameters to review, never to another charge", async () => {
    const s = await charging();
    const provider = new FakeProvider();
    provider.script.push(async () => ({ status: "CONFLICT", failureReason: "synthetic" }));
    const { payment } = await checkOutWith(s, provider);
    expect(payment).toMatchObject({
      status: PaymentStatus.REQUIRES_REVIEW,
      reviewReason: PaymentReviewReason.PROVIDER_OUTCOME_UNKNOWN,
    });

    await recoverPayment(payment.id, { provider });
    expect(provider.chargePayment).toHaveBeenCalledTimes(1);
  });

  it("send a charge id already used by another payment to review", async () => {
    const other = await ambiguous();
    await prisma.payment.update({ where: { id: other.id }, data: { stripePaymentIntentId: "pi_taken" } });
    const s = await ambiguous();
    await expireClaim(s.id);
    const provider = new FakeProvider();
    provider.script.push(async () => ({ status: "PAID", stripePaymentIntentId: "pi_taken" }));

    expect((await recoverPayment(s.id, { provider })).status).toBe(PaymentStatus.REQUIRES_REVIEW);
    expect(await paidNotices(s.user.id)).toBe(0);
  });
});

describe("the replay window", () => {
  it("allows a replay inside it, with the same key", async () => {
    const s = await ambiguous();
    await ageFirstAttempt(s.id, 22);
    await expireClaim(s.id);
    const provider = new FakeProvider();

    await recoverPayment(s.id, { provider });
    expect(provider.chargePayment).toHaveBeenCalledTimes(1);
    expect(provider.reconcileCharge).not.toHaveBeenCalled();
  });

  it("never starts or replays a charge after it, and reconciles instead", async () => {
    const s = await ambiguous();
    await ageFirstAttempt(s.id, 24);
    await expireClaim(s.id);
    const provider = new FakeProvider();
    provider.reconcileResult = { status: "PAID", stripePaymentIntentId: "pi_found" };

    const result = await recoverPayment(s.id, { provider });

    expect(provider.chargePayment).not.toHaveBeenCalled();
    expect(provider.reconciles).toEqual([
      {
        paymentId: s.id,
        generation: 1,
        amountCents: result.amountCents,
        currency: "USD",
        idempotencyKey: idempotencyKeyFor(s.id, 1),
      },
    ]);
    expect(result).toMatchObject({ status: PaymentStatus.PAID, stripePaymentIntentId: "pi_found" });
    expect(await paidNotices(s.user.id)).toBe(1);
  });

  it("sends an unresolved reconciliation to review, never to a new charge", async () => {
    const s = await ambiguous();
    await ageFirstAttempt(s.id, 30);
    await expireClaim(s.id);
    const provider = new FakeProvider();

    const result = await recoverPayment(s.id, { provider });

    expect(provider.chargePayment).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      status: PaymentStatus.REQUIRES_REVIEW,
      reviewReason: PaymentReviewReason.PROVIDER_OUTCOME_UNKNOWN,
    });
    expect((await load(s.id)).claimToken).toBeNull();

    await recoverPayment(s.id, { provider });
    expect(provider.reconcileCharge).toHaveBeenCalledTimes(1);
  });

  it("keeps the claim when reconciliation itself fails", async () => {
    const s = await ambiguous();
    await ageFirstAttempt(s.id, 30);
    await expireClaim(s.id);
    const provider = new FakeProvider();
    provider.reconcileCharge.mockRejectedValue(new Error("synthetic"));

    expect((await recoverPayment(s.id, { provider })).status).toBe(PaymentStatus.PENDING);
    expect(provider.chargePayment).not.toHaveBeenCalled();
  });
});

describe("payments that are never claimed", () => {
  it("include zero-cost, unpriced, legacy and pre-keyed rows", async () => {
    const provider = new FakeProvider();
    const mk = async (data: Record<string, unknown>) => {
      const s = await charging();
      const session = await prisma.chargingSession.findFirstOrThrow({ where: { userId: s.user.id } });
      return prisma.payment.create({
        data: {
          sessionId: session.id,
          userId: s.user.id,
          reservationId: session.reservationId,
          ...data,
        } as never,
      });
    };
    const base = { amountCents: 500, currency: "USD", status: PaymentStatus.PENDING };
    const rows = [
      await mk({ ...base, snapshotAt: new Date() }), // PENDING, priced, but not keyed (4a era)
      await mk({ ...base }), // legacy: no snapshot
      await mk({ ...base, snapshotAt: new Date(), chargeProtocol: 1, amountCents: 0 }), // zero
      await mk({
        status: PaymentStatus.REQUIRES_REVIEW,
        reviewReason: PaymentReviewReason.NO_PRICING_RULE,
        amountCents: null,
        currency: null,
        snapshotAt: new Date(),
        chargeProtocol: 1,
      }),
    ];
    for (const row of rows) {
      const before = await load(row.id);
      await recoverPayment(row.id, { provider });
      expect(await load(row.id)).toEqual(before);
    }
    expect(provider.chargePayment).not.toHaveBeenCalled();
  });

  it("are not made keyed by check-out when free or unpriced", async () => {
    const s = await charging();
    const { payment } = await s.checkOut();
    const row = await load(payment.id);
    expect(row.chargeProtocol).toBe(1);

    await prisma.pricingRule.deleteMany();
    const unpriced = await charging(false);
    const result = await unpriced.checkOut();
    expect(result.payment.status).toBe(PaymentStatus.REQUIRES_REVIEW);
    expect((await load(result.payment.id)).chargeProtocol).toBeNull();
  });
});

describe("check-out", () => {
  it("charges once through the mock and exposes no claim data", async () => {
    const s = await charging();
    const charge = jest.spyOn(paymentProvider, "chargePayment");

    const { payment } = await s.checkOut();

    expect(charge).toHaveBeenCalledTimes(1);
    expect(charge.mock.calls[0][0].idempotencyKey).toBe(idempotencyKeyFor(payment.id, 1));
    expect(payment.status).toBe(PaymentStatus.PAID);
    expect(Object.keys(payment)).not.toEqual(
      expect.arrayContaining(["claimToken"]),
    );
    expect(JSON.stringify(payment)).not.toContain(s.user.email);
    expect(await paidNotices(s.user.id)).toBe(1);
  });

  it("does not charge twice when the inline path runs again for the same payment", async () => {
    const s = await charging();
    const { payment } = await s.checkOut();
    const charge = jest.spyOn(paymentProvider, "chargePayment");

    await chargeObligation(payment);
    await recoverPayment(payment.id);

    expect(charge).not.toHaveBeenCalled();
    expect(await paidNotices(s.user.id)).toBe(1);
  });
});

/** Check-out whose charge goes to a given provider, through the same inline path. */
async function checkOutWith(
  s: Awaited<ReturnType<typeof charging>>,
  provider: PaymentProvider,
) {
  // check-out charges with the configured provider; swap its behaviour for this call
  jest.spyOn(paymentProvider, "chargePayment").mockImplementation((i) => provider.chargePayment(i));
  const result = await s.checkOut();
  jest.restoreAllMocks();
  return result;
}

async function expectReleased(chargerId: string) {
  expect((await prisma.charger.findUniqueOrThrow({ where: { id: chargerId } })).status).toBe(
    ChargerStatus.AVAILABLE,
  );
}
