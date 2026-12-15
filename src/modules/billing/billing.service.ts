/**
 * Billing service talks to database
 */
import {
  BillingType,
  PaymentReviewReason,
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
import { ChargePaymentResult, paymentProvider, PaymentProvider } from "./payment.provider";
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
      // only a payment that will really be charged is claimable; free and review rows never are
      chargeProtocol: price.reviewReason || free ? null : CHARGE_PROTOCOL,
    },
    select: paymentSelect,
  });
  return { payment, created: true };
}

/** Marks obligations created with keyed, claimable charging (Step 4b). */
const CHARGE_PROTOCOL = 1;
/** A claim holds the payment this long, by the database clock. Longer than the provider timeout. */
export const CLAIM_LEASE_SECONDS = 90;
/** Local wait for the provider. A timeout is UNKNOWN: the remote operation may still complete. */
export const PROVIDER_TIMEOUT_MS = 20_000;
/**
 * Stripe keeps idempotency keys for at least 24h. A key is never replayed after this many hours
 * from the first attempt, because Stripe could treat it as new and charge again.
 */
export const REPLAY_WINDOW_HOURS = 23;

/** The same key on every attempt of one payment generation. */
export const idempotencyKeyFor = (paymentId: string, generation: number) =>
  `ev-pay:${paymentId}:g${generation}`;

type Claim = { claimToken: string; chargeGeneration: number; reconcileOnly: boolean };

/**
 * Takes the payment for one worker, in one statement, using the database clock only. Wins only
 * for a PENDING, priced, keyed, non-zero payment with no live claim. `reconcileOnly` is set when
 * the replay window is over: that claim may look for the charge but must not start one. Returns
 * null when there is nothing to claim or someone else holds it.
 */
async function claimPayment(paymentId: string): Promise<Claim | null> {
  const rows = await prisma.$queryRaw<Claim[]>`
    UPDATE "Payment"
    SET "claimToken" = gen_random_uuid()::text,
        "claimExpiresAt" = clock_timestamp() + make_interval(secs => ${CLAIM_LEASE_SECONDS}::double precision),
        "attemptCount" = "attemptCount" + 1,
        "firstAttemptAt" = COALESCE("firstAttemptAt", clock_timestamp()),
        "updatedAt" = clock_timestamp()
    WHERE id = ${paymentId}
      AND status = 'PENDING'
      AND "snapshotAt" IS NOT NULL
      AND "chargeProtocol" = ${CHARGE_PROTOCOL}
      AND "amountCents" > 0
      AND currency IS NOT NULL
      AND ("claimToken" IS NULL OR "claimExpiresAt" <= clock_timestamp())
    RETURNING "claimToken", "chargeGeneration",
      ("firstAttemptAt" <= clock_timestamp() - make_interval(hours => ${REPLAY_WINDOW_HOURS}::int)) AS "reconcileOnly"`;
  return rows[0] ?? null;
}

/**
 * Records a result only for the worker still holding the claim. A stale worker, whose claim was
 * replaced or whose payment was already settled, changes nothing: `won` is false and it must not
 * notify. A matching token is enough even if the lease has lapsed, because every attempt of a
 * payment asks the provider with the same key and so gets the same answer.
 */
async function finalizeClaim(
  paymentId: string,
  claimToken: string,
  data: Prisma.PaymentUncheckedUpdateManyInput,
): Promise<{ payment: PaymentObligation; won: boolean }> {
  const write = (changes: Prisma.PaymentUncheckedUpdateManyInput) =>
    prisma.payment.updateMany({
      where: { id: paymentId, claimToken, status: PaymentStatus.PENDING },
      data: { ...changes, claimToken: null, claimExpiresAt: null },
    });
  let count: number;
  try {
    ({ count } = await write(data));
  } catch (error) {
    // the provider's charge id is already on another payment: a person must look, not retry
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") {
      throw error;
    }
    ({ count } = await write(toReview));
  }
  const payment = await prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: paymentSelect,
  });
  return { payment, won: count === 1 };
}

const toReview = {
  status: PaymentStatus.REQUIRES_REVIEW,
  reviewReason: PaymentReviewReason.PROVIDER_OUTCOME_UNKNOWN,
} as const;

