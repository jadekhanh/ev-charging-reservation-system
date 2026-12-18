import { env } from "../config/env";
import { createRecoveryJob, JobHandle, NOOP_JOB } from "./repeatingJob";
import { errorFields, logger } from "../utils/logger";
import { processDuePayments, processDueRefunds } from "../modules/billing/billing.service";

export { createRecoveryJob };

/**
 * Starts the background job that retries payments left PENDING by an uncertain charge and refunds
 * left REFUND_PENDING by an uncertain refund. Skipped in tests, which call the processors directly.
 * The returned handle stops new ticks and waits for a run in progress.
 */
export function startPaymentRecoveryScheduler(): JobHandle {
  if (env.NODE_ENV === "test") {
    return NOOP_JOB;
  }

  const job = createRecoveryJob({
    intervalMs: env.PAYMENT_RECOVERY_INTERVAL_SECONDS * 1000,
    label: "Payment recovery",
    run: async () => {
      // a failing charge pass must not skip the refund pass
      const results = await Promise.allSettled([
        processDuePayments({ limit: env.PAYMENT_RECOVERY_BATCH_SIZE }),
        processDueRefunds({ limit: env.PAYMENT_RECOVERY_BATCH_SIZE }),
      ]);
      const labels = ["Payment", "Refund"];
      results.forEach((result, i) => {
        if (result.status === "rejected") {
          logger.error("job_failed", { label: labels[i], ...errorFields(result.reason) });
        } else if (result.value.exhausted > 0 || result.value.attempted > 0) {
          logger.info("job_summary", { label: labels[i], count: result.value.attempted });
        }
      });
    },
  });
  job.start();
  return job;
}
