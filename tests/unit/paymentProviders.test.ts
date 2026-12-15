// Infra-free: the mock provider and the Stripe provider with a FAKE client. No network, no
// credentials. The mock's replay memory is per process, so these tests prove only its
// in-process behaviour, not idempotency across processes or restarts.
import Stripe from "stripe";
import {
  MockPaymentProvider,
  StripeChargeClient,
  StripePaymentIntent,
  StripePaymentProvider,
  StripeRefund,
} from "../../src/modules/billing/payment.provider";

jest.mock("../../src/config/env", () => ({
  env: { PAYMENT_PROVIDER: "mock", STRIPE_SECRET_KEY: undefined },
}));

const input = {
  paymentId: "pay-1",
  amountCents: 500,
  currency: "USD",
  userEmail: "synthetic@example.test",
  idempotencyKey: "ev-pay:pay-1:g1",
  generation: 1,
};
const reconcileInput = {
  paymentId: "pay-1",
  generation: 1,
  amountCents: 500,
  currency: "USD",
  idempotencyKey: input.idempotencyKey,
};

describe("mock provider (process-local memory)", () => {
  it("replays the same result for the same key and parameters", async () => {
    const mock = new MockPaymentProvider();
    const first = await mock.chargePayment(input);
    const second = await mock.chargePayment({ ...input, userEmail: "other@example.test" });
    expect(first.status).toBe("PAID");
    expect(second).toEqual(first);
  });

  it("detects a key reused with different parameters", async () => {
    const mock = new MockPaymentProvider();
    await mock.chargePayment(input);
    expect((await mock.chargePayment({ ...input, amountCents: 501 })).status).toBe("CONFLICT");
    expect((await mock.chargePayment({ ...input, currency: "EUR" })).status).toBe("CONFLICT");
  });

  it("does not share memory between instances", async () => {
    const a = await new MockPaymentProvider().chargePayment(input);
    const b = await new MockPaymentProvider().chargePayment(input);
    expect(a).not.toEqual(b);
  });

  it("reconciles only a charge it has seen", async () => {
    const mock = new MockPaymentProvider();
    expect((await mock.reconcileCharge(reconcileInput)).status).toBe("UNRESOLVED");
    const paid = await mock.chargePayment(input);
    expect(await mock.reconcileCharge(reconcileInput)).toEqual({
      status: "PAID",
      stripePaymentIntentId: (paid as { stripePaymentIntentId: string }).stripePaymentIntentId,
    });
  });
});

function fakeClient(overrides: Partial<StripeChargeClient["paymentIntents"]> = {}) {
  const create = jest.fn();
  const search = jest.fn();
  const retrieve = jest.fn();
  const refundCreate = jest.fn();
  const refundList = jest.fn();
  const refundRetrieve = jest.fn();
  const client: StripeChargeClient = {
    paymentIntents: { create, search, retrieve, ...overrides },
    refunds: { create: refundCreate, list: refundList, retrieve: refundRetrieve },
  };
  return { client, create, search, retrieve, refundCreate, refundList, refundRetrieve };
}
const provider = (client: StripeChargeClient) =>
  new StripePaymentProvider("sk_test_synthetic_not_real", client);
const stripeError = (type: string, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(`synthetic ${type}`), { type, ...extra });
const intent = (over: Partial<StripePaymentIntent> = {}): StripePaymentIntent => ({
  id: "pi_synthetic_1",
  status: "succeeded",
  amount: 500,
  currency: "usd",
  metadata: { paymentId: "pay-1", generation: "1" },
  ...over,
});

