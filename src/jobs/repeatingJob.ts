import { errorFields, logger } from "../utils/logger";

/**
 * A repeating job whose runs never overlap in this process. A run that is still going makes the
 * next tick a no-op; a failing run is logged and the next tick tries again. Other instances need
 * no coordination: the work itself is claimed or locked per row.
 *
 * stop() prevents any new tick from starting and resolves once a run already in progress has
 * finished, so shutdown can wait for in-flight work.
 */
export function createRecoveryJob(options: {
  intervalMs: number;
  run: () => Promise<unknown>;
  label: string;
}) {
  let current: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  async function execute() {
    try {
      await options.run();
    } catch (error) {
      logger.error("job_failed", { label: options.label, ...errorFields(error) });
    }
  }

  async function tick() {
    if (stopped || current) return false;
    current = execute();
    try {
      await current;
    } finally {
      current = undefined;
    }
    return true;
  }

  return {
    tick,
    start() {
      if (!timer && !stopped) timer = setInterval(tick, options.intervalMs);
    },
    stop(): Promise<void> {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      return (current ?? Promise.resolve()).then(() => undefined);
    },
  };
}

/** What the server keeps to stop a scheduler during shutdown. */
export interface JobHandle {
  stop(): Promise<void>;
}

export const NOOP_JOB: JobHandle = { stop: async () => undefined };
