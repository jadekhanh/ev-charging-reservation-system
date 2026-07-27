/**
 * Notifications controller handles HTTP requests/responses for notification routes
 */
import { NotificationChannel, UserRole } from "@prisma/client";
import { Request, Response } from "express";
import { ApiError } from "../../utils/ApiError";
import {
  getAllNotifications,
  getInAppNotificationsByUserId,
  getNotificationById,
  markAllNotificationsAsRead,
  markNotificationAsRead,
} from "./notifications.service";

/**
 * Get all notifications
 * GET /api/notifications
 */
export async function getNotificationsController(_req: Request, res: Response) {
  // get all notifications
  const notifications = await getAllNotifications();

  return res.status(200).json({
    success: true,
    data: notifications,
  });
}

/**
 * Get current user's notifications
 * GET /api/notifications/me
 */
export async function getMyNotificationsController(
  req: Request,
  res: Response,
) {
  // get current user's id
  const userId = req.user?.id;
  if (!userId) {
    throw new ApiError(401, "Authentication required");
  }

  // get current user's in-app notifications
  const notifications = await getInAppNotificationsByUserId(userId);

  return res.status(200).json({
    success: true,
    data: notifications,
  });
}

/**
 * Get a notification by its id
 * GET /api/notifications/:id
 */
export async function getNotificationByIdController(
  req: Request,
  res: Response,
) {
  // check if notification id is valid
  const { id } = req.params;
  if (typeof id !== "string") {
    throw new ApiError(400, "Invalid notification id");
  }

  // check if notification exists
  const notification = await getNotificationById(id);
  if (!notification) {
    throw new ApiError(404, "Notification not found");
  }

  // check if user has permission to access notification
  if (req.user?.role === UserRole.CUSTOMER) {
    if (notification.userId !== req.user.id) {
      throw new ApiError(
        403,
        "Do not have permission to access this notification",
      );
    }
    if (notification.channel !== NotificationChannel.IN_APP) {
      throw new ApiError(404, "Notification not found");
    }
  }

  return res.status(200).json({
    success: true,
    data: notification,
  });
}

/**
 * Mark a notification as read
 * PATCH /api/notifications/:id/read
 */
export async function markNotificationAsReadController(
  req: Request,
  res: Response,
) {
  // check if notification id is valid
  const { id } = req.params;
  if (typeof id !== "string") {
    throw new ApiError(400, "Invalid notification id");
  }

  // check if notification exists
  const notification = await getNotificationById(id);
  if (!notification) {
    throw new ApiError(404, "Notification not found");
  }

  // check if user has permission to mark notification as read
  if (req.user?.role === UserRole.CUSTOMER) {
    // check if notification belongs to user
    if (notification.userId !== req.user.id) {
      throw new ApiError(
        403,
        "Do not have permission to access this notification",
      );
    }
    if (notification.channel !== NotificationChannel.IN_APP) {
      throw new ApiError(404, "Notification not found");
    }
  }

  const updatedNotification = await markNotificationAsRead(id);

  return res.status(200).json({
    success: true,
    data: updatedNotification,
  });
}

/**
 * Mark all current user's notifications as read
 * PATCH /api/notifications/me/read-all
 */
export async function markAllNotificationsAsReadController(
  req: Request,
  res: Response,
) {
  // get current user's id
  const userId = req.user?.id;
  if (!userId) {
    throw new ApiError(401, "Authentication required");
  }

  // mark all notifications as read
  const notifications = await markAllNotificationsAsRead(userId);

  return res.status(200).json({
    success: true,
    data: notifications,
  });
}
