/**
 * Assemble backend pieces together by connecting middleware and routes
 * Build Express app
 */
import express, { Router } from "express";
import { BODY_LIMIT, createCors } from "./config/cors";
import { env } from "./config/env";
import { parseAccessLog } from "./config/productionConfig";
import { createAccessLog, markMount } from "./middleware/accessLog.middleware";
import { requestId, restoreRequestContext } from "./middleware/requestId.middleware";
import { lifecycleGate } from "./middleware/lifecycleGate.middleware";
import { errorHandler } from "./middleware/error.middleware";
import { notFoundHandler } from "./middleware/notFound.middleware";
import { APIRateLimiter } from "./middleware/rateLimiter.middleware";
import healthRoutes from "./modules/health/health.routes";
import authRoutes from "./modules/auth/auth.routes";
import availabilityRoutes from "./modules/availability/availability.routes";
import billingRoutes from "./modules/billing/billing.routes";
import chargerRoutes from "./modules/chargers/chargers.routes";
import notificationRoutes from "./modules/notifications/notifications.routes";
import reservationRoutes from "./modules/reservations/reservations.routes";
import sessionRoutes from "./modules/sessions/sessions.routes";
import stationRoutes from "./modules/stations/stations.routes";
import userRoutes from "./modules/users/users.routes";

// creates Express app
const app = express();
// trust proxy is off unless TRUST_PROXY is a hop count (see parseTrustProxy); never "true"
app.set("trust proxy", env.TRUST_PROXY);
// every request gets a server-generated ID first, then one access-log line (probes excluded).
// ACCESS_LOG is validated at startup (env.ts) and read per request so a test can opt in.
app.use(requestId);
app.use(createAccessLog({ enabled: () => parseAccessLog(process.env.ACCESS_LOG, env.NODE_ENV === "test") }));
// liveness and readiness come next: no CORS, body parsing, rate limiting or authentication
app.use(healthRoutes);
// while starting or draining nothing else is served. Those 503s come from before CORS, so they
// may lack CORS headers; that is acceptable for a response that only asks the client to retry.
app.use(lifecycleGate);
// explicit origin allowlist; answers preflights (and so never counts them against the limiter)
app.use(createCors({ origins: env.CORS_ORIGINS, production: env.NODE_ENV === "production" }));
// the rate limiter runs before the body is read, so throttled requests are never parsed
app.use(APIRateLimiter);
// app uses JSON request bodies; larger ones are refused with 413 by the error handler
app.use(express.json({ limit: BODY_LIMIT }));
// body parsing resumes outside the request context; restore it for handlers and services
app.use(restoreRequestContext);
// API docs are mounted only when enabled (off by default in production); the module is not even
// loaded otherwise, so its route scan never runs
if (env.ENABLE_SWAGGER) {
  const { swaggerDocs, swaggerSetup } = require("./config/swagger") as typeof import("./config/swagger");
  app.use("/api-docs", swaggerDocs, swaggerSetup);
}

// connect all routes; each mount is marked so access logs show templates, never raw URLs
const mounts: Array<[string, Router]> = [
  ["/api/auth", authRoutes],
  ["/api/stations", stationRoutes],
  ["/api/chargers", chargerRoutes],
  ["/api/users", userRoutes],
  ["/api/reservations", reservationRoutes],
  ["/api/availability", availabilityRoutes],
  ["/api/sessions", sessionRoutes],
  ["/api/billing", billingRoutes],
  ["/api/notifications", notificationRoutes],
];
for (const [mount, router] of mounts) {
  app.use(mount, markMount(mount), router);
}

// adds global middlewares: if no route is matched, notFoundHandler runs and errorHandler catches thrown errors
app.use(notFoundHandler);
app.use(errorHandler);

// export app so server.ts can use it
export default app;
