import { BillingType, PowerLevel } from "@prisma/client";
import { z } from "zod";

/**
 * Schema for creating a pricing rule
 * Optional station id and power level can be null for global rules
 */
export const createPricingRuleSchema = z.object({
  stationId: z.uuid().nullable().optional(),
  powerLevel: z.enum(PowerLevel).nullable().optional(),
  billingType: z.enum(BillingType),
  rateCents: z.number().int().positive(),
  currency: z.string().length(3).default("USD"),
  isActive: z.boolean().default(true),
});

/**
 * Schema for updating a pricing rule
 * Allows partial updates to the pricing rule
 */
export const updatePricingRuleSchema = createPricingRuleSchema.partial();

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