/** Waits for the provider, but not forever. A timeout is UNKNOWN, never a decline. */
async function withTimeout(
  work: Promise<ChargePaymentResult>,
  timeoutMs: number,
): Promise<ChargePaymentResult> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<ChargePaymentResult>((resolve) => {
    timer = setTimeout(
      () => resolve({ status: "UNKNOWN", failureReason: "Provider timed out locally" }),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([work.catch((): ChargePaymentResult => ({ status: "UNKNOWN" })), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One claimed attempt: claim, ask the provider outside any transaction, then record the result
 * conditionally. Returns the payment as it is afterwards. Used by check-out and by recovery.
 */
async function runAttempt(
  paymentId: string,
  options: { provider?: PaymentProvider; timeoutMs?: number },
): Promise<PaymentObligation> {
  const provider = options.provider ?? paymentProvider;
  const claim = await claimPayment(paymentId);
  if (!claim) {
    return prisma.payment.findUniqueOrThrow({ where: { id: paymentId }, select: paymentSelect });
  }

  const row = await prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: paymentSelect,
  });
  const { email } = await prisma.user.findUniqueOrThrow({
    where: { id: row.userId },
    select: { email: true },
  });
  const { amountCents, currency } = row;
  if (!amountCents || !currency) {
    // cannot happen for a claimed row; leave the claim to expire
    return row;
  }
  const idempotencyKey = idempotencyKeyFor(paymentId, claim.chargeGeneration);

  let settled: { payment: PaymentObligation; won: boolean };
  try {
    if (claim.reconcileOnly) {
      // replay window over: never start or replay a charge; only look for one
      const found = await provider.reconcileCharge({
        paymentId,
        generation: claim.chargeGeneration,
        amountCents,
        currency,
        idempotencyKey,
      });
      settled = await finalizeClaim(
        paymentId,
        claim.claimToken,
        found.status === "PAID"
          ? paidData(found.stripePaymentIntentId)
          : toReview,
      );
    } else {
      const result = await withTimeout(
        provider.chargePayment({
          paymentId,
          amountCents,
          currency,
          userEmail: email,
          idempotencyKey,
          generation: claim.chargeGeneration,
        }),
        options.timeoutMs ?? PROVIDER_TIMEOUT_MS,
      );
      if (result.status === "UNKNOWN") {
        // keep the claim: it expires and recovery replays the same key
        return row;
      }
      settled = await finalizeClaim(
        paymentId,
        claim.claimToken,
        result.status === "PAID"
          ? paidData(result.stripePaymentIntentId)
          : result.status === "DECLINED"
            ? { status: PaymentStatus.FAILED, stripePaymentIntentId: result.stripePaymentIntentId }
            : toReview,
      );
    }
  } catch {
    console.error("A charge attempt did not complete; the claim expires and may be recovered");
    return row;
  }

  const { payment, won } = settled;
  if (won && payment.status === PaymentStatus.PAID) {
    await afterCommit("payment notification", () =>
      notifyPaymentPaid(payment.userId, payment.id, amountCents, currency),
    );
  }
  return payment;
}

const paidData = (stripePaymentIntentId: string) => ({
  status: PaymentStatus.PAID,
  stripePaymentIntentId,
  paidAt: new Date(),
});

/**
 * Charge attempt for a new obligation, after check-out has committed. It never throws: if the
 * outcome is not recorded the payment stays PENDING. Zero-cost, review and legacy payments are
 * not claimable and come back unchanged. Ambiguous outcomes keep their claim until it expires;
 * recoverPayment retries them with the same idempotency key.
 */
export async function chargeObligation(
  payment: PaymentObligation,
  options: { provider?: PaymentProvider; timeoutMs?: number } = {},
): Promise<PaymentObligation> {
  if (payment.status !== PaymentStatus.PENDING) return payment;
  try {
    return await runAttempt(payment.id, options);
  } catch {
    console.error("A charge attempt did not complete; the payment stays PENDING");
    return payment;
  }
}

/**
 * Recovers one payment whose claim expired (crash, lost response, ambiguous outcome). Same
 * claim rules and same idempotency key as the first attempt. Nothing calls this yet: scheduling
 * and admin retry are Step 4c. A payment with a live claim is left alone.
 */
export async function recoverPayment(
  paymentId: string,
  options: { provider?: PaymentProvider; timeoutMs?: number } = {},
): Promise<PaymentObligation> {
  return runAttempt(paymentId, options);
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
