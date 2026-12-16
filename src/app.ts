/**
 * Assemble backend pieces together by connecting middleware and routes
 * Build Express app
 */
import cors from "cors"; // CORS allows front and backend on different ports to communicate
import express from "express";
import { env } from "./config/env";
import { swaggerDocs, swaggerSetup } from "./config/swagger";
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
// liveness and readiness come first: no CORS, body parsing, rate limiting or authentication
app.use(healthRoutes);
// while starting or draining nothing else is served
app.use(lifecycleGate);
// app uses CORS to communicate to ports
app.use(cors());
// app uses JSON request bodies
app.use(express.json({ limit: "100kb" }));
// app applies rate limiter globally so every request passes through it
app.use(APIRateLimiter);
// app runs Swagger docs
app.use("/api-docs", swaggerDocs, swaggerSetup);

// connect all routes
app.use("/api/auth", authRoutes);
app.use("/api/stations", stationRoutes);
app.use("/api/chargers", chargerRoutes);
app.use("/api/users", userRoutes);
app.use("/api/reservations", reservationRoutes);
app.use("/api/availability", availabilityRoutes);
app.use("/api/sessions", sessionRoutes);
app.use("/api/billing", billingRoutes);
app.use("/api/notifications", notificationRoutes);

// adds global middlewares: if no route is matched, notFoundHandler runs and errorHandler catches thrown errors
app.use(notFoundHandler);
app.use(errorHandler);

// export app so server.ts can use it
export default app;
