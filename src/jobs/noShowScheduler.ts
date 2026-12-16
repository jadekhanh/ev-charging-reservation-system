import { env } from "../config/env";
import { processNoShowReservations } from "../modules/sessions/sessions.service";
import { createRecoveryJob, JobHandle, NOOP_JOB } from "./repeatingJob";

/**
 * Start a background job that cancels no-show reservations on an interval. Runs never overlap in
 * this process; other instances are safe on their own (one locked transaction per reservation).
 * The returned handle stops new ticks and waits for a run in progress.
 */
export function startNoShowScheduler(): JobHandle {
  if (env.NODE_ENV === "test") {
    return NOOP_JOB;
  }

  const job = createRecoveryJob({
    intervalMs: env.NO_SHOW_PROCESS_INTERVAL_MINUTES * 60 * 1000,
    label: "No-show scheduler",
    run: async () => {
      const cancelledReservations = await processNoShowReservations();
      if (cancelledReservations.length > 0) {
        console.log(`Processed ${cancelledReservations.length} no-show reservation(s)`);
      }
    },
  });
  job.start();
  return job;
}
