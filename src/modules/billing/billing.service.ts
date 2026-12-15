/**
 * Billing service talks to database
 */
import {
  BillingType,
  PaymentEventType,
  PaymentReviewReason,
  PaymentStatus,
  PowerLevel,
  Prisma,
} from "@prisma/client";
import prisma from "../../config/prisma";
import { afterCommit } from "../../utils/afterCommit";
import { ApiError } from "../../utils/ApiError";
import { Actor, assertAdmin, loadActor } from "../../utils/actor";
import { runLockingTransaction } from "../../utils/chargerRowLock";
import { isLockTimeout } from "../../utils/dbErrors";
import {
  notifyPaymentPaid,
  notifyPaymentRefunded,
} from "../notifications/notifications.service";
import { ChargePaymentResult, paymentProvider, PaymentProvider } from "./payment.provider";
import {
  calculateAmountCents,
  findMatchingPricingRule,
  priceSession,
  priceUsage,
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

/** Provider attempts per generation, the inline check-out attempt included. */
export const MAX_ATTEMPTS = 5;
/** Generations per payment: the first charge plus admin retries after a definitive decline. */
export const MAX_GENERATIONS = 5;
/** After attempt n the next one is due at least 60s * 2^(n-1) later, up to the cap. */
export const BACKOFF_BASE_SECONDS = 60;
export const BACKOFF_CAP_SECONDS = 1800;
/** A keyed obligation nobody has claimed becomes due this long after its snapshot. */
export const INITIAL_DELAY_SECONDS = 120;
/** Most payments one recovery run handles, whatever the configuration says. */
export const MAX_RECOVERY_BATCH = 100;

/** The same key on every attempt of one payment generation. */
export const idempotencyKeyFor = (paymentId: string, generation: number) =>
  `ev-pay:${paymentId}:g${generation}`;

type Claim = { claimToken: string; chargeGeneration: number; reconcileOnly: boolean };

/**
 * Takes the payment for one worker, in one statement, using the database clock only. Wins only
 * for a PENDING, priced, keyed, non-zero payment with no live claim and attempts left, and only
 * when it is due: `respectSchedule: false` (the inline first attempt) is honoured only while the
 * payment has never been attempted. Due time and the attempt limit are checked here, atomically,
 * not just when candidates are selected. `reconcileOnly` is set when
 * the replay window is over: that claim may look for the charge but must not start one. Returns
 * null when there is nothing to claim or someone else holds it.
 */
async function claimPayment(
  paymentId: string,
  { respectSchedule }: { respectSchedule: boolean },
): Promise<Claim | null> {
  const rows = await prisma.$queryRaw<Claim[]>`
    UPDATE "Payment"
    SET "claimToken" = gen_random_uuid()::text,
        "claimExpiresAt" = clock_timestamp() + make_interval(secs => ${CLAIM_LEASE_SECONDS}::double precision),
        "nextAttemptAt" = clock_timestamp() + make_interval(secs => GREATEST(
          ${CLAIM_LEASE_SECONDS}::double precision,
          LEAST(${BACKOFF_BASE_SECONDS}::double precision * power(2::double precision, "attemptCount"), ${BACKOFF_CAP_SECONDS}::double precision))),
        "attemptCount" = "attemptCount" + 1,
        "firstAttemptAt" = COALESCE("firstAttemptAt", clock_timestamp()),
        "updatedAt" = clock_timestamp()
    WHERE id = ${paymentId}
      AND status = 'PENDING'
      AND "snapshotAt" IS NOT NULL
      AND "chargeProtocol" = ${CHARGE_PROTOCOL}
      AND "amountCents" > 0
      AND currency IS NOT NULL
      AND "attemptCount" < ${MAX_ATTEMPTS}
      AND ("claimToken" IS NULL OR "claimExpiresAt" <= clock_timestamp())
      AND (
        (NOT ${respectSchedule}::boolean AND "attemptCount" = 0)
        OR COALESCE("nextAttemptAt", "snapshotAt" + make_interval(secs => ${INITIAL_DELAY_SECONDS}::double precision)) <= clock_timestamp()
      )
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
      data: { ...changes, claimToken: null, claimExpiresAt: null, nextAttemptAt: null },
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
  options: { provider?: PaymentProvider; timeoutMs?: number; respectSchedule: boolean },
): Promise<PaymentObligation> {
  const provider = options.provider ?? paymentProvider;
  const claim = await claimPayment(paymentId, { respectSchedule: options.respectSchedule });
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
    // the first attempt of a new obligation: never due-gated, and only while unattempted
    return await runAttempt(payment.id, { ...options, respectSchedule: false });
  } catch {
    console.error("A charge attempt did not complete; the payment stays PENDING");
    return payment;
  }
}

/**
 * Recovers one payment whose claim expired (crash, lost response, ambiguous outcome). Same
 * claim rules and same idempotency key as the first attempt. Only a payment that is due, has
 * attempts left and has no live claim is taken; otherwise the current row comes back unchanged.
 */
export async function recoverPayment(
  paymentId: string,
  options: { provider?: PaymentProvider; timeoutMs?: number } = {},
): Promise<PaymentObligation> {
  return runAttempt(paymentId, { ...options, respectSchedule: true });
}

type RecoveryOptions = { limit?: number; provider?: PaymentProvider; timeoutMs?: number };

const boundedLimit = (limit?: number) =>
  Math.max(1, Math.min(Math.floor(limit ?? MAX_RECOVERY_BATCH), MAX_RECOVERY_BATCH));

/**
 * Moves payments that used all their attempts, and have no live claim, to review. At most `limit`
 * per run. Each is its own transaction in which the state change and its event commit together;
 * the conditional UPDATE has one winner, so concurrent runs write one event.
 */
export async function exhaustPayments(limit?: number): Promise<number> {
  const ids = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM "Payment"
    WHERE status = 'PENDING' AND "chargeProtocol" = ${CHARGE_PROTOCOL} AND "amountCents" > 0
      AND "attemptCount" >= ${MAX_ATTEMPTS}
      AND ("claimToken" IS NULL OR "claimExpiresAt" <= clock_timestamp())
    ORDER BY "updatedAt" ASC, id ASC
    LIMIT ${boundedLimit(limit)}`;

  let exhausted = 0;
  for (const { id } of ids) {
    try {
      const moved = await runLockingTransaction(async (tx) => {
        const rows = await tx.$queryRaw<{ chargeGeneration: number }[]>`
          UPDATE "Payment"
          SET status = 'REQUIRES_REVIEW', "reviewReason" = 'PROVIDER_OUTCOME_UNKNOWN',
              "claimToken" = NULL, "claimExpiresAt" = NULL, "nextAttemptAt" = NULL,
              "updatedAt" = clock_timestamp()
          WHERE id = ${id} AND status = 'PENDING' AND "chargeProtocol" = ${CHARGE_PROTOCOL}
            AND "attemptCount" >= ${MAX_ATTEMPTS}
            AND ("claimToken" IS NULL OR "claimExpiresAt" <= clock_timestamp())
          RETURNING "chargeGeneration"`;
        if (!rows[0]) return false;
        await tx.paymentEvent.create({
          data: {
            paymentId: id,
            type: PaymentEventType.EXHAUSTED,
            fromStatus: PaymentStatus.PENDING,
            toStatus: PaymentStatus.REQUIRES_REVIEW,
            generation: rows[0].chargeGeneration,
            note: `No settled outcome after ${MAX_ATTEMPTS} attempts`,
          },
        });
        return true;
      });
      if (moved) exhausted += 1;
    } catch {
      console.error("Could not move an exhausted payment to review; the next run retries");
    }
  }
  return exhausted;
}

/**
 * One recovery run, for the scheduler or an operator: exhausts, then retries due payments, each
 * bounded by `limit` (at most 100). Candidate selection is only a hint: the claim itself decides,
 * atomically, whether a payment is due, unclaimed and has attempts left, so several instances
 * may run this at once. A failure on one payment never stops the others.
 */
export async function processDuePayments(options: RecoveryOptions = {}) {
  const limit = boundedLimit(options.limit);
  const exhausted = await exhaustPayments(limit);

  const due = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM "Payment"
    WHERE status = 'PENDING' AND "chargeProtocol" = ${CHARGE_PROTOCOL} AND "snapshotAt" IS NOT NULL
      AND "amountCents" > 0 AND currency IS NOT NULL AND "attemptCount" < ${MAX_ATTEMPTS}
      AND ("claimToken" IS NULL OR "claimExpiresAt" <= clock_timestamp())
      AND COALESCE("nextAttemptAt", "snapshotAt" + make_interval(secs => ${INITIAL_DELAY_SECONDS}::double precision)) <= clock_timestamp()
    ORDER BY COALESCE("nextAttemptAt", "snapshotAt") ASC, id ASC
    LIMIT ${limit}`;

  let failed = 0;
  for (const { id } of due) {
    try {
      await recoverPayment(id, { provider: options.provider, timeoutMs: options.timeoutMs });
    } catch {
      failed += 1;
      console.error("Payment recovery failed for one payment; continuing with the rest");
    }
  }
  return { exhausted, attempted: due.length, failed };
}

// ---------------------------------------------------------------------------------------------
// Admin actions. Each is one transaction that re-reads the current role, locks the payment row,
// re-checks state, changes it with a conditional UPDATE and writes its audit event, so the event
// exists exactly when the change does. Provider calls happen before or after, never inside.
// ---------------------------------------------------------------------------------------------

const UNPRICED_REASONS: PaymentReviewReason[] = [
  PaymentReviewReason.NO_PRICING_RULE,
  PaymentReviewReason.MISSING_ENERGY,
  PaymentReviewReason.AMOUNT_OUT_OF_RANGE,
];

async function adminTransaction<T>(
  paymentId: string,
  actor: Actor,
  work: (tx: Prisma.TransactionClient, adminId: string) => Promise<T>,
): Promise<T> {
  try {
    return await runLockingTransaction(async (tx) => {
      const admin = await loadActor(tx, actor);
      assertAdmin(admin);
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "Payment" WHERE id = ${paymentId} FOR NO KEY UPDATE`;
      if (!locked[0]) throw new ApiError(404, "Payment not found");
      return work(tx, admin.id);
    });
  } catch (error) {
    if (isLockTimeout(error)) throw new ApiError(409, "This payment is being changed");
    throw error;
  }
}

