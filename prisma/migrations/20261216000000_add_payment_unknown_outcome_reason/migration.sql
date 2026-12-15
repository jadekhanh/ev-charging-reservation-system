-- Separate migration: PostgreSQL cannot use a new enum value in the transaction that adds it.
ALTER TYPE "PaymentReviewReason" ADD VALUE 'PROVIDER_OUTCOME_UNKNOWN';
