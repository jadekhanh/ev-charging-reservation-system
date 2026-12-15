import { randomUUID } from "crypto";
import Stripe from "stripe";
import { env } from "../../config/env";

/**
 * Input data for charging a payment. Everything but userEmail is part of the idempotency
 * fingerprint, and all of it comes from the immutable payment snapshot.
 */
export type ChargePaymentInput = {
  paymentId: string;
  amountCents: number;
  currency: string;
  userEmail: string;
  // stable per payment and generation: the same key is sent on every replay
  idempotencyKey: string;
  generation: number;
};

/**
 * Result of one charge request.
 * - PAID: the provider confirms the money was taken.
 * - DECLINED: the provider definitively refused; nothing was charged.
 * - UNKNOWN: no trustworthy answer (timeout, network, 5xx, in progress). The remote operation may
 *   still complete, so this is never a decline.
 * - CONFLICT: the key was already used with different parameters. Never retried automatically.
 */
export type ChargePaymentResult =
  | { status: "PAID"; stripePaymentIntentId: string }
  | { status: "DECLINED"; stripePaymentIntentId?: string; failureReason?: string }
  | { status: "UNKNOWN"; failureReason?: string }
  | { status: "CONFLICT"; failureReason?: string };

/**
 * What reconciliation must match before a charge counts as paid
 */
export type ReconcileInput = {
  paymentId: string;
  generation: number;
  amountCents: number;
  currency: string;
  idempotencyKey: string;
};

/**
 * Result of looking for a charge whose outcome is unknown. Only a single, fully matching,
 * successful charge is PAID. Anything else (none found, several, a mismatch, not succeeded,
 * search unavailable) is UNRESOLVED and needs a person: it must never lead to a new charge.
 */
export type ReconcileResult =
  | { status: "PAID"; stripePaymentIntentId: string }
  | { status: "UNRESOLVED"; reason: string };

/**
 * What an administrator's claim about a charge must match before a payment is marked PAID.
 */
export type VerifyChargeInput = {
  paymentId: string;
  generation: number;
  amountCents: number;
  currency: string;
  paymentIntentId: string;
};

/** VERIFIED only for a succeeded charge of exactly this payment, generation, amount and currency. */
export type VerifyChargeResult =
  | { status: "VERIFIED" }
  | { status: "UNVERIFIED"; reason: string };

/**
 * Input data for refunding a payment in full. All of it comes from the stored payment, never
 * from the request, and it is the same on every attempt of one refund generation.
 */
export type RefundPaymentInput = {
  paymentId: string;
  // the original charge: a refund without one cannot be made
  stripePaymentIntentId: string | null;
  amountCents: number;
  currency: string;
  // stable per payment and refund generation: the same key is sent on every replay
  idempotencyKey: string;
  generation: number;
};

/**
 * Result of one refund request.
 * - REFUNDED: the provider confirms a refund that succeeded, and it matches this payment.
 * - REJECTED: definitive evidence that this logical refund did not happen and cannot happen: the
 *   provider reports it failed or was canceled, a request error that creates no refund, or no
 *   charge reference to refund (nothing was sent). Only this may return a payment to PAID.
 * - UNKNOWN: no trustworthy answer, or a refund still pending (it may yet succeed or fail).
 * - CONFLICT: the key was reused with other parameters, or the answer does not match the payment.
 */
export type RefundPaymentResult =
  | { status: "REFUNDED"; stripeRefundId: string }
  | { status: "REJECTED"; failureReason?: string }
  | { status: "UNKNOWN"; failureReason?: string }
  | { status: "CONFLICT"; failureReason?: string };

/**
 * What a refund must match before it counts as this payment's refund
 */
export type RefundMatchInput = {
  paymentId: string;
  generation: number;
  paymentIntentId: string;
  amountCents: number;
  currency: string;
};

/**
 * Result of looking for a refund whose outcome is unknown. REFUNDED only for exactly one refund
 * that matches identity, original charge, generation, amount and currency and has succeeded.
 * Anything else (none, several, a mismatch, pending, failed, lookup failed) is UNRESOLVED and
 * needs a person: it never lets a new refund key be used.
 */
export type ReconcileRefundResult =
  | { status: "REFUNDED"; stripeRefundId: string }
  | { status: "UNRESOLVED"; reason: string };

export type VerifyRefundInput = RefundMatchInput & { refundId: string };

/**
 * Interface for a payment provider
 */
