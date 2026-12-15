import { env } from "../config/env";
import { processDuePayments } from "../modules/billing/billing.service";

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
 * Starts the background job that retries payments left PENDING by an uncertain charge. Skipped in
 * tests, which call processDuePayments directly.
 */
export function startPaymentRecoveryScheduler() {
  if (env.NODE_ENV === "test") {
    return;
  }

  const job = createRecoveryJob({
    intervalMs: env.PAYMENT_RECOVERY_INTERVAL_SECONDS * 1000,
    label: "Payment recovery",
    run: async () => {
      const result = await processDuePayments({ limit: env.PAYMENT_RECOVERY_BATCH_SIZE });
      if (result.exhausted > 0 || result.attempted > 0) {
        console.log(
          `Payment recovery: ${result.attempted} attempted, ${result.failed} failed, ${result.exhausted} moved to review`,
        );
      }
    },
  });
  job.start();
}
