-- Read-only check to run before the payment recovery migration (20261217000000).
-- Nothing blocks the migration. Deploying starts the recovery job, which will claim and retry
-- the keyed PENDING payments listed first (same idempotency key, at most 5 attempts), and move
-- exhausted ones to REQUIRES_REVIEW. Rows with a null chargeProtocol are never touched.
\set ON_ERROR_STOP on
BEGIN TRANSACTION READ ONLY;

\echo 'Keyed PENDING payments the recovery job will start retrying after deploy:'
SELECT id, "sessionId", "amountCents", currency, "chargeGeneration", "attemptCount",
       "firstAttemptAt", "claimExpiresAt", "stripePaymentIntentId"
FROM "Payment"
WHERE status = 'PENDING' AND "chargeProtocol" = 1 ORDER BY "createdAt";

\echo 'Keyed PENDING payments whose first attempt is older than 23h (they will be reconciled, never replayed):'
SELECT id, "firstAttemptAt" FROM "Payment"
WHERE status = 'PENDING' AND "chargeProtocol" = 1
  AND "firstAttemptAt" < now() - interval '23 hours' ORDER BY "firstAttemptAt";

\echo 'Payments waiting for a person (REQUIRES_REVIEW), by reason:'
SELECT "reviewReason", count(*) FROM "Payment" WHERE status = 'REQUIRES_REVIEW' GROUP BY 1 ORDER BY 1;

\echo 'FAILED payments with a null chargeProtocol (written before keyed charging): admin retry will refuse these:'
SELECT id, "sessionId", "amountCents", currency FROM "Payment"
WHERE status = 'FAILED' AND "chargeProtocol" IS NULL ORDER BY "createdAt";

ROLLBACK;