export interface PaymentProvider {
  chargePayment(input: ChargePaymentInput): Promise<ChargePaymentResult>;
  reconcileCharge(input: ReconcileInput): Promise<ReconcileResult>;
  verifyCharge(input: VerifyChargeInput): Promise<VerifyChargeResult>;
  refundPayment(input: RefundPaymentInput): Promise<RefundPaymentResult>;
  reconcileRefund(input: RefundMatchInput): Promise<ReconcileRefundResult>;
  verifyRefund(input: VerifyRefundInput): Promise<VerifyChargeResult>;
}

const refundFingerprint = (input: RefundMatchInput) =>
  JSON.stringify([
    input.paymentId,
    input.paymentIntentId,
    input.amountCents,
    input.currency.toLowerCase(),
    input.generation,
  ]);

/**
 * Mock payment provider for testing and local development.
 * Charges replay by idempotency key like Stripe's: the same key and parameters return the stored
 * result, the same key with other parameters is a CONFLICT. LIMITATION: the memory is per
 * process and is lost on restart, so it proves nothing about idempotency across processes or
 * restarts; real cross-process behaviour is the provider's, not the mock's.
 * Refunds replay the same way, so the same limits apply.
 */
export class MockPaymentProvider implements PaymentProvider {
  private charges = new Map<string, { fingerprint: string; result: ChargePaymentResult }>();
  private refunds = new Map<string, { fingerprint: string; result: RefundPaymentResult }>();

  async chargePayment(input: ChargePaymentInput): Promise<ChargePaymentResult> {
    const fingerprint = JSON.stringify([
      input.paymentId,
      input.amountCents,
      input.currency.toLowerCase(),
      input.generation,
    ]);
    const known = this.charges.get(input.idempotencyKey);
    if (known) {
      return known.fingerprint === fingerprint
        ? known.result
        : { status: "CONFLICT", failureReason: "Idempotency key reused with different parameters" };
    }
    const result: ChargePaymentResult = {
      status: "PAID",
      stripePaymentIntentId: `mock_pi_${randomUUID()}`,
    };
    this.charges.set(input.idempotencyKey, { fingerprint, result });
    return result;
  }

  async reconcileCharge(input: ReconcileInput): Promise<ReconcileResult> {
    const known = this.charges.get(input.idempotencyKey);
    if (known?.result.status === "PAID") {
      return { status: "PAID", stripePaymentIntentId: known.result.stripePaymentIntentId };
    }
    return { status: "UNRESOLVED", reason: "Mock provider has no record of this charge" };
  }

  // Only a charge this instance made itself can be verified (process-local memory).
  async verifyCharge(input: VerifyChargeInput): Promise<VerifyChargeResult> {
    const fingerprint = JSON.stringify([
      input.paymentId,
      input.amountCents,
      input.currency.toLowerCase(),
      input.generation,
    ]);
    for (const known of this.charges.values()) {
      if (
        known.fingerprint === fingerprint &&
        known.result.status === "PAID" &&
        known.result.stripePaymentIntentId === input.paymentIntentId
      ) {
        return { status: "VERIFIED" };
      }
    }
    return { status: "UNVERIFIED", reason: "Mock provider has no such charge" };
  }

  // Refunds replay by key like Stripe's. A refund needs the original charge reference.
  async refundPayment(input: RefundPaymentInput): Promise<RefundPaymentResult> {
    if (!input.stripePaymentIntentId) {
      return { status: "REJECTED", failureReason: "Missing original charge reference" };
    }
    const fingerprint = refundFingerprint({ ...input, paymentIntentId: input.stripePaymentIntentId });
    const known = this.refunds.get(input.idempotencyKey);
    if (known) {
      return known.fingerprint === fingerprint
        ? known.result
        : { status: "CONFLICT", failureReason: "Idempotency key reused with different parameters" };
    }
    const result: RefundPaymentResult = { status: "REFUNDED", stripeRefundId: `mock_re_${randomUUID()}` };
    this.refunds.set(input.idempotencyKey, { fingerprint, result });
    return result;
  }

  async reconcileRefund(input: RefundMatchInput): Promise<ReconcileRefundResult> {
    const fingerprint = refundFingerprint(input);
    for (const known of this.refunds.values()) {
      if (known.fingerprint === fingerprint && known.result.status === "REFUNDED") {
        return { status: "REFUNDED", stripeRefundId: known.result.stripeRefundId };
      }
    }
    return { status: "UNRESOLVED", reason: "Mock provider has no record of this refund" };
  }

