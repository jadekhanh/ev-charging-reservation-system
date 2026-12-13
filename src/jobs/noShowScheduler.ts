import { env } from "../config/env";
import { processNoShowReservations } from "../modules/sessions/sessions.service";

/**
 * Start a background job that cancels no-show reservations on an interval
 */
export function startNoShowScheduler() {
  if (env.NODE_ENV === "test") {
    return;
  }

  // calculate the interval in milliseconds
  const intervalMs = env.NO_SHOW_PROCESS_INTERVAL_MINUTES * 60 * 1000;

  let running = false;
  setInterval(async () => {
    // a slow run must not overlap the next one; other instances are safe on their own
    if (running) return;
    running = true;
    try {
      // process no-show reservations
      const cancelledReservations = await processNoShowReservations();

      // if there are any cancelled reservations, log the number of cancelled reservations
      if (cancelledReservations.length > 0) {
        console.log(
          `Processed ${cancelledReservations.length} no-show reservation(s)`,
        );
      }
    } catch (error) {
      console.error("No-show scheduler failed:", error);
    } finally {
      running = false;
    }
  }, intervalMs);
}
