/**
 * Notification routes creates router for notifications module
 */
import { UserRole } from "@prisma/client";
import { Router } from "express";
import { asyncHandler } from "../../middleware/asyncHandler";
import { allowRole, requireAuth } from "../../middleware/auth.middleware";
import {
  getMyNotificationsController,
  getNotificationByIdController,
  getNotificationsController,
  markAllNotificationsAsReadController,
  markNotificationAsReadController,
} from "./notifications.controller";

const router = Router();

/**
 * Get all notifications
 * GET /api/notifications
 * Only admin can get all notifications of all users
 */
router.get(
  "/",
  requireAuth,
  allowRole(UserRole.ADMIN),
  asyncHandler(getNotificationsController),
);

/**
 * Get current user's notifications
 * GET /api/notifications/me
 */
router.get(
  "/me",
  requireAuth,
  allowRole(UserRole.ADMIN, UserRole.CUSTOMER),
  asyncHandler(getMyNotificationsController),
);

/**
 * Mark all current user's notifications as read
 * PATCH /api/notifications/me/read-all
 */
router.patch(
  "/me/read-all",
  requireAuth,
  allowRole(UserRole.ADMIN, UserRole.CUSTOMER),
  asyncHandler(markAllNotificationsAsReadController),
);

/**
 * Get a notification by its id
 * GET /api/notifications/:id
 */
router.get(
  "/:id",
  requireAuth,
  allowRole(UserRole.ADMIN, UserRole.CUSTOMER),
  asyncHandler(getNotificationByIdController),
);

/**
 * Mark a notification as read
 * PATCH /api/notifications/:id/read
 */
router.patch(
  "/:id/read",
  requireAuth,
  allowRole(UserRole.ADMIN, UserRole.CUSTOMER),
  asyncHandler(markNotificationAsReadController),
);

export default router;