  async verifyRefund(input: VerifyRefundInput): Promise<VerifyChargeResult> {
    const fingerprint = refundFingerprint(input);
    for (const known of this.refunds.values()) {
      if (
        known.fingerprint === fingerprint &&
        known.result.status === "REFUNDED" &&
        known.result.stripeRefundId === input.refundId
      ) {
        return { status: "VERIFIED" };
      }
    }
    return { status: "UNVERIFIED", reason: "Mock provider has no such refund" };
  }
}

/**
 * The part of the Stripe client used for charging, so tests can supply a fake. Nothing here
 * reaches the network unless the real client is injected.
 */
export type StripePaymentIntent = {
  id: string;
  status: string;
  amount?: number;
  currency?: string;
  metadata?: Record<string, string> | null;
};
export type StripeRefund = {
  id: string;
  status: string | null;
  amount?: number;
  currency?: string;
  payment_intent?: string | { id: string } | null;
  metadata?: Record<string, string> | null;
};
export interface StripeChargeClient {
  refunds: {
    create(
      params: Record<string, unknown>,
      options: { idempotencyKey: string; timeout: number; maxNetworkRetries: number },
    ): Promise<StripeRefund>;
    list(params: {
      payment_intent: string;
      limit: number;
    }): Promise<{ data: StripeRefund[]; has_more: boolean }>;
    retrieve(id: string): Promise<StripeRefund>;
  };
  paymentIntents: {
    create(
      params: Record<string, unknown>,
      options: { idempotencyKey: string; timeout: number; maxNetworkRetries: number },
    ): Promise<StripePaymentIntent>;
    retrieve(id: string): Promise<StripePaymentIntent>;
    search(params: {
      query: string;
      limit: number;
    }): Promise<{ data: StripePaymentIntent[]; has_more: boolean }>;
  };
}

// Local request timeout. It does not cancel anything Stripe already received.
const STRIPE_REQUEST_TIMEOUT_MS = 20_000;

type StripeErrorShape = {
  type?: string;
  code?: string;
  payment_intent?: { id?: string };
  message?: string;
};

/**
 * Stripe payment provider extends the PaymentProvider interface
 */
export class StripePaymentProvider implements PaymentProvider {
  // stripe object used to interact with Stripe API
  private stripe: Stripe;
  // narrower view of the same object (or a fake) for charging and reconciling
  private charges: StripeChargeClient;

  // takes the Stripe secret key, or a fake client for tests
  constructor(secretKey: string, charges?: StripeChargeClient) {
    this.stripe = new Stripe(secretKey);
    this.charges = charges ?? (this.stripe as unknown as StripeChargeClient);
  }

  // Creates a payment intent with a stable idempotency key. Only a card decline or a clearly
  // unpayable intent is a decline; every other failure is UNKNOWN, because Stripe may have
  // processed a request whose response never arrived.
  async chargePayment(input: ChargePaymentInput): Promise<ChargePaymentResult> {
    try {
      const paymentIntent = await this.charges.paymentIntents.create(
        {
          amount: input.amountCents,
          currency: input.currency.toLowerCase(),
          confirm: true,
          automatic_payment_methods: {
            enabled: true,
            allow_redirects: "never", // do not allow redirects to external pages
          },
          // identity for reconciliation; the email is deliberately not sent
          metadata: {
            paymentId: input.paymentId,
            generation: String(input.generation),
          },
        },
        {
          idempotencyKey: input.idempotencyKey,
          timeout: STRIPE_REQUEST_TIMEOUT_MS,
          maxNetworkRetries: 0,
        },
      );

      if (paymentIntent.status === "succeeded") {
        return { status: "PAID", stripePaymentIntentId: paymentIntent.id };
      }
      if (
        paymentIntent.status === "requires_payment_method" ||
        paymentIntent.status === "canceled"
      ) {
        return {
          status: "DECLINED",
          stripePaymentIntentId: paymentIntent.id,
          failureReason: `Payment intent status: ${paymentIntent.status}`,
        };
      }
      // processing, requires_action, ...: not settled, not refused
      return {
        status: "UNKNOWN",
        failureReason: `Payment intent status: ${paymentIntent.status}`,
      };
    } catch (error) {
      return classifyStripeError(error);
    }
  }

