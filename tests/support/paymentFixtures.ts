/**
 * Synthetic payment rows for recovery and admin tests: a user, station, charger, reservation and
 * completed session, plus a payment in whatever state a test needs. Nothing here calls a provider.
 */
import {
  ConnectorType,
  PaymentStatus,
  PowerLevel,
  Prisma,
  SessionStatus,
  UserRole,
} from "@prisma/client";
import jwt from "jsonwebtoken";
import { env } from "../../src/config/env";
import prisma from "../../src/config/prisma";
import {
  ChargePaymentInput,
  ChargePaymentResult,
  PaymentProvider,
  ReconcileRefundResult,
  ReconcileResult,
  RefundPaymentInput,
  RefundPaymentResult,
  VerifyChargeResult,
} from "../../src/modules/billing/payment.provider";

export const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

export async function createUser(role: UserRole = UserRole.CUSTOMER) {
  return prisma.user.create({
    data: { email: `user-${crypto.randomUUID()}@test.com`, passwordHash: "unused", role },
  });
}

export const tokenFor = (userId: string, role: UserRole) =>
  jwt.sign({ userId, role }, env.JWT_SECRET, { expiresIn: "1d" });

/**
 * A keyed, priced, PENDING payment that is due (snapshot 10 minutes old) unless overridden.
 * The session lasted two hours; the payment recorded 10 minutes of usage, so a test can tell
 * whether pricing used the recorded usage.
 */
export async function paymentFixture(overrides: Partial<Prisma.PaymentUncheckedCreateInput> = {}) {
  const user = await createUser();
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
      startTime: minutesAgo(180),
      endTime: minutesAgo(60),
    },
  });
  const session = await prisma.chargingSession.create({
    data: {
      reservationId: reservation.id,
      userId: user.id,
      chargerId: charger.id,
      stationId: station.id,
      startedAt: minutesAgo(180),
      endedAt: minutesAgo(60),
      status: SessionStatus.COMPLETED,
    },
  });
  const payment = await prisma.payment.create({
    data: {
      sessionId: session.id,
      userId: user.id,
      reservationId: reservation.id,
      amountCents: 500,
      currency: "USD",
      status: PaymentStatus.PENDING,
      billingType: "PER_MINUTE",
      rateCents: 50,
      durationMinutes: 10,
      snapshotAt: minutesAgo(10),
      chargeProtocol: 1,
      ...overrides,
    },
  });
  return { user, station, charger, reservation, session, payment };
}

/** A payment that waits for review because it could not be priced. */
export const unpricedFixture = (
  reviewReason: "NO_PRICING_RULE" | "MISSING_ENERGY" | "AMOUNT_OUT_OF_RANGE" = "NO_PRICING_RULE",
  overrides: Partial<Prisma.PaymentUncheckedCreateInput> = {},
) =>
  paymentFixture({
    status: PaymentStatus.REQUIRES_REVIEW,
    reviewReason,
    amountCents: null,
    currency: null,
    billingType: null,
    rateCents: null,
    chargeProtocol: null,
    ...overrides,
  });

/** A keyed, charged, refundable payment. */
export const paidFixture = (overrides: Partial<Prisma.PaymentUncheckedCreateInput> = {}) =>
  paymentFixture({
    status: PaymentStatus.PAID,
    paidAt: new Date(),
    attemptCount: 1,
    firstAttemptAt: minutesAgo(5),
    stripePaymentIntentId: `pi_original_${crypto.randomUUID()}`,
    ...overrides,
  });

/** A payment whose refund was requested and is being settled. */
export const refundPendingFixture = (overrides: Partial<Prisma.PaymentUncheckedCreateInput> = {}) =>
  paidFixture({
    status: PaymentStatus.REFUND_PENDING,
    refundGeneration: 1,
    refundRequestedAt: minutesAgo(10),
    refundProtocol: 1,
    ...overrides,
  });

