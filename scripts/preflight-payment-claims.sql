-- Read-only check to run before the payment claim migrations (20261216000000 and ...000100).
-- Nothing here blocks the migrations. Both queries list work for a person: the migrations leave
-- these rows as they are, and nothing charges them automatically (chargeProtocol stays NULL).
\set ON_ERROR_STOP on
BEGIN TRANSACTION READ ONLY;

\echo 'PENDING payments written before keyed charging. A charge may already have reached the provider without an idempotency key: check the provider before any action:'
SELECT id, "sessionId", "userId", "amountCents", currency, "snapshotAt", "stripePaymentIntentId", "createdAt"
FROM "Payment" WHERE status = 'PENDING' ORDER BY "createdAt";

\echo 'FAILED payments (the provider may have charged despite a recorded failure):'
SELECT id, "sessionId", "amountCents", currency, "stripePaymentIntentId", "createdAt"
FROM "Payment" WHERE status = 'FAILED' ORDER BY "createdAt";

ROLLBACK;
