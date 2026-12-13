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