  // Looks for the charge of one payment and generation. PAID only for exactly one result whose
  // identity, amount, currency and status all match. Search is eventually consistent: finding
  // nothing proves nothing.
  async reconcileCharge(input: ReconcileInput): Promise<ReconcileResult> {
    let found: { data: StripePaymentIntent[]; has_more: boolean };
    try {
      found = await this.charges.paymentIntents.search({
        query: `metadata['paymentId']:'${input.paymentId}' AND metadata['generation']:'${input.generation}'`,
        limit: 10,
      });
    } catch {
      return { status: "UNRESOLVED", reason: "Provider search failed" };
    }

    // a result must be this payment and generation, whatever the query returned
    const matching = found.data.filter(
      (pi) =>
        pi.metadata?.paymentId === input.paymentId &&
        pi.metadata?.generation === String(input.generation),
    );
    if (found.has_more || matching.length !== found.data.length || matching.length > 1) {
      return { status: "UNRESOLVED", reason: "Ambiguous provider search results" };
    }
    if (matching.length === 0) {
      return { status: "UNRESOLVED", reason: "No charge found (search may lag)" };
    }
    const [pi] = matching;
    if (
      pi.status !== "succeeded" ||
      pi.amount !== input.amountCents ||
      pi.currency?.toLowerCase() !== input.currency.toLowerCase()
    ) {
      return { status: "UNRESOLVED", reason: "Found charge does not match the payment" };
    }
    return { status: "PAID", stripePaymentIntentId: pi.id };
  }

  // Fetches one intent by id and checks it is this payment's successful charge, whatever the
  // caller claims. A failed lookup is UNVERIFIED, never an assumption.
  async verifyCharge(input: VerifyChargeInput): Promise<VerifyChargeResult> {
    let pi: StripePaymentIntent;
    try {
      pi = await this.charges.paymentIntents.retrieve(input.paymentIntentId);
    } catch {
      return { status: "UNVERIFIED", reason: "Provider lookup failed" };
    }
    if (
      pi.id !== input.paymentIntentId ||
      pi.metadata?.paymentId !== input.paymentId ||
      pi.metadata?.generation !== String(input.generation) ||
      pi.status !== "succeeded" ||
      pi.amount !== input.amountCents ||
      pi.currency?.toLowerCase() !== input.currency.toLowerCase()
    ) {
      return { status: "UNVERIFIED", reason: "Charge does not match the payment" };
    }
    return { status: "VERIFIED" };
  }

  // Creates a full refund with a stable key. Only a succeeded refund that matches this payment is
  // REFUNDED. A pending refund is not: it may still fail, so it stays UNKNOWN and is looked at
  // again with the same key. Only definitive evidence of failure is REJECTED.
  async refundPayment(input: RefundPaymentInput): Promise<RefundPaymentResult> {
    if (!input.stripePaymentIntentId) {
      return { status: "REJECTED", failureReason: "Missing original charge reference" };
    }
    const match: RefundMatchInput = {
      paymentId: input.paymentId,
      generation: input.generation,
      paymentIntentId: input.stripePaymentIntentId,
      amountCents: input.amountCents,
      currency: input.currency,
    };
    try {
      const refund = await this.charges.refunds.create(
        {
          payment_intent: input.stripePaymentIntentId,
          amount: input.amountCents,
          metadata: { paymentId: input.paymentId, refundGeneration: String(input.generation) },
        },
        {
          idempotencyKey: input.idempotencyKey,
          timeout: STRIPE_REQUEST_TIMEOUT_MS,
          maxNetworkRetries: 0,
        },
      );
      if (refund.status === "succeeded") {
        return refundMatches(refund, match)
          ? { status: "REFUNDED", stripeRefundId: refund.id }
          : { status: "CONFLICT", failureReason: "Refund does not match the payment" };
      }
      if (refund.status === "failed" || refund.status === "canceled") {
        return { status: "REJECTED", failureReason: `Refund status: ${refund.status}` };
      }
      // pending, requires_action, anything else: not settled, not refused
      return { status: "UNKNOWN", failureReason: `Refund status: ${refund.status}` };
    } catch (error) {
      return classifyStripeRefundError(error);
    }
  }