describe("Stripe provider charge classification (fake client)", () => {
  it("sends the key, immutable parameters, no retries and no email", async () => {
    const { client, create } = fakeClient();
    create.mockResolvedValue(intent());

    expect(await provider(client).chargePayment(input)).toEqual({
      status: "PAID",
      stripePaymentIntentId: "pi_synthetic_1",
    });
    const [params, options] = create.mock.calls[0];
    expect(options).toMatchObject({ idempotencyKey: input.idempotencyKey, maxNetworkRetries: 0 });
    expect(params).toMatchObject({ amount: 500, currency: "usd", metadata: { paymentId: "pay-1", generation: "1" } });
    expect(JSON.stringify(params)).not.toContain("synthetic@example.test");
  });

  it("treats only a card error or an unpayable intent as a decline", async () => {
    const card = fakeClient();
    card.create.mockRejectedValue(stripeError("StripeCardError", { payment_intent: { id: "pi_x" } }));
    expect(await provider(card.client).chargePayment(input)).toMatchObject({
      status: "DECLINED",
      stripePaymentIntentId: "pi_x",
    });

    const unpayable = fakeClient();
    unpayable.create.mockResolvedValue(intent({ status: "requires_payment_method" }));
    expect((await provider(unpayable.client).chargePayment(input)).status).toBe("DECLINED");
  });

  it.each([
    ["a connection error", stripeError("StripeConnectionError")],
    ["a server error", stripeError("StripeAPIError")],
    ["a rate limit", stripeError("StripeRateLimitError")],
    ["a rejected request", stripeError("StripeInvalidRequestError")],
    ["a request still in progress", stripeError("StripeIdempotencyError", { code: "idempotency_key_in_use" })],
    ["a non-error throw", "boom"],
  ])("treats %s as UNKNOWN, never a decline", async (_label, error) => {
    const { client, create } = fakeClient();
    create.mockRejectedValue(error);
    expect((await provider(client).chargePayment(input)).status).toBe("UNKNOWN");
  });

  it("treats an unsettled intent as UNKNOWN", async () => {
    const { client, create } = fakeClient();
    create.mockResolvedValue(intent({ status: "processing" }));
    expect((await provider(client).chargePayment(input)).status).toBe("UNKNOWN");
  });

  it("reports a key reused with other parameters as CONFLICT", async () => {
    const { client, create } = fakeClient();
    create.mockRejectedValue(stripeError("StripeIdempotencyError", { code: "idempotency_error" }));
    expect((await provider(client).chargePayment(input)).status).toBe("CONFLICT");
  });
});

describe("Stripe reconciliation (fake client)", () => {
  const reconcile = (data: StripePaymentIntent[], has_more = false) => {
    const { client, search } = fakeClient();
    search.mockResolvedValue({ data, has_more });
    return provider(client).reconcileCharge(reconcileInput);
  };

  it("pays only for one fully matching, succeeded charge", async () => {
    expect(await reconcile([intent()])).toEqual({ status: "PAID", stripePaymentIntentId: "pi_synthetic_1" });
    expect((await reconcile([intent({ currency: "USD" })])).status).toBe("PAID");
  });

  it.each([
    ["nothing found", []],
    ["a different amount", [intent({ amount: 499 })]],
    ["a different currency", [intent({ currency: "eur" })]],
    ["a charge that did not succeed", [intent({ status: "requires_payment_method" })]],
    ["another payment", [intent({ metadata: { paymentId: "pay-2", generation: "1" } })]],
    ["another generation", [intent({ metadata: { paymentId: "pay-1", generation: "2" } })]],
    ["no metadata", [intent({ metadata: null })]],
    ["two matches", [intent(), intent({ id: "pi_synthetic_2" })]],
    ["a match and a stranger", [intent(), intent({ id: "pi_2", metadata: { paymentId: "pay-9", generation: "1" } })]],
  ])("leaves %s unresolved", async (_label, data) => {
    expect((await reconcile(data)).status).toBe("UNRESOLVED");
  });

  it("leaves a truncated result and a failed search unresolved", async () => {
    expect((await reconcile([intent()], true)).status).toBe("UNRESOLVED");
    const { client, search } = fakeClient();
    search.mockRejectedValue(new Error("synthetic"));
    expect((await provider(client).reconcileCharge(reconcileInput)).status).toBe("UNRESOLVED");
  });
});

const rawError = (extra: Record<string, unknown> = {}) =>
  ({ message: "synthetic", ...extra }) as never;

