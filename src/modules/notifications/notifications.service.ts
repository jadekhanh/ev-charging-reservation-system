/**
 * Notifications service talks to database
 */
import {
  NotificationChannel,
  NotificationStatus,
  NotificationType,
  Prisma,
} from "@prisma/client";
import prisma from "../../config/prisma";
import { ApiError } from "../../utils/ApiError";
import { formatPaymentAmount } from "../../utils/formatCurrency";
import { notificationProvider } from "./notification.provider";

/**
 * Expected notification output
 */
const notificationSelect = {
  id: true,
  userId: true,
  type: true,
  channel: true,
  status: true,
  title: true,
  body: true,
  isRead: true,
  metadata: true,
  sentAt: true,
  readAt: true,
  createdAt: true,
  updatedAt: true,
};

/**
 * Expected data for sendNotification(data)
 */
type SendNotificationInput = {
  userId: string;
  type: NotificationType;
  title: string;
  body: string;
  metadata?: Prisma.InputJsonValue;
  sendEmail?: boolean;
};

/**
 * Format a date and time for notification messages
 */
function formatNotificationDateTime(date: Date) {
  return date.toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

/**
 * Get all notifications in descending creation order
 */
export async function getAllNotifications() {
  return prisma.notification.findMany({
    select: notificationSelect,
    orderBy: {
      createdAt: "desc",
    },
  });
}

/**
 * Get all notifications belonging to a user in descending creation order
 */
export async function getNotificationsByUserId(userId: string) {
  return prisma.notification.findMany({
    where: { userId },
    select: notificationSelect,
    orderBy: {
      createdAt: "desc",
    },
  });
}

/**
 * Get in-app notifications for a user's inbox (excludes email delivery records)
 */
export async function getInAppNotificationsByUserId(userId: string) {
  return prisma.notification.findMany({
    where: {
      userId,
      channel: NotificationChannel.IN_APP,
    },
    select: notificationSelect,
    orderBy: {
      createdAt: "desc",
    },
  });
}

/**
 * Get a notification by its id
 */
export async function getNotificationById(id: string) {
  return prisma.notification.findUnique({
    where: { id },
    select: notificationSelect,
  });
}

/**
 * Mark a notification as read
 */
export async function markNotificationAsRead(id: string) {
  // get notification
  const notification = await prisma.notification.findUnique({
    where: { id },
    select: notificationSelect,
  });
  if (!notification) {
    throw new ApiError(404, "Notification not found");
  }

  // if the notification is already read, return it
  if (notification.isRead) {
    return notification;
  }

  // update notification as read
  return prisma.notification.update({
    where: { id },
    data: {
      isRead: true,
      readAt: new Date(),
    },
    select: notificationSelect,
  });
}

/**
 * Mark all unread in-app notifications as read for a user's inbox
 */
export async function markAllNotificationsAsRead(userId: string) {
  await prisma.notification.updateMany({
    where: {
      userId,
      channel: NotificationChannel.IN_APP,
      isRead: false,
    },
    data: {
      isRead: true,
      readAt: new Date(),
    },
  });

  return getInAppNotificationsByUserId(userId);
}

/**
 * Create and deliver a notification through in-app and optional email channels
 * sendNotification(data) creates more than 1 row for the same event:
 * 1/ Always 1 IN_APP notification row
 * 2/ Usually one EMAIL notification (created as PENDING, sent via mock provider, then updated to SENT or FAILED)
 * This function returns both records
 */
export async function sendNotification(data: SendNotificationInput) {
  // get user
  const user = await prisma.user.findUnique({
    where: { id: data.userId },
    select: {
      email: true,
    },
  });
  if (!user) {
    throw new ApiError(404, "User not found");
  }

  // all notifications to return later
  const notifications = [];

  // create in-app notification and add to notifications list
  const inAppNotification = await prisma.notification.create({
    data: {
      userId: data.userId,
      type: data.type,
      channel: NotificationChannel.IN_APP,
      status: NotificationStatus.SENT,
      title: data.title,
      body: data.body,
      metadata: data.metadata,
      sentAt: new Date(),
    },
    select: notificationSelect,
  });
  notifications.push(inAppNotification);

  // if email notification is also requested, create it and add to notifications list
  if (data.sendEmail !== false) {
    const emailNotification = await prisma.notification.create({
      data: {
        userId: data.userId,
        type: data.type,
        channel: NotificationChannel.EMAIL,
        status: NotificationStatus.PENDING, // status is PENDING until sent via mock provider
        title: data.title,
        body: data.body,
        metadata: data.metadata,
      },
      select: notificationSelect,
    });

    // send email notification
    const emailResult = await notificationProvider.sendEmail({
      notificationId: emailNotification.id,
      to: user.email,
      subject: data.title,
      body: data.body,
    });

    // update email notification status after sending
    const updatedEmailNotification = await prisma.notification.update({
      where: { id: emailNotification.id },
      data: {
        status:
          emailResult.status === "SENT" // if email was sent successfully, update status to SENT
            ? NotificationStatus.SENT
            : NotificationStatus.FAILED,
        sentAt: emailResult.status === "SENT" ? new Date() : undefined, // if email was sent successfully, update sentAt to current date and time
      },
      select: notificationSelect,
    });
    notifications.push(updatedEmailNotification);
  }

  // return all notifications
  return notifications;
}

/**
 * Notify a user that their reservation was confirmed
 */
export async function notifyReservationConfirmed(
  userId: string,
  reservationId: string,
) {
  const occurredAt = new Date();

  return sendNotification({
    userId,
    type: NotificationType.RESERVATION_CONFIRMED,
    title: "Reservation confirmed",
    body: `Your charging reservation has been confirmed on ${formatNotificationDateTime(occurredAt)}.`,
    metadata: {
      reservationId,
      occurredAt: occurredAt.toISOString(),
    },
  });
}

/**
 * Notify a user that their reservation was cancelled as a no-show
 */
export async function notifyReservationNoShow(
  userId: string,
  reservationId: string,
) {
  const occurredAt = new Date();

  return sendNotification({
    userId,
    type: NotificationType.RESERVATION_NO_SHOW,
    title: "Reservation cancelled for no-show",
    body: `Your reservation was cancelled because check-in did not occur within the grace period on ${formatNotificationDateTime(occurredAt)}.`,
    metadata: {
      reservationId,
      occurredAt: occurredAt.toISOString(),
    },
  });
}

/**
 * The reservation was cancelled, but the customer is not at fault. Reuses the no-show type: a new
 * type would need a migration.
 */
export async function notifyReservationUnavailable(
  userId: string,
  reservationId: string,
) {
  const occurredAt = new Date();

  return sendNotification({
    userId,
    type: NotificationType.RESERVATION_NO_SHOW,
    title: "Reservation cancelled: charger unavailable",
    body: `Your reservation was cancelled because the charger was not available, on ${formatNotificationDateTime(occurredAt)}. This is not recorded as a no-show.`,
    metadata: {
      reservationId,
      occurredAt: occurredAt.toISOString(),
      reason: "charger_unavailable",
    },
  });
}

/**
 * Notify a user that they checked in to a charging session
 */
export async function notifySessionCheckedIn(
  userId: string,
  sessionId: string,
  reservationId: string,
) {
  const occurredAt = new Date();

  return sendNotification({
    userId,
    type: NotificationType.SESSION_CHECKED_IN,
    title: "Charging session started",
    body: `You have checked in and your charging session is now active as of ${formatNotificationDateTime(occurredAt)}.`,
    metadata: {
      sessionId,
      reservationId,
      occurredAt: occurredAt.toISOString(),
    },
  });
}

/**
 * Notify a user that they checked out of a charging session
 */
export async function notifySessionCheckedOut(
  userId: string,
  sessionId: string,
  reservationId: string,
) {
  const occurredAt = new Date();

  return sendNotification({
    userId,
    type: NotificationType.SESSION_CHECKED_OUT,
    title: "Charging session completed",
    body: `Your charging session has ended successfully on ${formatNotificationDateTime(occurredAt)}.`,
    metadata: {
      sessionId,
      reservationId,
      occurredAt: occurredAt.toISOString(),
    },
  });
}

/**
 * Notify a user that a payment was completed
 */
export async function notifyPaymentPaid(
  userId: string,
  paymentId: string,
  amountCents: number,
  currency: string,
) {
  const occurredAt = new Date();
  const formattedAmount = formatPaymentAmount(amountCents, currency);

  return sendNotification({
    userId,
    type: NotificationType.PAYMENT_PAID,
    title: "Payment received",
    body: `Your payment of ${formattedAmount} was processed successfully on ${formatNotificationDateTime(occurredAt)}.`,
    metadata: {
      paymentId,
      amountCents,
      currency,
      occurredAt: occurredAt.toISOString(),
    },
  });
}

/**
 * Notify a user that a payment was refunded
 */
export async function notifyPaymentRefunded(
  userId: string,
  paymentId: string,
  amountCents: number,
  currency: string,
) {
  const occurredAt = new Date();
  const formattedAmount = formatPaymentAmount(amountCents, currency);

  return sendNotification({
    userId,
    type: NotificationType.PAYMENT_REFUNDED,
    title: "Payment refunded",
    body: `Your payment of ${formattedAmount} was refunded on ${formatNotificationDateTime(occurredAt)}.`,
    metadata: {
      paymentId,
      amountCents,
      currency,
      occurredAt: occurredAt.toISOString(),
    },
  });
}
