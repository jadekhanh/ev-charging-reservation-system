-- Read-only check to run before the payment obligation migrations (20261215000000 and ...000100).
-- The first query must return no rows. The others report work for a person: the migrations leave
-- those rows as they are and nothing charges them automatically.
\set ON_ERROR_STOP on
BEGIN TRANSACTION READ ONLY;

\echo 'Payments with a negative amount (blocks the migration):'
SELECT id, "amountCents", status FROM "Payment" WHERE "amountCents" < 0 ORDER BY id;

\echo 'Completed sessions with no payment record (never billed):'
SELECT s.id AS session_id, s."userId", s."startedAt", s."endedAt", s."kwhDelivered"
FROM "ChargingSession" s
LEFT JOIN "Payment" p ON p."sessionId" = s.id
WHERE s.status = 'COMPLETED' AND p.id IS NULL
ORDER BY s."endedAt";

\echo 'Payments never confirmed as paid (check with the provider before any action):'
SELECT id, "sessionId", status, "amountCents", currency, "stripePaymentIntentId", "createdAt"
FROM "Payment" WHERE status IN ('PENDING', 'FAILED') ORDER BY "createdAt";

ROLLBACK;