describe("classification against the installed Stripe SDK error classes (offline)", () => {
  const raw = rawError;
  const classify = async (error: unknown) => {
    const { client, create } = fakeClient();
    create.mockRejectedValue(error);
    return provider(client).chargePayment(input);
  };

  it("maps the real error classes", async () => {
    const E = Stripe.errors;
    expect(await classify(new E.StripeCardError(raw({ payment_intent: { id: "pi_card" } })))).toMatchObject({
      status: "DECLINED",
      stripePaymentIntentId: "pi_card",
    });
    expect((await classify(new E.StripeConnectionError(raw()))).status).toBe("UNKNOWN");
    expect((await classify(new E.StripeAPIError(raw()))).status).toBe("UNKNOWN");
    expect((await classify(new E.StripeRateLimitError(raw()))).status).toBe("UNKNOWN");
    expect((await classify(new E.StripeInvalidRequestError(raw()))).status).toBe("UNKNOWN");
    expect((await classify(new E.StripeAuthenticationError(raw()))).status).toBe("UNKNOWN");
    expect(
      (await classify(new E.StripeIdempotencyError(raw({ code: "idempotency_key_in_use" })))).status,
    ).toBe("UNKNOWN");
    expect((await classify(new E.StripeIdempotencyError(raw()))).status).toBe("CONFLICT");
  });
});

describe("charge verification", () => {
  const verifyInput = { paymentId: "pay-1", generation: 1, amountCents: 500, currency: "USD", paymentIntentId: "pi_synthetic_1" };
  const verify = (found: StripePaymentIntent | Error) => {
    const { client, retrieve } = fakeClient();
    if (found instanceof Error) retrieve.mockRejectedValue(found);
    else retrieve.mockResolvedValue(found);
    return provider(client).verifyCharge(verifyInput);
  };

  it("verifies only the exact successful charge", async () => {
    expect((await verify(intent())).status).toBe("VERIFIED");
  });

  it.each([
    ["another amount", intent({ amount: 501 })],
    ["another currency", intent({ currency: "eur" })],
    ["a charge that did not succeed", intent({ status: "processing" })],
    ["another payment", intent({ metadata: { paymentId: "pay-2", generation: "1" } })],
    ["another generation", intent({ metadata: { paymentId: "pay-1", generation: "2" } })],
    ["no metadata", intent({ metadata: null })],
    ["another charge id", intent({ id: "pi_other" })],
    ["a failed lookup", new Error("synthetic")],
  ])("does not verify %s", async (_label, found) => {
    expect((await verify(found)).status).toBe("UNVERIFIED");
  });

  it("the mock verifies only charges it made, for the same parameters", async () => {
    const mock = new MockPaymentProvider();
    const paid = (await mock.chargePayment(input)) as { stripePaymentIntentId: string };
    const ok = { ...verifyInput, paymentIntentId: paid.stripePaymentIntentId };
    expect((await mock.verifyCharge(ok)).status).toBe("VERIFIED");
    expect((await mock.verifyCharge({ ...ok, amountCents: 501 })).status).toBe("UNVERIFIED");
    expect((await mock.verifyCharge({ ...ok, paymentIntentId: "mock_pi_other" })).status).toBe("UNVERIFIED");
    expect((await new MockPaymentProvider().verifyCharge(ok)).status).toBe("UNVERIFIED"); // process-local
  });
});

