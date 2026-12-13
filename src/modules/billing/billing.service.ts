/**
 * Billing service talks to database
 */
import {
  BillingType,
  PaymentStatus,
  PowerLevel,
  Prisma,
} from "@prisma/client";
import prisma from "../../config/prisma";
import { afterCommit } from "../../utils/afterCommit";
import { ApiError } from "../../utils/ApiError";
import {
  notifyPaymentPaid,
  notifyPaymentRefunded,
} from "../notifications/notifications.service";
import { paymentProvider } from "./payment.provider";
import {
  calculateAmountCents,
  findMatchingPricingRule,
  priceSession,
} from "./pricing.utils";

/**
 * Expected pricing rule output
 */
const pricingRuleSelect = {
  id: true,
  stationId: true,
  powerLevel: true,
  billingType: true,
  rateCents: true,
  currency: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
};

/**
 * Expected payment output
 */
const paymentSelect = {
  id: true,
  sessionId: true,
  userId: true,
  reservationId: true,
  amountCents: true,
  currency: true,
  status: true,
  billingType: true,
  rateCents: true,
  pricingRuleId: true,
  durationMinutes: true,
  kwhDelivered: true,
  reviewReason: true,
  stripePaymentIntentId: true,
  stripeRefundId: true,
  paidAt: true,
  refundedAt: true,
  createdAt: true,
  updatedAt: true,
};

/**
 * Expected data for createPricingRule(data) and updatePricingRule(data)
 */
type PricingRuleInput = {
  stationId?: string | null;
  powerLevel?: PowerLevel | null;
  billingType: BillingType;
  rateCents: number;
  currency?: string;
  isActive?: boolean;
};

/**
 * A completed session, as check-out stored it
 */
type BillableSession = {
  id: string;
  userId: string;
  reservationId: string;
  stationId: string;
  chargerId: string;
  startedAt: Date;
  endedAt: Date | null;
  kwhDelivered: Prisma.Decimal | null;
};

export type PaymentObligation = Prisma.PaymentGetPayload<{
  select: typeof paymentSelect;
}>;

/**
 * Get all pricing rules in ascending creation order
 */
export async function getAllPricingRules() {
  return prisma.pricingRule.findMany({
    select: pricingRuleSelect,
    orderBy: {
      createdAt: "asc",
    },
  });
}

/**
 * Get a pricing rule by its id
 */
export async function getPricingRuleById(id: string) {
  return prisma.pricingRule.findUnique({
    where: { id },
    select: pricingRuleSelect,
  });
}

/**
 * Create a new pricing rule
 */
export async function createPricingRule(data: PricingRuleInput) {
  return prisma.pricingRule.create({
    data: {
      stationId: data.stationId ?? null, // can be global rule
      powerLevel: data.powerLevel ?? null, // can apply to all power levels
      billingType: data.billingType,
      rateCents: data.rateCents,
      currency: data.currency ?? "USD", // default to USD
      isActive: data.isActive ?? true, // default to active
    },
    select: pricingRuleSelect,
  });
}

/**
 * Update an existing pricing rule
 */
export async function updatePricingRule(
  id: string,
  data: Partial<PricingRuleInput>,
) {
  return prisma.pricingRule.update({
    where: { id },
    data,
    select: pricingRuleSelect,
  });
}

/**
 * Delete a pricing rule by its id
 */
export async function deletePricingRule(id: string) {
  return prisma.pricingRule.delete({
    where: { id },
    select: pricingRuleSelect,
  });
}

/**
 * Get all payments in descending creation order
 */
export async function getAllPayments() {
  return prisma.payment.findMany({
    select: paymentSelect,
    orderBy: {
      createdAt: "desc",
    },
  });
}

/**
 * Get all payments belonging to a user in descending creation order
 */
export async function getPaymentsByUserId(userId: string) {
  return prisma.payment.findMany({
    where: { userId },
    select: paymentSelect,
    orderBy: {
      createdAt: "desc",
    },
  });
}

/**
 * Get a payment by its id
 */
export async function getPaymentById(id: string) {
  return prisma.payment.findUnique({
    where: { id },
    select: paymentSelect,
  });
}

/**
 * Records what a completed session owes, in the check-out transaction: both commit or neither.
 * A session that cannot be priced is recorded for review, so check-out never fails for it.
 * `created` is false for a row that was already there: it must not be charged automatically.
 */
export async function createPaymentObligation(
  tx: Prisma.TransactionClient,
  session: BillableSession,
): Promise<{ payment: PaymentObligation; created: boolean }> {
  // a row that is already there (written before obligations) is kept as it is
  const existing = await tx.payment.findUnique({
    where: { sessionId: session.id },
    select: paymentSelect,
  });
  if (existing) return { payment: existing, created: false };

  const charger = await tx.charger.findUniqueOrThrow({
    where: { id: session.chargerId },
    select: { powerLevel: true },
  });
  const price = priceSession({
    rules: await tx.pricingRule.findMany({ where: { isActive: true } }),
    stationId: session.stationId,
    powerLevel: charger.powerLevel,
    startedAt: session.startedAt,
    endedAt: session.endedAt!,
    kwhDelivered: session.kwhDelivered?.toNumber(),
  });

  // nothing to collect: settled without calling the provider
  const free = price.amountCents === 0;
  const now = new Date();

  const payment = await tx.payment.create({
    data: {
      sessionId: session.id,
      userId: session.userId,
      reservationId: session.reservationId,
      ...price,
      status: price.reviewReason
        ? PaymentStatus.REQUIRES_REVIEW
        : free
          ? PaymentStatus.PAID
          : PaymentStatus.PENDING,
      paidAt: free ? now : null,
      snapshotAt: now,
    },
    select: paymentSelect,
  });
  return { payment, created: true };
}

