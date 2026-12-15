import {
  BillingType,
  PaymentReviewReason,
  PowerLevel,
  PricingRule,
} from "@prisma/client";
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
 * Calculates the amount in cents based on the billing type and rate.
 * Zero cost is exactly a zero rate, or zero energy billed per kWh. Any other charge is at least 1.
 */
export function calculateAmountCents(data: CalculateAmountInput): number {
  const perUnit = (units: number) =>
    units === 0 || data.rateCents === 0
      ? 0
      : Math.max(1, Math.ceil(units * data.rateCents));

  switch (data.billingType) {
    // flat rate billing
    case BillingType.FLAT:
      return data.rateCents;
    // per-minute billing
    case BillingType.PER_MINUTE:
      return perUnit(data.durationMinutes);
    // per-kWh billing
    case BillingType.PER_KWH:
      if (data.kwhDelivered === undefined || data.kwhDelivered < 0) {
        throw new ApiError(400, "kwhDelivered is required for per-kWh billing");
      }
      return perUnit(data.kwhDelivered);
    // unsupported billing type
    default:
      throw new ApiError(500, "Unsupported billing type");
  }
}

/**
 * The most specific active rule: station and power, then station, then power, then global. Among
 * equals the newest wins, then the lowest id, so the choice never depends on query order.
 */
export function selectPricingRule(
  rules: PricingRule[],
  stationId: string,
  powerLevel: PowerLevel,
): PricingRule | undefined {
  const ordered = rules
    .filter((rule) => rule.isActive)
    .sort(
      (a, b) =>
        b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? -1 : 1),
    );
  const tiers: [string | null, PowerLevel | null][] = [
    [stationId, powerLevel],
    [stationId, null],
    [null, powerLevel],
    [null, null],
  ];

  for (const [station, power] of tiers) {
    const match = ordered.find(
      (rule) => rule.stationId === station && rule.powerLevel === power,
    );
    if (match) return match;
  }
  return undefined;
}

/**
 * Finds the matching pricing rule based on the station ID and power level
 */
export function findMatchingPricingRule(
  rules: PricingRule[],
  stationId: string,
  powerLevel: PowerLevel,
): PricingRule {
  const rule = selectPricingRule(rules, stationId, powerLevel);
  if (!rule) {
    throw new ApiError(404, "No active pricing rule found for this session");
  }
  return rule;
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

/** The largest amount the database column holds. */
const MAX_AMOUNT_CENTS = 2_147_483_647;

/**
 * Prices usage that is already known: a duration and, if measured, the energy. Never throws for
 * missing data and never guesses an amount. Used by priceSession and, later, to price a stored
 * obligation again without touching the usage it recorded.
 */
export function priceUsage(input: {
  rules: PricingRule[];
  stationId: string;
  powerLevel: PowerLevel;
  durationMinutes: number;
  kwhDelivered?: number;
}) {
  const { durationMinutes } = input;
  const rule = selectPricingRule(input.rules, input.stationId, input.powerLevel);
  const snapshot = {
    pricingRuleId: rule?.id ?? null,
    billingType: rule?.billingType ?? null,
    rateCents: rule?.rateCents ?? null,
    currency: rule?.currency ?? null,
    durationMinutes,
    kwhDelivered: input.kwhDelivered ?? null,
  };
  const unpriced = (reviewReason: PaymentReviewReason) => ({
    ...snapshot,
    amountCents: null,
    reviewReason,
  });

  if (!rule) return unpriced(PaymentReviewReason.NO_PRICING_RULE);
  if (rule.billingType === BillingType.PER_KWH && input.kwhDelivered === undefined) {
    return unpriced(PaymentReviewReason.MISSING_ENERGY);
  }
  const amountCents = calculateAmountCents({
    billingType: rule.billingType,
    rateCents: rule.rateCents,
    durationMinutes,
    kwhDelivered: input.kwhDelivered,
  });
  if (amountCents > MAX_AMOUNT_CENTS) {
    return unpriced(PaymentReviewReason.AMOUNT_OUT_OF_RANGE);
  }
  return { ...snapshot, amountCents, reviewReason: null };
}

/**
 * Prices a finished session, or says why it cannot be priced. Never throws for missing data and
 * never guesses an amount. `kwhDelivered` is the stored value, so a later reading agrees.
 */
export function priceSession(input: {
  rules: PricingRule[];
  stationId: string;
  powerLevel: PowerLevel;
  startedAt: Date;
  endedAt: Date;
  kwhDelivered?: number;
}) {
  return priceUsage({
    rules: input.rules,
    stationId: input.stationId,
    powerLevel: input.powerLevel,
    durationMinutes: getSessionDurationMinutes(input.startedAt, input.endedAt),
    kwhDelivered: input.kwhDelivered,
  });
}