describe("refunds (fake Stripe client and the real SDK error classes, offline)", () => {
  const refundInput = {
    paymentId: "pay-1",
    stripePaymentIntentId: "pi_orig",
    amountCents: 500,
    currency: "USD",
    idempotencyKey: "ev-refund:pay-1:r1",
    generation: 1,
  };
  const match = { paymentId: "pay-1", generation: 1, paymentIntentId: "pi_orig", amountCents: 500, currency: "USD" };
  const refund = (over: Partial<StripeRefund> = {}): StripeRefund => ({
    id: "re_1",
    status: "succeeded",
    amount: 500,
    currency: "usd",
    payment_intent: "pi_orig",
    metadata: { paymentId: "pay-1", refundGeneration: "1" },
    ...over,
  });
  const refunding = (outcome: StripeRefund | unknown) => {
    const f = fakeClient();
    if (outcome instanceof Error || typeof outcome === "string") f.refundCreate.mockRejectedValue(outcome);
    else f.refundCreate.mockResolvedValue(outcome);
    return { ...f, result: () => provider(f.client).refundPayment(refundInput) };
  };

  it("sends the key, the original charge, the amount and its identity, with no retries", async () => {
    const { refundCreate, result } = refunding(refund());
    expect(await result()).toEqual({ status: "REFUNDED", stripeRefundId: "re_1" });
    const [params, options] = refundCreate.mock.calls[0];
    expect(params).toMatchObject({
      payment_intent: "pi_orig",
      amount: 500,
      metadata: { paymentId: "pay-1", refundGeneration: "1" },
    });
    expect(options).toMatchObject({ idempotencyKey: "ev-refund:pay-1:r1", maxNetworkRetries: 0 });
  });

  it("accepts the payment intent as an object", async () => {
    expect((await refunding(refund({ payment_intent: { id: "pi_orig" } })).result()).status).toBe("REFUNDED");
  });

  it("never treats a pending or unsettled refund as refunded", async () => {
    for (const status of ["pending", "requires_action", null]) {
      expect((await refunding(refund({ status })).result()).status).toBe("UNKNOWN");
    }
  });

  it("rejects only a refund the provider reports as failed or canceled", async () => {
    for (const status of ["failed", "canceled"]) {
      expect((await refunding(refund({ status })).result()).status).toBe("REJECTED");
    }
  });

  it.each([
    ["another amount", refund({ amount: 499 })],
    ["another currency", refund({ currency: "eur" })],
    ["another charge", refund({ payment_intent: "pi_other" })],
    ["another payment", refund({ metadata: { paymentId: "pay-2", refundGeneration: "1" } })],
    ["another generation", refund({ metadata: { paymentId: "pay-1", refundGeneration: "2" } })],
    ["no metadata", refund({ metadata: null })],
  ])("will not call a succeeded refund with %s this payment's", async (_label, odd) => {
    expect((await refunding(odd).result()).status).toBe("CONFLICT");
  });

  it("refuses without calling when there is no original charge reference", async () => {
    const { client, refundCreate } = fakeClient();
    const result = await provider(client).refundPayment({ ...refundInput, stripePaymentIntentId: null });
    expect(result.status).toBe("REJECTED");
    expect(refundCreate).not.toHaveBeenCalled();
  });

  it("classifies the real SDK errors conservatively", async () => {
    const E = Stripe.errors;
    const invalid = (code: string) => new E.StripeInvalidRequestError(rawError({ code }));
    const status = async (error: unknown) => (await refunding(error).result()).status;

    expect(await status(invalid("charge_not_refundable"))).toBe("REJECTED");
    expect(await status(invalid("refund_disputed_payment"))).toBe("REJECTED");
    // may be this very refund, made by an attempt whose answer was lost
    expect(await status(invalid("charge_already_refunded"))).toBe("UNKNOWN");
    expect(await status(invalid("resource_missing"))).toBe("UNKNOWN");
    expect(await status(invalid("charge_disputed"))).toBe("UNKNOWN");
    expect(await status(new E.StripeConnectionError(rawError()))).toBe("UNKNOWN");
    expect(await status(new E.StripeAPIError(rawError()))).toBe("UNKNOWN");
    expect(await status(new E.StripeRateLimitError(rawError()))).toBe("UNKNOWN");
    expect(await status(new E.StripeAuthenticationError(rawError()))).toBe("UNKNOWN");
    expect(await status(new E.StripeCardError(rawError()))).toBe("UNKNOWN");
    expect(await status(new E.StripeIdempotencyError(rawError({ code: "idempotency_key_in_use" })))).toBe("UNKNOWN");
    expect(await status(new E.StripeIdempotencyError(rawError()))).toBe("CONFLICT");
    expect(await status("boom")).toBe("UNKNOWN");
  });

  describe("reconciliation", () => {
    const reconcile = (data: StripeRefund[], has_more = false) => {
      const f = fakeClient();
      f.refundList.mockResolvedValue({ data, has_more });
      return provider(f.client).reconcileRefund(match);
    };

    it("finds only one fully matching succeeded refund of this generation", async () => {
      expect(await reconcile([refund()])).toEqual({ status: "REFUNDED", stripeRefundId: "re_1" });
      // another generation's or another payment's refund of the same charge is not in the way
      const others = [
        refund({ id: "re_g2", metadata: { paymentId: "pay-1", refundGeneration: "2" } }),
        refund({ id: "re_other", metadata: { paymentId: "pay-9", refundGeneration: "1" } }),
      ];
      expect((await reconcile([refund(), ...others])).status).toBe("REFUNDED");
    });

    it.each([
      ["nothing", []],
      ["only another generation", [refund({ metadata: { paymentId: "pay-1", refundGeneration: "2" } })]],
      ["two matches", [refund(), refund({ id: "re_2" })]],
      ["a pending refund", [refund({ status: "pending" })]],
      ["a failed refund", [refund({ status: "failed" })]],
      ["another amount", [refund({ amount: 100 })]],
      ["another currency", [refund({ currency: "eur" })]],
      ["another charge", [refund({ payment_intent: "pi_other" })]],
    ])("leaves %s unresolved", async (_label, data) => {
      expect((await reconcile(data)).status).toBe("UNRESOLVED");
    });

    it("leaves a truncated list and a failed lookup unresolved", async () => {
      expect((await reconcile([refund()], true)).status).toBe("UNRESOLVED");
      const f = fakeClient();
      f.refundList.mockRejectedValue(new Error("synthetic"));
      expect((await provider(f.client).reconcileRefund(match)).status).toBe("UNRESOLVED");
    });
  });

  describe("verification", () => {
    const verify = (found: StripeRefund | Error, refundId = "re_1") => {
      const f = fakeClient();
      if (found instanceof Error) f.refundRetrieve.mockRejectedValue(found);
      else f.refundRetrieve.mockResolvedValue(found);
      return provider(f.client).verifyRefund({ ...match, refundId });
    };

    it("verifies only the exact succeeded refund", async () => {
      expect((await verify(refund())).status).toBe("VERIFIED");
    });

    it.each([
      ["pending", refund({ status: "pending" })],
      ["failed", refund({ status: "failed" })],
      ["another amount", refund({ amount: 1 })],
      ["another currency", refund({ currency: "eur" })],
      ["another charge", refund({ payment_intent: "pi_other" })],
      ["another payment", refund({ metadata: { paymentId: "pay-2", refundGeneration: "1" } })],
      ["another generation", refund({ metadata: { paymentId: "pay-1", refundGeneration: "2" } })],
      ["another refund id", refund({ id: "re_other" })],
      ["a failed lookup", new Error("synthetic")],
    ])("does not verify %s", async (_label, found) => {
      expect((await verify(found)).status).toBe("UNVERIFIED");
    });
  });
});

