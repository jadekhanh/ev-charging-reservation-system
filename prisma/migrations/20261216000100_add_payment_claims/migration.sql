-- Charge claims and idempotency state for payment obligations (Step 4b).
-- Every column is nullable or defaulted and no row is updated: existing payments keep
-- chargeProtocol NULL, which makes them unclaimable, so nothing charges them automatically.
-- The CHECK constraints exist only in this file: Prisma cannot express them.
-- Run scripts/preflight-payment-claims.sql first.
BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE "Payment"
  ADD COLUMN "claimToken" TEXT,
  ADD COLUMN "claimExpiresAt" TIMESTAMP(3),
  ADD COLUMN "chargeGeneration" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "attemptCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "firstAttemptAt" TIMESTAMP(3),
  ADD COLUMN "chargeProtocol" INTEGER;

-- a claim is a token with a lease, and only a payment still waiting to be charged has one
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_claim_complete"
  CHECK (("claimToken" IS NULL) = ("claimExpiresAt" IS NULL));
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_claim_only_pending"
  CHECK ("claimToken" IS NULL OR status = 'PENDING');
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_generation_positive"
  CHECK ("chargeGeneration" >= 1);
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_attempts_not_negative"
  CHECK ("attemptCount" >= 0);

COMMIT;
