// Infra-free: parses synthetic input only. Partial updates must not inherit creation defaults.
import {
  createPricingRuleSchema,
  updatePricingRuleSchema,
} from "../../src/modules/billing/billing.schema";

const minimal = { billingType: "FLAT", rateCents: 100 };

describe("updatePricingRuleSchema", () => {
  it.each([
    ["nothing", {}],
    ["rateCents only (currency and isActive omitted)", { rateCents: 250 }],
    ["currency only (isActive omitted)", { currency: "EUR" }],
    ["isActive false only (currency omitted)", { isActive: false }],
    ["isActive true only (currency omitted)", { isActive: true }],
    ["currency and isActive together", { currency: "EUR", isActive: false }],
    ["explicit nulls", { stationId: null, powerLevel: null }],
  ])("returns exactly what was sent: %s", (_name, input) => {
    expect(updatePricingRuleSchema.parse(input)).toStrictEqual(input);
  });

  it.each([
    ["a two-letter currency", { currency: "EU" }],
    ["a four-letter currency", { currency: "EURO" }],
    ["a zero rate", { rateCents: 0 }],
    ["a fractional rate", { rateCents: 1.5 }],
    ["a string rate", { rateCents: "100" }],
    ["a string isActive", { isActive: "false" }],
    ["a null isActive", { isActive: null }],
    ["a null currency", { currency: null }],
    ["a non-UUID station", { stationId: "station-1" }],
    ["an unknown billing type", { billingType: "PER_DAY" }],
  ])("still rejects %s", (_name, input) => {
    expect(updatePricingRuleSchema.safeParse(input).success).toBe(false);
  });
});

describe("createPricingRuleSchema", () => {
  it("applies the creation defaults", () => {
    expect(createPricingRuleSchema.parse(minimal)).toStrictEqual({
      ...minimal,
      currency: "USD",
      isActive: true,
    });
  });

  it("keeps explicit values, including false", () => {
    const input = { ...minimal, currency: "EUR", isActive: false, stationId: null };
    expect(createPricingRuleSchema.parse(input)).toStrictEqual(input);
  });

  it.each(["billingType", "rateCents"])("still requires %s", (field) => {
    const input: Record<string, unknown> = { ...minimal };
    delete input[field];
    expect(createPricingRuleSchema.safeParse(input).success).toBe(false);
  });
});