describe("mock refunds (process-local memory)", () => {
  const refundInput = {
    paymentId: "pay-1",
    stripePaymentIntentId: "pi_orig",
    amountCents: 500,
    currency: "USD",
    idempotencyKey: "ev-refund:pay-1:r1",
    generation: 1,
  };
  const match = { paymentId: "pay-1", generation: 1, paymentIntentId: "pi_orig", amountCents: 500, currency: "USD" };

  it("replays by key, detects changed parameters and needs a charge reference", async () => {
    const mock = new MockPaymentProvider();
    const first = await mock.refundPayment(refundInput);
    expect(first.status).toBe("REFUNDED");
    expect(await mock.refundPayment(refundInput)).toEqual(first);
    expect((await mock.refundPayment({ ...refundInput, amountCents: 499 })).status).toBe("CONFLICT");
    expect((await mock.refundPayment({ ...refundInput, idempotencyKey: "other", stripePaymentIntentId: null })).status).toBe("REJECTED");
  });

  it("reconciles and verifies only refunds it made, with the same parameters", async () => {
    const mock = new MockPaymentProvider();
    expect((await mock.reconcileRefund(match)).status).toBe("UNRESOLVED");
    const made = (await mock.refundPayment(refundInput)) as { stripeRefundId: string };
    expect(await mock.reconcileRefund(match)).toEqual({ status: "REFUNDED", stripeRefundId: made.stripeRefundId });
    expect((await mock.verifyRefund({ ...match, refundId: made.stripeRefundId })).status).toBe("VERIFIED");
    expect((await mock.verifyRefund({ ...match, refundId: "mock_re_other" })).status).toBe("UNVERIFIED");
    expect((await mock.verifyRefund({ ...match, generation: 2, refundId: made.stripeRefundId })).status).toBe("UNVERIFIED");
    // nothing is shared between instances
    expect((await new MockPaymentProvider().reconcileRefund(match)).status).toBe("UNRESOLVED");
  });
});
