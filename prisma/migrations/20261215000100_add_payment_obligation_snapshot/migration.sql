-- A payment becomes the durable obligation written by check-out, with what it was priced from.
-- Existing rows keep every value and get a null snapshotAt. No row is updated here.
-- The CHECK constraints and the trigger exist only in this file: Prisma cannot express them.
-- Run scripts/preflight-payment-obligations.sql first.
BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE TYPE "PaymentReviewReason" AS ENUM ('NO_PRICING_RULE', 'MISSING_ENERGY', 'AMOUNT_OUT_OF_RANGE');

ALTER TABLE "Payment"
  ALTER COLUMN "amountCents" DROP NOT NULL,
  ALTER COLUMN "currency" DROP NOT NULL,
  ADD COLUMN "billingType" "BillingType",
  ADD COLUMN "rateCents" INTEGER,
  ADD COLUMN "pricingRuleId" TEXT,
  ADD COLUMN "durationMinutes" INTEGER,
  ADD COLUMN "kwhDelivered" DECIMAL(10,3),
  ADD COLUMN "reviewReason" "PaymentReviewReason",
  ADD COLUMN "snapshotAt" TIMESTAMP(3);

-- zero is a valid amount
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_amount_not_negative"
  CHECK ("amountCents" >= 0);
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_amount_unless_review"
  CHECK (status = 'REQUIRES_REVIEW' OR ("amountCents" IS NOT NULL AND "currency" IS NOT NULL));
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_review_has_reason"
  CHECK ((status = 'REQUIRES_REVIEW') = ("reviewReason" IS NOT NULL));

-- Once an obligation has an amount, what it was priced from never changes. An unpriced one may
-- still be priced, once.
CREATE FUNCTION "payment_snapshot_is_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."snapshotAt" IS NOT NULL AND (
    ROW(NEW."sessionId", NEW."userId", NEW."reservationId", NEW."snapshotAt")
      IS DISTINCT FROM ROW(OLD."sessionId", OLD."userId", OLD."reservationId", OLD."snapshotAt")
    OR (OLD."amountCents" IS NOT NULL AND
      ROW(NEW."amountCents", NEW."currency", NEW."billingType", NEW."rateCents",
          NEW."pricingRuleId", NEW."durationMinutes", NEW."kwhDelivered")
      IS DISTINCT FROM
      ROW(OLD."amountCents", OLD."currency", OLD."billingType", OLD."rateCents",
          OLD."pricingRuleId", OLD."durationMinutes", OLD."kwhDelivered"))
  ) THEN
    RAISE EXCEPTION 'Payment snapshot is immutable';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "Payment_snapshot_immutable" BEFORE UPDATE ON "Payment"
  FOR EACH ROW EXECUTE FUNCTION "payment_snapshot_is_immutable"();

COMMIT;
