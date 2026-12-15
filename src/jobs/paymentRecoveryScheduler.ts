import { env } from "../config/env";
import { processDuePayments, processDueRefunds } from "../modules/billing/billing.service";

/**
 * A repeating job whose runs never overlap in this process. A run that is still going makes the
 * next tick a no-op; a failing run is logged and the next tick tries again. Other instances need
 * no coordination: the payment claim decides who works on what.
 */
export function createRecoveryJob(options: {
  intervalMs: number;
  run: () => Promise<unknown>;
  label: string;
}) {
  let running = false;
  let timer: NodeJS.Timeout | undefined;

  async function tick() {
    if (running) return false;
    running = true;
    try {
      await options.run();
    } catch (error) {
      console.error(`${options.label} failed:`, error);
    } finally {
      running = false;
    }
    return true;
  }

  return {
    tick,
    start() {
      if (!timer) timer = setInterval(tick, options.intervalMs);
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}

/**
 * Starts the background job that retries payments left PENDING by an uncertain charge and refunds
 * left REFUND_PENDING by an uncertain refund. Skipped in tests, which call the processors directly.
 */
export function startPaymentRecoveryScheduler() {
  if (env.NODE_ENV === "test") {
    return;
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
          console.error(`${labels[i]} recovery failed:`, result.reason);
        } else if (result.value.exhausted > 0 || result.value.attempted > 0) {
          console.log(
            `${labels[i]} recovery: ${result.value.attempted} attempted, ${result.value.failed} failed, ${result.value.exhausted} moved to review`,
          );
        }
      });
    },
  });
  job.start();
}