const changed = () => new ApiError(409, "The payment changed; reload it and try again");

/**
 * Starts a new generation for a payment the provider definitively declined: a new idempotency
 * key, attempts reset, then one inline attempt. Only FAILED, keyed payments qualify. A payment
 * whose outcome is unknown never gets a new key. Payments written before keyed charging are
 * refused: a new key could not tell whether the old unkeyed charge went through.
 */
export async function retryPayment(paymentId: string, actor: Actor, note?: string) {
  const retried = await adminTransaction(paymentId, actor, async (tx, adminId) => {
    const row = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
    if (row.status !== PaymentStatus.FAILED) {
      throw new ApiError(409, "Only definitively declined (FAILED) payments can be retried");
    }
    if (row.chargeProtocol !== CHARGE_PROTOCOL || !row.snapshotAt || !row.amountCents || !row.currency) {
      throw new ApiError(409, "This payment was not charged with an idempotency key and cannot be retried");
    }
    if (row.chargeGeneration >= MAX_GENERATIONS) {
      throw new ApiError(409, "This payment has used all its retries");
    }

    const { count } = await tx.payment.updateMany({
      where: {
        id: paymentId,
        status: PaymentStatus.FAILED,
        chargeGeneration: row.chargeGeneration,
        claimToken: null,
      },
      data: {
        status: PaymentStatus.PENDING,
        chargeGeneration: { increment: 1 },
        attemptCount: 0,
        firstAttemptAt: null,
        nextAttemptAt: null,
        stripePaymentIntentId: null,
      },
    });
    if (count !== 1) throw changed();

    await tx.paymentEvent.create({
      data: {
        paymentId,
        actorId: adminId,
        type: PaymentEventType.RETRY,
        fromStatus: PaymentStatus.FAILED,
        toStatus: PaymentStatus.PENDING,
        generation: row.chargeGeneration + 1,
        providerReference: row.stripePaymentIntentId,
        note,
      },
    });
    return tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: paymentSelect });
  });

  // the provider is called only now, outside the transaction
  return chargeObligation(retried);
}

