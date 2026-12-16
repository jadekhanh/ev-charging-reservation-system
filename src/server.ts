/**
 * Starts the backend: listens, connects dependencies, starts schedulers, then marks the instance
 * ready. SIGTERM/SIGINT and fatal errors run one idempotent graceful shutdown.
 */
import "./config/assertNodeEnvSet"; // must stay first: refuses to start with NODE_ENV unset
import { once } from "events";
import http from "http";
import app from "./app";
import { env } from "./config/env";
import prisma from "./config/prisma";
import { closeRedis, connectRedis } from "./config/redis";
import { JobHandle } from "./jobs/repeatingJob";
import { startNoShowScheduler } from "./jobs/noShowScheduler";
import { startPaymentRecoveryScheduler } from "./jobs/paymentRecoveryScheduler";
import { closeHttpServer } from "./lifecycle/httpDrain";
import { createShutdown } from "./lifecycle/shutdown";
import { getState, markDraining, markReady } from "./lifecycle/state";

const STARTUP_STEP_TIMEOUT_MS = 15000;

let server: http.Server | undefined;
const jobs: JobHandle[] = [];

function draining() {
  return getState() === "draining";
}

/** Logs only the error name and code: messages from Prisma and body parsers can quote request data. */
function describe(error: unknown): string {
  const e = (typeof error === "object" && error !== null ? error : {}) as { name?: unknown; code?: unknown };
  return `${typeof e.name === "string" ? e.name : typeof error}${typeof e.code === "string" ? ` (${e.code})` : ""}`;
}

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), STARTUP_STEP_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const shutdown = createShutdown({
  beginDraining: markDraining,
  stopJobs: () => Promise.all(jobs.map((job) => job.stop())),
  closeServer: () => closeHttpServer(server),
  forceCloseConnections: () => server?.closeAllConnections(),
  cleanups: [closeRedis, () => prisma.$disconnect()],
  timeoutMs: env.SHUTDOWN_TIMEOUT_MS,
  exit: (code) => process.exit(code),
  log: (message) => console.log(message),
});

async function startServer() {
  try {
    server = app.listen(env.PORT);
    await once(server, "listening");
    server.requestTimeout = env.REQUEST_TIMEOUT_MS;
    server.headersTimeout = env.HEADERS_TIMEOUT_MS;
    server.keepAliveTimeout = env.KEEP_ALIVE_TIMEOUT_MS;
    if (draining()) return;

    await withTimeout(connectRedis(), "Redis connection");
    if (draining()) return;
    await withTimeout(prisma.$queryRaw`SELECT 1`, "Database check");

    // No await between this check and the transition: a signal cannot slip in between, and neither
    // the schedulers nor "ready" can follow a shutdown that has begun.
    if (draining()) return;
    jobs.push(startNoShowScheduler(), startPaymentRecoveryScheduler());
    if (!markReady()) {
      await Promise.all(jobs.map((job) => job.stop()));
      return;
    }
    console.log(`Server running on ${env.PORT}`);
  } catch (error) {
    if (draining()) return; // the shutdown in progress owns cleanup and the exit code
    console.error(`Failed to start server: ${describe(error)}`);
    void shutdown.run("startup failure", 1);
  }
}

function fatal(kind: string, error: unknown) {
  console.error(`${kind}: ${describe(error)}`);
  void shutdown.run(kind, 1);
}

process.on("SIGTERM", () => void shutdown.run("SIGTERM"));
process.on("SIGINT", () => void shutdown.run("SIGINT"));
process.on("uncaughtException", (error) => fatal("uncaughtException", error));
process.on("unhandledRejection", (reason) => fatal("unhandledRejection", reason));

void startServer();
