import { BillingType, PowerLevel, PricingRule } from "@prisma/client";
import { ApiError } from "../../utils/ApiError";

/**
 * Input data for calculating the amount in cents
 */
type CalculateAmountInput = {
  billingType: BillingType;
  rateCents: number;
  durationMinutes: number;
  kwhDelivered?: number;
};

/**
 * Calculates the amount in cents based on the billing type and rate
 */
export function calculateAmountCents(data: CalculateAmountInput): number {
  switch (data.billingType) {
    // flat rate billing
    case BillingType.FLAT:
      return data.rateCents;
    // per-minute billing
    case BillingType.PER_MINUTE:
      return Math.max(1, Math.ceil(data.durationMinutes * data.rateCents));
    // per-kWh billing
    case BillingType.PER_KWH:
      if (data.kwhDelivered === undefined || data.kwhDelivered <= 0) {
        throw new ApiError(400, "kwhDelivered is required for per-kWh billing");
      }
      return Math.max(1, Math.ceil(data.kwhDelivered * data.rateCents));
    // unsupported billing type
    default:
      throw new ApiError(500, "Unsupported billing type");
  }
}

/**
 * Finds the matching pricing rule based on the station ID and power level
 */
export function findMatchingPricingRule(
  rules: PricingRule[],
  stationId: string,
  powerLevel: PowerLevel,
): PricingRule {
  // filter out inactive rules
  // in this schema, all rules are active by default
  // in reality, some rules may be inactivated by the admin (e.g., by season or special events)
  const activeRules = rules.filter((rule) => rule.isActive);

  // find exact match: same station + same power level
  const exactMatch = activeRules.find(
    (rule) => rule.stationId === stationId && rule.powerLevel === powerLevel,
  );
  if (exactMatch) {
    return exactMatch;
  }

  // find station match: same station + any power level
  const stationMatch = activeRules.find(
    // check if the rule is for the exact station and power level
    (rule) => rule.stationId === stationId && rule.powerLevel === null,
  );
  if (stationMatch) {
    return stationMatch;
  }

  // find power level match: any station + same power level
  const powerLevelMatch = activeRules.find(
    // check if the rule is for the exact station and power level
    (rule) => rule.stationId === null && rule.powerLevel === powerLevel,
  );
  if (powerLevelMatch) {
    return powerLevelMatch;
  }

  // find global match: any station + any power level
  const globalMatch = activeRules.find(
    // check if the rule is for the exact station and power level
    (rule) => rule.stationId === null && rule.powerLevel === null,
  );
  if (globalMatch) {
    return globalMatch;
  }

  // no match found
  throw new ApiError(404, "No active pricing rule found for this session");
}

/**
 * Calculates the duration of a session in minutes
 */
export function getSessionDurationMinutes(
  startedAt: Date,
  endedAt: Date,
): number {
  const durationMs = endedAt.getTime() - startedAt.getTime();
  return Math.max(1, Math.ceil(durationMs / (60 * 1000)));
}
