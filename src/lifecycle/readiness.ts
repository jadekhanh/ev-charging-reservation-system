import { LifecycleState } from "./state";

/**
 * Bounded, single-flight dependency probe. At most one underlying operation per dependency is ever
 * outstanding: probes that arrive while it runs share it, and once it has exceeded the timeout
 * later probes fail immediately instead of starting another. The guard is released only when the
 * underlying operation actually settles, not when the wait times out, so repeated probes against a
 * hung dependency cannot pile up work.
 */
export function createProbe(run: () => Promise<unknown>, timeoutMs: number): () => Promise<boolean> {
  let inflight: Promise<boolean> | undefined;
  let overdue = false;

  return async () => {
    if (!inflight) {
      overdue = false;
      const timer = setTimeout(() => {
        overdue = true;
      }, timeoutMs);
      let started: Promise<unknown>;
      try {
        started = Promise.resolve(run());
      } catch (error) {
        started = Promise.reject(error);
      }
      const operation = started.then(
        () => true,
        () => false,
      );
      inflight = operation.finally(() => {
        clearTimeout(timer);
        overdue = false;
        inflight = undefined;
      });
    }
    if (overdue) return false;

    let waitTimer: NodeJS.Timeout | undefined;
    const wait = new Promise<boolean>((resolve) => {
      waitTimer = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
      return await Promise.race([inflight, wait]);
    } finally {
      clearTimeout(waitTimer);
    }
  };
}

export interface ReadinessResult {
  ready: boolean;
  state: LifecycleState;
  checks?: { database: "ok" | "fail"; redis: "ok" | "fail" };
}

/** Readiness: lifecycle state is checked before AND after the asynchronous dependency checks. */
export function createReadiness(options: {
  getState: () => LifecycleState;
  database: () => Promise<boolean>;
  redis: () => Promise<boolean>;
}): () => Promise<ReadinessResult> {
  return async () => {
    if (options.getState() !== "ready") return { ready: false, state: options.getState() };
    const [database, redis] = await Promise.all([options.database(), options.redis()]);
    const after = options.getState(); // shutdown may have begun while the checks ran
    return {
      ready: after === "ready" && database && redis,
      state: after,
      checks: { database: database ? "ok" : "fail", redis: redis ? "ok" : "fail" },
    };
  };
}
