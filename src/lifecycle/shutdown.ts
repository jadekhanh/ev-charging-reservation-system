/**
 * Idempotent graceful shutdown with every side effect injected, so ordering, idempotency, the
 * deadline and exit codes can be unit tested.
 *
 * Order: mark unready and stop accepting work -> stop schedulers (awaiting their running tick)
 * and drain HTTP in parallel -> only then close Redis and Prisma -> exit. If the deadline passes
 * first, connections are cut and the process exits 1.
 */
export interface ShutdownDeps {
  beginDraining: () => void;
  stopJobs: () => Promise<unknown>;
  closeServer: () => Promise<unknown>;
  forceCloseConnections: () => void;
  cleanups: Array<() => Promise<unknown>>;
  timeoutMs: number;
  exit: (code: number) => void;
  log: (event: "shutdown_started" | "shutdown_ignored" | "shutdown_deadline", reason?: string) => void;
}

export function createShutdown(deps: ShutdownDeps) {
  let running: Promise<void> | undefined;
  let finished = false;

  function finish(code: number) {
    if (finished) return;
    finished = true;
    deps.exit(code);
  }

  function run(reason: string, exitCode = 0): Promise<void> {
    if (running) {
      deps.log("shutdown_ignored", reason);
      return running;
    }
    deps.log("shutdown_started", reason);
    running = (async () => {
      deps.beginDraining();
      const deadline = setTimeout(() => {
        deps.log("shutdown_deadline");
        try {
          deps.forceCloseConnections();
        } catch {
          // exiting anyway
        }
        finish(1);
      }, deps.timeoutMs);

      let code = exitCode;
      const work = await Promise.allSettled([deps.stopJobs(), deps.closeServer()]);
      if (work.some((r) => r.status === "rejected")) code = 1;
      // connections are only closed once nothing can still use them
      const cleanup = await Promise.allSettled(deps.cleanups.map((fn) => fn()));
      if (cleanup.some((r) => r.status === "rejected")) code = 1;

      clearTimeout(deadline);
      finish(code);
    })();
    return running;
  }

  return { run, isRunning: () => running !== undefined };
}
