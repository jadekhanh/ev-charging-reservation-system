-- Refund claims, idempotency state and reference protection (Step 4d).
-- Adds nullable or defaulted columns and a unique index; no row is updated. Existing payments get
-- refundProtocol NULL, so nothing recovers them automatically, and the application refuses to
-- refund payments that were not charged under keyed charging.
-- The CHECK constraints and the trigger exist only in this file: Prisma cannot express them.
-- Run scripts/preflight-payment-refunds.sql first: duplicate stripeRefundId values block the
-- unique index.
BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE "Payment"
  ADD COLUMN "refundGeneration" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "refundAttemptCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "refundFirstAttemptAt" TIMESTAMP(3),
  ADD COLUMN "refundClaimToken" TEXT,
  ADD COLUMN "refundClaimExpiresAt" TIMESTAMP(3),
  ADD COLUMN "refundNextAttemptAt" TIMESTAMP(3),
  ADD COLUMN "refundRequestedAt" TIMESTAMP(3),
  ADD COLUMN "refundProtocol" INTEGER,
  ADD COLUMN "refundFailureReason" TEXT;

CREATE UNIQUE INDEX "Payment_stripeRefundId_key" ON "Payment"("stripeRefundId");
CREATE INDEX "Payment_status_refundNextAttemptAt_idx" ON "Payment"("status", "refundNextAttemptAt");

-- a refund claim is a token with a lease, and only a payment being refunded has one
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_refund_claim_complete"
  CHECK (("refundClaimToken" IS NULL) = ("refundClaimExpiresAt" IS NULL));
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_refund_claim_only_pending"
  CHECK ("refundClaimToken" IS NULL OR status = 'REFUND_PENDING');
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_refund_pending_valid"
  CHECK (status <> 'REFUND_PENDING' OR ("refundGeneration" >= 1 AND "amountCents" > 0 AND "stripePaymentIntentId" IS NOT NULL));
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_refund_counts_not_negative"
  CHECK ("refundGeneration" >= 0 AND "refundAttemptCount" >= 0);

-- References that tie a payment to the provider never change once they are what a refund relies
-- on: the original charge (while paid, being refunded, refunded, or in refund review), and the
-- refund once recorded. REFUNDED is final. Charges still being settled (PENDING, FAILED, charge
-- review) are not covered, because their references legitimately move on.
CREATE FUNCTION "payment_references_are_stable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'REFUNDED' AND (
    NEW.status IS DISTINCT FROM OLD.status
    OR NEW."refundedAt" IS DISTINCT FROM OLD."refundedAt"
    OR NEW."refundGeneration" IS DISTINCT FROM OLD."refundGeneration"
  ) THEN
    RAISE EXCEPTION 'A refunded payment is final';
  END IF;
  IF OLD."stripeRefundId" IS NOT NULL AND NEW."stripeRefundId" IS DISTINCT FROM OLD."stripeRefundId" THEN
    RAISE EXCEPTION 'The refund reference of a payment never changes';
  END IF;
  IF OLD."stripePaymentIntentId" IS NOT NULL AND (
    OLD.status IN ('PAID', 'REFUND_PENDING', 'REFUNDED')
    OR (OLD.status = 'REQUIRES_REVIEW' AND OLD."reviewReason" = 'REFUND_OUTCOME_UNKNOWN')
  ) AND NEW."stripePaymentIntentId" IS DISTINCT FROM OLD."stripePaymentIntentId" THEN
    RAISE EXCEPTION 'The original charge reference of a payment never changes';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "Payment_references_stable" BEFORE UPDATE ON "Payment"
  FOR EACH ROW EXECUTE FUNCTION "payment_references_are_stable"();

COMMIT;
