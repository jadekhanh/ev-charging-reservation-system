-- Read-only check to run before the refund migrations (20261218000000 and ...000100).
-- The first query must return no rows: duplicate refund references block the unique index. The
-- others list rows for a person. The migrations leave every row as it is.
\set ON_ERROR_STOP on
BEGIN TRANSACTION READ ONLY;

\echo 'Duplicate stripeRefundId values (blocks the migration; resolve by hand):'
SELECT "stripeRefundId", count(*) FROM "Payment"
WHERE "stripeRefundId" IS NOT NULL GROUP BY 1 HAVING count(*) > 1 ORDER BY 1;

\echo 'PAID payments the new refund workflow will REFUSE (not charged under keyed charging, or no recorded charge reference). Refund these by hand at the provider and reconcile:'
SELECT id, "sessionId", "amountCents", currency, "stripePaymentIntentId", "chargeProtocol", "snapshotAt"
FROM "Payment"
WHERE status = 'PAID' AND "amountCents" > 0
  AND ("chargeProtocol" IS DISTINCT FROM 1 OR "snapshotAt" IS NULL OR "stripePaymentIntentId" IS NULL)
ORDER BY "createdAt";

\echo 'REFUNDED payments (from now on final: status and references cannot change). Any with no stripeRefundId was refunded before this check:'
SELECT id, "stripePaymentIntentId", "stripeRefundId", "refundedAt" FROM "Payment"
WHERE status = 'REFUNDED' ORDER BY "refundedAt";

ROLLBACK;
