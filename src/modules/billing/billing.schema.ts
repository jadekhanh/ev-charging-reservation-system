import { BillingType, PowerLevel } from "@prisma/client";
import { z } from "zod";

/**
 * Field rules shared by create and update. Deliberately no defaults: Zod keeps a default through
 * .partial(), which would overwrite stored values on every partial update.
 */
const pricingRuleFields = z.object({
  stationId: z.uuid().nullable().optional(),
  powerLevel: z.enum(PowerLevel).nullable().optional(),
  billingType: z.enum(BillingType),
  rateCents: z.number().int().positive(),
  currency: z.string().length(3),
  isActive: z.boolean(),
});

/**
 * Schema for creating a pricing rule
 * Optional station id and power level can be null for global rules
 */
export const createPricingRuleSchema = pricingRuleFields.extend({
  currency: pricingRuleFields.shape.currency.default("USD"),
  isActive: pricingRuleFields.shape.isActive.default(true),
});

/**
 * Schema for updating a pricing rule
 * Allows partial updates to the pricing rule
 */
export const updatePricingRuleSchema = pricingRuleFields.partial();

/**
 * Schema for estimating the cost of a session
 * Must have a station id, charger id, duration minutes
 * May have kwh delivered, but must be positive
 */
export const estimateSessionCostSchema = z.object({
  stationId: z.uuid(),
  chargerId: z.uuid(),
  durationMinutes: z.coerce.number().int().positive(),
  kwhDelivered: z.coerce.number().positive().optional(),
});

const adminNote = z.string().trim().min(1).max(500);

/**
 * Schema for retrying a declined payment. Only an optional note.
 */
export const retryPaymentSchema = z.strictObject({
  note: adminNote.optional(),
});

/**
 * Schema for requesting a full refund. No body is fine; only an optional note is accepted.
 */
export const refundPaymentSchema = z.strictObject({ note: adminNote.optional() }).optional();

/**
 * Schema for resolving a payment that waits for a person. There is deliberately no "not
 * charged" outcome.
 * - PAID: an unknown provider outcome, with the provider's charge id (verified before use)
 * - PRICE: price an unpriced payment from the usage it recorded
 * - WAIVE: settle an unpriced payment at zero
 * - REFUNDED: an unknown refund outcome, with the provider's refund id (verified before use)
 * Refund review accepts only REFUNDED, and REFUNDED accepts only refund review.
 */
export const resolvePaymentSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("PAID"),
    providerReference: z.string().trim().min(1).max(255),
    note: adminNote,
  }),
  z.strictObject({ outcome: z.literal("PRICE"), note: adminNote.optional() }),
  z.strictObject({ outcome: z.literal("WAIVE"), note: adminNote }),
  z.strictObject({
    outcome: z.literal("REFUNDED"),
    providerReference: z.string().trim().min(1).max(255),
    note: adminNote,
  }),
]);
