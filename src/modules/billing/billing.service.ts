/**
 * Billing service talks to database
 */
import { BillingType, PaymentStatus, PowerLevel } from "@prisma/client";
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
  getSessionDurationMinutes,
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
 * Expected data for createPaymentForSession(data)
 */
type CreatePaymentForSessionInput = {
  sessionId: string;
  userId: string;
  reservationId: string;
  stationId: string;
  chargerId: string;
  startedAt: Date;
  endedAt: Date;
  kwhDelivered?: number;
};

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
 * Create and charge a payment for a completed charging session
 */
export async function createPaymentForSession(
  data: CreatePaymentForSessionInput,
) {
  // return existing payment if one was already created for this session
  const existingPayment = await prisma.payment.findUnique({
    where: { sessionId: data.sessionId },
    select: paymentSelect,
  });
  if (existingPayment) {
    return existingPayment;
  }

  // get charger by its id
  const charger = await prisma.charger.findUnique({
    where: { id: data.chargerId },
    select: {
      powerLevel: true,
    },
  });
  if (!charger) {
    throw new ApiError(404, "Charger not found");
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
    data.stationId,
    charger.powerLevel,
  );

  // calculate the duration of the session in minutes
  const durationMinutes = getSessionDurationMinutes(
    data.startedAt,
    data.endedAt,
  );

  // calculate the amount of the payment in cents
  const amountCents = calculateAmountCents({
    billingType: pricingRule.billingType,
    rateCents: pricingRule.rateCents,
    durationMinutes,
    kwhDelivered: data.kwhDelivered,
  });

  // get the user by its id
  const user = await prisma.user.findUnique({
    where: { id: data.userId },
    select: {
      email: true,
    },
  });
  if (!user) {
    throw new ApiError(404, "User not found");
  }

  // create pending payment record
  const payment = await prisma.payment.create({
    data: {
      sessionId: data.sessionId,
      userId: data.userId,
      reservationId: data.reservationId,
      amountCents,
      currency: pricingRule.currency,
      status: PaymentStatus.PENDING,
    },
    select: paymentSelect,
  });

  // charge payment through configured provider
  // in .env, we set to "mock" for testing
  const chargeResult = await paymentProvider.chargePayment({
    paymentId: payment.id,
    amountCents,
    currency: pricingRule.currency,
    userEmail: user.email,
  });

  // if the charge was successful, update the payment status to paid
  if (chargeResult.status === "PAID") {
    const paidPayment = await prisma.payment.update({
      where: { id: payment.id },
      data: {
        status: PaymentStatus.PAID,
        stripePaymentIntentId: chargeResult.stripePaymentIntentId,
        paidAt: new Date(),
      },
      select: paymentSelect,
    });

    // notify the user that their payment was paid
    await afterCommit("payment notification", () =>
      notifyPaymentPaid(
        paidPayment.userId,
        paidPayment.id,
        paidPayment.amountCents,
        paidPayment.currency,
      ),
    );

    return paidPayment;
  }

  // update payment status to failed if charge did not succeed
  return prisma.payment.update({
    where: { id: payment.id },
    data: {
      status: PaymentStatus.FAILED,
      stripePaymentIntentId: chargeResult.stripePaymentIntentId,
    },
    select: paymentSelect,
  });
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

  // refund the payment through configured provider
  // in .env, we set to "mock" for testing
  const refundResult = await paymentProvider.refundPayment({
    stripePaymentIntentId: payment.stripePaymentIntentId,
    amountCents: payment.amountCents,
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
    refundedPayment.amountCents,
    refundedPayment.currency,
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
