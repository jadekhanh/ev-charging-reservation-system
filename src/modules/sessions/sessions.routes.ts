/**
 * Session routes creates router for charging session module
 */
import { UserRole } from "@prisma/client";
import { Router } from "express";
import { asyncHandler } from "../../middleware/asyncHandler";
import { allowRole, requireAuth } from "../../middleware/auth.middleware";
import { validateRequest } from "../../middleware/validateRequest.middleware";
import {
  abortSessionController,
  checkInSessionController,
  checkOutSessionController,
  getMySessionsController,
  getSessionByIdController,
  getSessionsController,
  processNoShowsController,
} from "./sessions.controller";
import { checkInSessionSchema, checkOutSessionSchema } from "./sessions.schema";

const router = Router();

/**
 * Get all charging sessions
 * GET /api/sessions
 * Only accessible to admins
 */
router.get(
  "/",
  requireAuth,
  allowRole(UserRole.ADMIN),
  asyncHandler(getSessionsController),
);

/**
 * Get current user's charging sessions
 * GET /api/sessions/me
 */
router.get(
  "/me",
  requireAuth,
  allowRole(UserRole.ADMIN, UserRole.CUSTOMER),
  asyncHandler(getMySessionsController),
);

/**
 * Check in to a confirmed reservation
 * POST /api/sessions/check-in
 */
router.post(
  "/check-in",
  requireAuth,
  allowRole(UserRole.ADMIN, UserRole.CUSTOMER),
  validateRequest(checkInSessionSchema),
  asyncHandler(checkInSessionController),
);

/**
 * Process no-show reservations: confirmed reservations that are not checked in by the 15-miute grace period
 * POST /api/sessions/process-no-shows
 * Only accessible to admins
 */
router.post(
  "/process-no-shows",
  requireAuth,
  allowRole(UserRole.ADMIN),
  asyncHandler(processNoShowsController),
);

/**
 * Get a charging session by its id
 * GET /api/sessions/:id
 */
router.get(
  "/:id",
  requireAuth,
  allowRole(UserRole.ADMIN, UserRole.CUSTOMER),
  asyncHandler(getSessionByIdController),
);

/**
 * Check out of an active charging session
 * POST /api/sessions/:id/check-out
 */
router.post(
  "/:id/check-out",
  requireAuth,
  allowRole(UserRole.ADMIN, UserRole.CUSTOMER),
  validateRequest(checkOutSessionSchema),
  asyncHandler(checkOutSessionController),
);

/**
 * Abort an active charging session
 * POST /api/sessions/:id/abort
 * Only accessible to admins
 * Admin aborts a session without creating a payment
 */
router.post(
  "/:id/abort",
  requireAuth,
  allowRole(UserRole.ADMIN),
  asyncHandler(abortSessionController),
);

export default router;
