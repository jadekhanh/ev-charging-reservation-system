/**
 * Liveness and readiness probes. Mounted before CORS, body parsing, rate limiting and
 * authentication, so a probe is never throttled or refused.
 */
import { Router } from "express";
import { env } from "../../config/env";
import prisma from "../../config/prisma";
import redis from "../../config/redis";
import { createProbe, createReadiness } from "../../lifecycle/readiness";
import { getState } from "../../lifecycle/state";

const router = Router();

const checkDatabase = createProbe(() => prisma.$queryRaw`SELECT 1`, env.READINESS_TIMEOUT_MS);
const checkRedis = createProbe(async () => {
  if (!redis.isReady) throw new Error("Redis is not ready");
  await redis.withCommandOptions({ timeout: env.READINESS_TIMEOUT_MS }).ping();
}, env.READINESS_TIMEOUT_MS);

const readiness = createReadiness({ getState, database: checkDatabase, redis: checkRedis });

/** Liveness: the process is running. No dependency work, 200 in every lifecycle state. */
router.get("/healthz", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.status(200).json({ success: true, data: { status: "alive" } });
});

/** Readiness: 200 only while ready and both dependencies answered within the bound. */
router.get("/readyz", async (_req, res) => {
  res.set("Cache-Control", "no-store");
  const result = await readiness();
  if (result.ready) {
    return res.status(200).json({ success: true, data: { status: "ready", checks: result.checks } });
  }
  return res.status(503).json({
    success: false,
    message: "Service not ready",
    data: { status: result.state, checks: result.checks },
  });
});

export default router;