  // Looks for this payment's refund among the refunds of its original charge. REFUNDED only for
  // exactly one result that matches identity, charge, generation, amount, currency and succeeded.
  async reconcileRefund(input: RefundMatchInput): Promise<ReconcileRefundResult> {
    let found: { data: StripeRefund[]; has_more: boolean };
    try {
      found = await this.charges.refunds.list({ payment_intent: input.paymentIntentId, limit: 100 });
    } catch {
      return { status: "UNRESOLVED", reason: "Provider refund lookup failed" };
    }
    // refunds of the same charge that belong to another generation are not this refund
    const ours = found.data.filter(
      (r) =>
        r.metadata?.paymentId === input.paymentId &&
        r.metadata?.refundGeneration === String(input.generation),
    );
    if (found.has_more) return { status: "UNRESOLVED", reason: "Too many refunds to check" };
    if (ours.length === 0) return { status: "UNRESOLVED", reason: "No matching refund found" };
    if (ours.length > 1) return { status: "UNRESOLVED", reason: "Ambiguous refunds found" };
    return refundMatches(ours[0], input)
      ? { status: "REFUNDED", stripeRefundId: ours[0].id }
      : { status: "UNRESOLVED", reason: "Found refund does not match the payment or has not succeeded" };
  }

  // Fetches one refund by id and checks it is this payment's succeeded refund.
  async verifyRefund(input: VerifyRefundInput): Promise<VerifyChargeResult> {
    let refund: StripeRefund;
    try {
      refund = await this.charges.refunds.retrieve(input.refundId);
    } catch {
      return { status: "UNVERIFIED", reason: "Provider lookup failed" };
    }
    return refund.id === input.refundId && refundMatches(refund, input)
      ? { status: "VERIFIED" }
      : { status: "UNVERIFIED", reason: "Refund does not match the payment or has not succeeded" };
  }
}

/**
 * A refund counts as this payment's only if identity (metadata), original charge, generation,
 * amount, currency and a succeeded status all match.
 */
function refundMatches(refund: StripeRefund, input: RefundMatchInput): boolean {
  const intent = typeof refund.payment_intent === "string" ? refund.payment_intent : refund.payment_intent?.id;
  return (
    refund.status === "succeeded" &&
    refund.metadata?.paymentId === input.paymentId &&
    refund.metadata?.refundGeneration === String(input.generation) &&
    intent === input.paymentIntentId &&
    refund.amount === input.amountCents &&
    refund.currency?.toLowerCase() === input.currency.toLowerCase()
  );
}

// Request errors for which Stripe creates no refund. Everything else is unknown, including
// charge_already_refunded: it may be this refund, made by an attempt whose answer was lost.
const DEFINITIVE_REFUND_ERROR_CODES = new Set(["charge_not_refundable", "refund_disputed_payment"]);

function classifyStripeRefundError(error: unknown): RefundPaymentResult {
  const e = (error ?? {}) as StripeErrorShape;
  const reason = typeof e.message === "string" ? e.message : "Stripe refund failed";
  if (e.type === "StripeIdempotencyError") {
    return e.code === "idempotency_key_in_use"
      ? { status: "UNKNOWN", failureReason: reason }
      : { status: "CONFLICT", failureReason: reason };
  }
  if (e.type === "StripeInvalidRequestError" && e.code && DEFINITIVE_REFUND_ERROR_CODES.has(e.code)) {
    return { status: "REJECTED", failureReason: reason };
  }
  return { status: "UNKNOWN", failureReason: reason };
}

// Maps a Stripe error to a charge result. Only a card error is a definitive decline.
function classifyStripeError(error: unknown): ChargePaymentResult {
  const e = (error ?? {}) as StripeErrorShape;
  const reason = typeof e.message === "string" ? e.message : "Stripe charge failed";
  if (e.type === "StripeCardError") {
    return { status: "DECLINED", stripePaymentIntentId: e.payment_intent?.id, failureReason: reason };
  }
  if (e.type === "StripeIdempotencyError") {
    // a concurrent request with the same key is still running: its outcome is not known yet
    return e.code === "idempotency_key_in_use"
      ? { status: "UNKNOWN", failureReason: reason }
      : { status: "CONFLICT", failureReason: reason };
  }
  // connection, timeout, rate limit, 5xx, and also rejected requests: not proof of no charge
  return { status: "UNKNOWN", failureReason: reason };
}

// Creates a new payment provider based on the environment configuration
export function createPaymentProvider(): PaymentProvider {
  // if the payment provider is Stripe and the secret key is set, return a new Stripe payment provider
  if (env.PAYMENT_PROVIDER === "stripe" && env.STRIPE_SECRET_KEY) {
    return new StripePaymentProvider(env.STRIPE_SECRET_KEY);
  }

  // otherwise, return a mock payment provider for testing
  return new MockPaymentProvider();
}

// Creates a new payment provider based on the environment configuration
export const paymentProvider = createPaymentProvider();