/** A payment whose refund outcome is unknown and waits for a person. */
export const refundReviewFixture = (overrides: Partial<Prisma.PaymentUncheckedCreateInput> = {}) =>
  paidFixture({
    status: PaymentStatus.REQUIRES_REVIEW,
    reviewReason: "REFUND_OUTCOME_UNKNOWN",
    refundGeneration: 1,
    refundRequestedAt: minutesAgo(30),
    refundProtocol: 1,
    refundAttemptCount: 5,
    refundFirstAttemptAt: minutesAgo(20),
    ...overrides,
  });

/** Makes a refund due now: its lease lapsed and its backoff is over. */
export const makeRefundDue = (id: string) =>
  prisma.payment.update({
    where: { id },
    data: { refundClaimToken: null, refundClaimExpiresAt: null, refundNextAttemptAt: minutesAgo(1) },
  });

/** A payment whose charge outcome is unknown and waits for a person. */
export const unknownOutcomeFixture = (overrides: Partial<Prisma.PaymentUncheckedCreateInput> = {}) =>
  paymentFixture({
    status: PaymentStatus.REQUIRES_REVIEW,
    reviewReason: "PROVIDER_OUTCOME_UNKNOWN",
    attemptCount: 2,
    firstAttemptAt: minutesAgo(30),
    ...overrides,
  });

/** Makes a payment due now: its lease lapsed and its backoff is over. */
export const makeDue = (id: string) =>
  prisma.payment.update({
    where: { id },
    data: { claimToken: null, claimExpiresAt: null, nextAttemptAt: minutesAgo(1) },
  });

/** A scripted provider. Each charge returns the next scripted result, or PAID. */
export class FakeProvider implements PaymentProvider {
  inputs: ChargePaymentInput[] = [];
  script: Array<() => Promise<ChargePaymentResult>> = [];
  reconcileResult: ReconcileResult = { status: "UNRESOLVED", reason: "synthetic" };
  verifyResult: VerifyChargeResult = { status: "UNVERIFIED", reason: "synthetic" };
  private n = 0;

  chargePayment = jest.fn(async (input: ChargePaymentInput) => {
    this.inputs.push(input);
    const next = this.script.shift();
    return next
      ? next()
      : ({ status: "PAID", stripePaymentIntentId: `pi_fake_${++this.n}` } as ChargePaymentResult);
  });
  reconcileCharge = jest.fn(async () => this.reconcileResult);
  verifyCharge = jest.fn(async () => this.verifyResult);

  // refunds: scripted like charges; the default is a succeeded refund with a fresh id
  refundInputs: RefundPaymentInput[] = [];
  refundScript: Array<() => Promise<RefundPaymentResult>> = [];
  reconcileRefundResult: ReconcileRefundResult = { status: "UNRESOLVED", reason: "synthetic" };
  verifyRefundResult: VerifyChargeResult = { status: "UNVERIFIED", reason: "synthetic" };
  private r = 0;

  refundPayment = jest.fn(async (input: RefundPaymentInput) => {
    this.refundInputs.push(input);
    const next = this.refundScript.shift();
    return next
      ? next()
      : ({ status: "REFUNDED", stripeRefundId: `re_fake_${++this.r}` } as RefundPaymentResult);
  });
  reconcileRefund = jest.fn(async () => this.reconcileRefundResult);
  verifyRefund = jest.fn(async () => this.verifyRefundResult);

  /** Make every following refund an ambiguous outcome. */
  alwaysUnknownRefund() {
    this.refundPayment.mockImplementation(async (input: RefundPaymentInput) => {
      this.refundInputs.push(input);
      return { status: "UNKNOWN" } as RefundPaymentResult;
    });
  }

  /** Make every following charge an ambiguous outcome. */
  alwaysUnknown() {
    this.chargePayment.mockImplementation(async (input: ChargePaymentInput) => {
      this.inputs.push(input);
      return { status: "UNKNOWN" } as ChargePaymentResult;
    });
  }
}

export const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
};

export async function until(condition: () => boolean) {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(condition()).toBe(true);
}

export const load = (id: string) => prisma.payment.findUniqueOrThrow({ where: { id } });
export const eventsOf = (paymentId: string) =>
  prisma.paymentEvent.findMany({ where: { paymentId }, orderBy: { createdAt: "asc" } });