export type ResolveInput =
  | { outcome: "PAID"; providerReference: string; note: string }
  | { outcome: "PRICE"; note?: string }
  | { outcome: "WAIVE"; note: string };

/**
 * Settles a payment waiting for a person, with an audit event.
 * - PAID: for an unknown provider outcome. The provider must confirm that exact charge (payment,
 *   generation, amount, currency, succeeded) first; an administrator's word is not enough.
 * - PRICE: prices an unpriced payment from the usage it already recorded and the rules now in
 *   force; the amount is set once and the recorded usage is not touched.
 * - WAIVE: settles an unpriced payment at zero, with no provider call.
 * There is deliberately no "not charged" resolution: nothing here can show a charge never
 * happened, and an unknown outcome never gets a new key.
 */
export async function resolvePayment(
  paymentId: string,
  actor: Actor,
  input: ResolveInput,
  provider: PaymentProvider = paymentProvider,
) {
  if (input.outcome === "PAID") return resolveAsPaid(paymentId, actor, input, provider);
  return resolveUnpriced(paymentId, actor, input);
}

async function resolveAsPaid(
  paymentId: string,
  actor: Actor,
  input: Extract<ResolveInput, { outcome: "PAID" }>,
  provider: PaymentProvider,
) {
  // refuse early for a non-admin or an unsuitable payment, before asking the provider
  assertAdmin(await loadActor(prisma, actor));
  const before = await prisma.payment.findUnique({ where: { id: paymentId } });
  if (!before) throw new ApiError(404, "Payment not found");
  assertUnknownOutcome(before);

  const verified = await provider.verifyCharge({
    paymentId,
    generation: before.chargeGeneration,
    amountCents: before.amountCents!,
    currency: before.currency!,
    paymentIntentId: input.providerReference,
  });
  if (verified.status !== "VERIFIED") {
    throw new ApiError(409, `The provider could not confirm this charge: ${verified.reason}`);
  }

  let settled: PaymentObligation;
  try {
    settled = await adminTransaction(paymentId, actor, async (tx, adminId) => {
      const row = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
      assertUnknownOutcome(row);
      // the charge was verified for this generation and amount: it must still be the same row
      if (
        row.chargeGeneration !== before.chargeGeneration ||
        row.amountCents !== before.amountCents ||
        row.currency !== before.currency
      ) {
        throw changed();
      }
      const { count } = await tx.payment.updateMany({
        where: {
          id: paymentId,
          status: PaymentStatus.REQUIRES_REVIEW,
          reviewReason: PaymentReviewReason.PROVIDER_OUTCOME_UNKNOWN,
          chargeGeneration: row.chargeGeneration,
        },
        data: {
          status: PaymentStatus.PAID,
          reviewReason: null,
          stripePaymentIntentId: input.providerReference,
          paidAt: new Date(),
          nextAttemptAt: null,
        },
      });
      if (count !== 1) throw changed();
      await tx.paymentEvent.create({
        data: {
          paymentId,
          actorId: adminId,
          type: PaymentEventType.RESOLVE_PAID,
          fromStatus: PaymentStatus.REQUIRES_REVIEW,
          toStatus: PaymentStatus.PAID,
          generation: row.chargeGeneration,
          providerReference: input.providerReference,
          note: input.note,
        },
      });
      return tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: paymentSelect });
    });
  } catch (error) {
    // the charge id already belongs to another payment
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new ApiError(409, "That provider charge is already recorded on another payment");
    }
    throw error;
  }

  await afterCommit("payment notification", () =>
    notifyPaymentPaid(settled.userId, settled.id, settled.amountCents!, settled.currency!),
  );
  return settled;
}