/**
 * One charge attempt for a new obligation, after check-out has committed. It never throws: if the
 * outcome is not recorded the payment stays PENDING. Only the check-out that created the
 * obligation may call this; retrying needs claims and idempotency keys, which do not exist yet.
 */
export async function chargeObligation(
  payment: PaymentObligation,
): Promise<PaymentObligation> {
  const { amountCents, currency } = payment;
  if (payment.status !== PaymentStatus.PENDING || !amountCents || !currency) {
    return payment;
  }

  let settled: PaymentObligation;
  try {
    const user = await prisma.user.findUniqueOrThrow({
      where: { id: payment.userId },
      select: { email: true },
    });

    // charge payment through configured provider
    // in .env, we set to "mock" for testing
    const chargeResult = await paymentProvider.chargePayment({
      paymentId: payment.id,
      amountCents,
      currency,
      userEmail: user.email,
    });
    const paid = chargeResult.status === "PAID";

    settled = await prisma.payment.update({
      where: { id: payment.id, status: PaymentStatus.PENDING },
      data: {
        status: paid ? PaymentStatus.PAID : PaymentStatus.FAILED,
        stripePaymentIntentId: chargeResult.stripePaymentIntentId,
        paidAt: paid ? new Date() : null,
      },
      select: paymentSelect,
    });
  } catch {
    console.error("A charge attempt did not complete; the payment stays PENDING");
    return payment;
  }

  if (settled.status === PaymentStatus.PAID) {
    // notify the user that their payment was paid
    await afterCommit("payment notification", () =>
      notifyPaymentPaid(settled.userId, settled.id, amountCents, currency),
    );
  }
  return settled;
}

/**
 * Refund a paid payment
 */
export async function refundPayment(paymentId: string) {
  // get the payment by its id
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
  });
  if (!payment) {
    throw new ApiError(404, "Payment not found");
  }

  // if the payment is not paid, throw an error
  if (payment.status !== PaymentStatus.PAID) {
    throw new ApiError(409, "Only paid payments can be refunded");
  }

  const { amountCents, currency } = payment;
  if (!amountCents || !currency) {
    throw new ApiError(409, "This payment has nothing to refund");
  }

  // refund the payment through configured provider
  // in .env, we set to "mock" for testing
  const refundResult = await paymentProvider.refundPayment({
    stripePaymentIntentId: payment.stripePaymentIntentId,
    amountCents,
  });

  // if the refund was not successful, throw an error
  if (refundResult.status !== "REFUNDED") {
    throw new ApiError(409, refundResult.failureReason ?? "Refund failed");
  }

  // update the payment status to refunded
  const refundedPayment = await prisma.payment.update({
    where: { id: payment.id },
    data: {
      status: PaymentStatus.REFUNDED,
      stripeRefundId: refundResult.stripeRefundId,
      refundedAt: new Date(),
    },
    select: paymentSelect,
  });

  // notify the user that their payment was refunded
  await notifyPaymentRefunded(
    refundedPayment.userId,
    refundedPayment.id,
    amountCents,
    currency,
  );

  return refundedPayment;
}

/**
 * Estimate the cost of a session before check-out
 */
export async function estimateSessionCost(input: {
  stationId: string;
  chargerId: string;
  durationMinutes: number;
  kwhDelivered?: number;
}) {
  // get the charger by its id
  const charger = await prisma.charger.findUnique({
    where: { id: input.chargerId },
    select: {
      powerLevel: true,
      stationId: true,
    },
  });
  if (!charger) {
    throw new ApiError(404, "Charger not found");
  }

  // if the charger does not belong to the station, throw an error
  if (charger.stationId !== input.stationId) {
    throw new ApiError(400, "Charger does not belong to this station");
  }

  // get all active pricing rules
  const pricingRules = await prisma.pricingRule.findMany({
    where: {
      isActive: true,
    },
  });

  // find the best matching pricing rule for this session based on station id and power level
  const pricingRule = findMatchingPricingRule(
    pricingRules,
    input.stationId,
    charger.powerLevel,
  );

  // calculate the amount of the payment in cents
  const amountCents = calculateAmountCents({
    billingType: pricingRule.billingType,
    rateCents: pricingRule.rateCents,
    durationMinutes: input.durationMinutes,
    kwhDelivered: input.kwhDelivered,
  });

  return {
    pricingRule,
    amountCents,
    currency: pricingRule.currency,
  };
}
