import { randomUUID } from "crypto";
import Stripe from "stripe";
import { env } from "../../config/env";

/**
 * Input data for charging a payment
 * Needs userEmail because Stripe requires it for payment intent metadata
 */
export type ChargePaymentInput = {
  paymentId: string;
  amountCents: number;
  currency: string;
  userEmail: string;
};

/**
 * Result of charging a payment
 * Does not need userEmail because charge response only needs to say if it is successful or not
 */
export type ChargePaymentResult = {
  status: "PAID" | "FAILED";
  stripePaymentIntentId?: string;
  failureReason?: string;
};

/**
 * Input data for refunding a payment
 * Does not need userEmail because refund response only needs intent id and amount
 */
export type RefundPaymentInput = {
  stripePaymentIntentId?: string | null;
  amountCents: number;
};

/**
 * Result of refunding a payment
 * Does not need userEmail because refund response only needs refund id and status
 */
export type RefundPaymentResult = {
  status: "REFUNDED" | "FAILED";
  stripeRefundId?: string;
  failureReason?: string;
};

/**
 * Interface for a payment provider
 */
export interface PaymentProvider {
  chargePayment(input: ChargePaymentInput): Promise<ChargePaymentResult>;
  refundPayment(input: RefundPaymentInput): Promise<RefundPaymentResult>;
}

/**
 * Mock payment provider for testing:
 * If charge payment, returns status "PAID" and a mock payment intent id
 * If refund payment, returns status "REFUNDED" and a mock refund id
 */
class MockPaymentProvider implements PaymentProvider {
  async chargePayment(
    _input: ChargePaymentInput,
  ): Promise<ChargePaymentResult> {
    return {
      status: "PAID",
      stripePaymentIntentId: `mock_pi_${randomUUID()}`,
    };
  }

  async refundPayment(
    _input: RefundPaymentInput,
  ): Promise<RefundPaymentResult> {
    return {
      status: "REFUNDED",
      stripeRefundId: `mock_re_${randomUUID()}`,
    };
  }
}

/**
 * Stripe payment provider extends the PaymentProvider interface
 */
class StripePaymentProvider implements PaymentProvider {
  // stripe object used to interact with Stripe API
  private stripe: Stripe;

  // constructor takes the Stripe secret key and creates a new Stripe object
  constructor(secretKey: string) {
    this.stripe = new Stripe(secretKey);
  }

  // Creates a new payment intent and returns the payment result
  // intent = record of a payment which includes the amount, currency, status, payment method, and metadata
  async chargePayment(input: ChargePaymentInput): Promise<ChargePaymentResult> {
    try {
      // create a new payment intent
      const paymentIntent = await this.stripe.paymentIntents.create({
        amount: input.amountCents,
        currency: input.currency.toLowerCase(),
        confirm: true,
        automatic_payment_methods: {
          enabled: true,
          allow_redirects: "never", // do not allow redirects to external pages
        },
        metadata: {
          paymentId: input.paymentId,
          userEmail: input.userEmail,
        },
      });

      // if the payment intent is successful, return the result
      if (paymentIntent.status === "succeeded") {
        return {
          status: "PAID",
          stripePaymentIntentId: paymentIntent.id,
        };
      }

      // if the payment intent is not successful, return the result
      return {
        status: "FAILED",
        stripePaymentIntentId: paymentIntent.id,
        failureReason: `Payment intent status: ${paymentIntent.status}`,
      };
    } catch (error) {
      return {
        status: "FAILED",
        failureReason:
          error instanceof Error ? error.message : "Stripe charge failed",
      };
    }
  }

  // Refunds a payment and returns the refund result
  async refundPayment(input: RefundPaymentInput): Promise<RefundPaymentResult> {
    // if the payment intent id is not provided, return a failure result
    if (!input.stripePaymentIntentId) {
      return {
        status: "FAILED",
        failureReason: "Missing Stripe payment intent id",
      };
    }

    try {
      // create a new refund
      const refund = await this.stripe.refunds.create({
        payment_intent: input.stripePaymentIntentId,
        amount: input.amountCents,
      });

      // if the refund is successful or pending, return the result
      if (refund.status === "succeeded" || refund.status === "pending") {
        return {
          status: "REFUNDED",
          stripeRefundId: refund.id,
        };
      }

      // if the refund is not successful or pending, return a failure result
      return {
        status: "FAILED",
        failureReason: `Refund status: ${refund.status}`,
      };
    } catch (error) {
      return {
        status: "FAILED",
        failureReason:
          error instanceof Error ? error.message : "Stripe refund failed",
      };
    }
  }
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
