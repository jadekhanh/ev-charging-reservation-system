import { BillingType, PowerLevel, PricingRule } from "@prisma/client";
import { priceSession, selectPricingRule } from "../../src/modules/billing/pricing.utils";

const rule = (over: Partial<PricingRule>): PricingRule => ({
    id: "a",
    stationId: null,
    powerLevel: null,
    billingType: BillingType.PER_MINUTE,
    rateCents: 10,
    currency: "USD",
    isActive: true,
    createdAt: new Date("2030-01-01T00:00:00.000Z"),
    updatedAt: new Date("2030-01-01T00:00:00.000Z"),
    ...over,
});

const price = (rules: PricingRule[], kwhDelivered?: number) =>
    priceSession({
        rules,
        stationId: "s",
        powerLevel: PowerLevel.DC_FAST,
        startedAt: new Date("2030-01-01T10:00:00.000Z"),
        endedAt: new Date("2030-01-01T10:10:00.000Z"),
        kwhDelivered,
    });

const perKwh = rule({ billingType: BillingType.PER_KWH, rateCents: 45 });

describe("rule selection", () => {
    const pick = (rules: PricingRule[]) => selectPricingRule(rules, "s", PowerLevel.DC_FAST)?.id;

    it("prefers the most specific rule over a newer general one", () => {
        const specific = rule({ id: "specific", stationId: "s" });
        const newer = rule({ id: "newer", createdAt: new Date("2031-01-01T00:00:00.000Z") });
        expect(pick([newer, specific])).toBe("specific");
    });

    it("takes the newest among equals, whatever the order", () => {
        const old = rule({ id: "old" });
        const young = rule({ id: "young", createdAt: new Date("2031-01-01T00:00:00.000Z") });
        expect(pick([old, young])).toBe("young");
        expect(pick([young, old])).toBe("young");
    });

    it("breaks a tie by id and ignores inactive rules", () => {
        expect(pick([rule({ id: "b" }), rule({ id: "a" })])).toBe("a");
        expect(pick([rule({ isActive: false })])).toBeUndefined();
    });
});

describe("pricing a session", () => {
    it("records what the amount came from", () => {
        expect(price([rule({})])).toEqual({
            pricingRuleId: "a",
            billingType: BillingType.PER_MINUTE,
            rateCents: 10,
            currency: "USD",
            durationMinutes: 10,
            kwhDelivered: null,
            amountCents: 100,
            reviewReason: null,
        });
    });

    it.each([
        ["no rule", [], undefined, "NO_PRICING_RULE"],
        ["no energy", [perKwh], undefined, "MISSING_ENERGY"],
        ["an oversized amount", [rule({ rateCents: 2_000_000_000 })], undefined, "AMOUNT_OUT_OF_RANGE"],
    ])("leaves %s without an amount", (_label, rules, kwh, reason) => {
        expect(price(rules, kwh)).toMatchObject({ amountCents: null, reviewReason: reason });
    });

    it.each([
        ["zero energy", [perKwh], 0, 0],
        ["a zero rate", [rule({ rateCents: 0 })], undefined, 0],
        ["a fraction of a cent", [perKwh], 0.001, 1],
    ])("prices %s", (_label, rules, kwh, amountCents) => {
        expect(price(rules, kwh)).toMatchObject({ amountCents, reviewReason: null });
    });
});
