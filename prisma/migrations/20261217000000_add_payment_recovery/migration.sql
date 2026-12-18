-- Payment recovery scheduling and the admin audit trail (Step 4c).
-- Adds one nullable column and one table; no existing row is updated. A keyed PENDING row with a
-- null nextAttemptAt becomes due 2 minutes after its snapshotAt, so deploying starts recovery of
-- keyed payments left PENDING by Step 4b. Rows with a null chargeProtocol are never recovered.
-- Run scripts/preflight-payment-recovery.sql first.
-- The trigger exists only in this file: Prisma cannot express it.
BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE "Payment" ADD COLUMN "nextAttemptAt" TIMESTAMP(3);
CREATE INDEX "Payment_status_nextAttemptAt_idx" ON "Payment"("status", "nextAttemptAt");

CREATE TYPE "PaymentEventType" AS ENUM ('RETRY', 'RESOLVE_PAID', 'PRICED', 'WAIVED', 'EXHAUSTED');

CREATE TABLE "PaymentEvent" (
  "id" TEXT NOT NULL,
  "paymentId" TEXT NOT NULL,
  "actorId" TEXT,
  "type" "PaymentEventType" NOT NULL,
  "fromStatus" "PaymentStatus" NOT NULL,
  "toStatus" "PaymentStatus" NOT NULL,
  "generation" INTEGER NOT NULL,
  "providerReference" TEXT,
  "note" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PaymentEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "PaymentEvent_paymentId_createdAt_idx" ON "PaymentEvent"("paymentId", "createdAt");
ALTER TABLE "PaymentEvent" ADD CONSTRAINT "PaymentEvent_paymentId_fkey"
  FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Events are never edited. DELETE is deliberately still possible (test reset, operators), so
-- this is not tamper-proof: anyone with table access can remove or bypass it.
CREATE FUNCTION "payment_event_is_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'PaymentEvent rows cannot be updated';
END $$;
CREATE TRIGGER "PaymentEvent_no_update" BEFORE UPDATE ON "PaymentEvent"
  FOR EACH ROW EXECUTE FUNCTION "payment_event_is_append_only"();

COMMIT;
