-- Separate migration: PostgreSQL cannot use a new enum value in the transaction that adds it.
ALTER TYPE "PaymentStatus" ADD VALUE 'REFUND_PENDING';
ALTER TYPE "PaymentReviewReason" ADD VALUE 'REFUND_OUTCOME_UNKNOWN';
ALTER TYPE "PaymentEventType" ADD VALUE 'REFUND_REQUESTED';
ALTER TYPE "PaymentEventType" ADD VALUE 'REFUND_COMPLETED';
ALTER TYPE "PaymentEventType" ADD VALUE 'REFUND_FAILED';
ALTER TYPE "PaymentEventType" ADD VALUE 'REFUND_EXHAUSTED';
ALTER TYPE "PaymentEventType" ADD VALUE 'REFUND_REVIEW';
ALTER TYPE "PaymentEventType" ADD VALUE 'RESOLVE_REFUNDED';