function assertUnknownOutcome(row: {
  status: PaymentStatus;
  reviewReason: PaymentReviewReason | null;
  chargeProtocol: number | null;
  amountCents: number | null;
  currency: string | null;
}) {
  if (
    row.status !== PaymentStatus.REQUIRES_REVIEW ||
    row.reviewReason !== PaymentReviewReason.PROVIDER_OUTCOME_UNKNOWN ||
    row.chargeProtocol !== CHARGE_PROTOCOL ||
    !row.amountCents ||
    !row.currency
  ) {
    throw new ApiError(409, "Only a keyed payment with an unknown provider outcome can be resolved as paid");
  }
}

async function resolveUnpriced(
  paymentId: string,
  actor: Actor,
  input: Exclude<ResolveInput, { outcome: "PAID" }>,
) {
  const settled = await adminTransaction(paymentId, actor, async (tx, adminId) => {
    const row = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
    if (
      row.status !== PaymentStatus.REQUIRES_REVIEW ||
      row.amountCents !== null ||
      !row.reviewReason ||
      !UNPRICED_REASONS.includes(row.reviewReason) ||
      !row.snapshotAt
    ) {
      throw new ApiError(409, "Only an unpriced payment waiting for review can be priced or waived");
    }

    // what is set on the row; usage (duration, energy) and snapshotAt are never in it
    let data: Prisma.PaymentUncheckedUpdateManyInput;
    let type: PaymentEventType;
    let toStatus: PaymentStatus;
    if (input.outcome === "WAIVE") {
      type = PaymentEventType.WAIVED;
      toStatus = PaymentStatus.PAID;
      data = {
        amountCents: 0,
        currency: row.currency ?? "USD",
        status: PaymentStatus.PAID,
        reviewReason: null,
        paidAt: new Date(),
      };
    } else {
      if (row.durationMinutes === null) {
        throw new ApiError(409, "This payment recorded no usage to price");
      }
      const session = await tx.chargingSession.findUniqueOrThrow({
        where: { id: row.sessionId },
        select: { stationId: true, chargerId: true },
      });
      const charger = await tx.charger.findUniqueOrThrow({
        where: { id: session.chargerId },
        select: { powerLevel: true },
      });
      const price = priceUsage({
        rules: await tx.pricingRule.findMany({ where: { isActive: true } }),
        stationId: session.stationId,
        powerLevel: charger.powerLevel,
        durationMinutes: row.durationMinutes,
        kwhDelivered: row.kwhDelivered?.toNumber(),
      });
      if (price.reviewReason || price.amountCents === null || !price.currency) {
        throw new ApiError(409, `Still cannot be priced: ${price.reviewReason}`);
      }
      const free = price.amountCents === 0;
      type = PaymentEventType.PRICED;
      toStatus = free ? PaymentStatus.PAID : PaymentStatus.PENDING;
      data = {
        amountCents: price.amountCents,
        currency: price.currency,
        billingType: price.billingType,
        rateCents: price.rateCents,
        pricingRuleId: price.pricingRuleId,
        status: toStatus,
        reviewReason: null,
        paidAt: free ? new Date() : null,
        chargeProtocol: free ? null : CHARGE_PROTOCOL,
      };
    }

    // amountCents is still null only until the first pricing: this can happen once
    const { count } = await tx.payment.updateMany({
      where: {
        id: paymentId,
        status: PaymentStatus.REQUIRES_REVIEW,
        amountCents: null,
        reviewReason: row.reviewReason,
      },
      data,
    });
    if (count !== 1) throw changed();

    await tx.paymentEvent.create({
      data: {
        paymentId,
        actorId: adminId,
        type,
        fromStatus: PaymentStatus.REQUIRES_REVIEW,
        toStatus,
        generation: row.chargeGeneration,
        note: input.note,
      },
    });
    return tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: paymentSelect });
  });

  // a priced, non-zero payment is charged once now; zero-cost never reaches the provider
  return settled.status === PaymentStatus.PENDING ? chargeObligation(settled) : settled;
}

/**
 * The audit trail of a payment, oldest first
 */
export async function getPaymentEvents(paymentId: string) {
  const payment = await prisma.payment.findUnique({ where: { id: paymentId }, select: { id: true } });
  if (!payment) throw new ApiError(404, "Payment not found");
  return prisma.paymentEvent.findMany({
    where: { paymentId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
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
