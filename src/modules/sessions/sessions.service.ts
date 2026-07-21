/**
 * Sessions service talks to database
 */
import {
  ChargerStatus,
  ReservationStatus,
  SessionStatus,
} from "@prisma/client";
import { env } from "../../config/env";
import prisma from "../../config/prisma";
import { ApiError } from "../../utils/ApiError";
import { createPaymentForSession } from "../billing/billing.service";
import {
  notifyReservationNoShow,
  notifySessionCheckedIn,
  notifySessionCheckedOut,
} from "../notifications/notifications.service";

/**
 * Expected session output
 */
const sessionSelect = {
  id: true,
  reservationId: true,
  userId: true,
  chargerId: true,
  stationId: true,
  startedAt: true,
  endedAt: true,
  kwhDelivered: true,
  status: true,
  createdAt: true,
  updatedAt: true,
};

/**
 * Expected data for checkOutSession(data)
 */
type CheckOutSessionInput = {
  sessionId: string;
  kwhDelivered?: number;
};

/**
 * Calculate the earliest and latest allowed check-in times for a reservation
 */
function getCheckInWindow(reservationStartTime: Date) {
  const earlyCheckInMs = env.CHECK_IN_EARLY_MINUTES * 60 * 1000;
  const lateCheckInMs = env.NO_SHOW_GRACE_MINUTES * 60 * 1000;

  return {
    earliestCheckIn: new Date(reservationStartTime.getTime() - earlyCheckInMs),
    latestCheckIn: new Date(reservationStartTime.getTime() + lateCheckInMs),
  };
}

/**
 * Get all charging sessions in descending start time order
 */
export async function getAllSessions() {
  return prisma.chargingSession.findMany({
    select: sessionSelect,
    orderBy: {
      startedAt: "desc",
    },
  });
}

/**
 * Get all charging sessions belonging to a user in descending start time order
 */
export async function getSessionsByUserId(userId: string) {
  return prisma.chargingSession.findMany({
    where: { userId },
    select: sessionSelect,
    orderBy: {
      startedAt: "desc",
    },
  });
}

/**
 * Get a charging session by its id
 */
export async function getSessionById(id: string) {
  return prisma.chargingSession.findUnique({
    where: { id },
    select: sessionSelect,
  });
}

/**
 * Check in to a confirmed reservation and start an active charging session
 */
export async function checkInSession(reservationId: string, userId: string) {
  // get reservation by id
  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    include: {
      charger: true,
      chargingSession: true,
    },
  });

  // if reservation not found, throw an error
  if (!reservation) {
    throw new ApiError(404, "Reservation not found");
  }

  // check if this user owns the reservation
  if (reservation.userId !== userId) {
    throw new ApiError(
      403,
      "Do not have permission to check in to this reservation",
    );
  }

  // only confirmed reservations can be checked in
  if (reservation.status !== ReservationStatus.CONFIRMED) {
    throw new ApiError(409, "Only confirmed reservations can be checked in");
  }

  // if a check-in already happens for this reservation
  if (reservation.chargingSession !== null) {
    throw new ApiError(
      409,
      "A charging session already exists for this reservation",
    );
  }

  // if charger is out of service, throw an error
  if (reservation.charger.status === ChargerStatus.OUT_OF_SERVICE) {
    throw new ApiError(409, "Charger is out of service");
  }

  // get current time
  const now = new Date();
  // get the earliest and latest allowed check-in times
  const { earliestCheckIn, latestCheckIn } = getCheckInWindow(
    reservation.startTime,
  );

  // check if current time is within the allowed check-in window
  if (now < earliestCheckIn) {
    throw new ApiError(409, "Check-in is not available yet");
  }

  // if current time is past the latest allowed check-in time, throw an error
  if (now > latestCheckIn) {
    throw new ApiError(409, "Check-in window has expired");
  }

  // create a charging session
  const session = await prisma.$transaction(async (transaction) => {
    // get charger by id
    const charger = await transaction.charger.findUnique({
      where: { id: reservation.chargerId },
    });

    // if charger not found, throw an error
    if (!charger) {
      throw new ApiError(404, "Charger not found");
    }

    // re-check availability of charger: if charger is not available, throw an error
    if (charger.status !== ChargerStatus.AVAILABLE) {
      throw new ApiError(409, "Charger is not available for check-in");
    }

    // mark charger as in use
    await transaction.charger.update({
      where: { id: reservation.chargerId },
      data: {
        status: ChargerStatus.IN_USE,
      },
    });

    // create active charging session
    return transaction.chargingSession.create({
      data: {
        reservationId: reservation.id,
        userId: reservation.userId,
        chargerId: reservation.chargerId,
        stationId: reservation.stationId,
        status: SessionStatus.ACTIVE,
      },
      select: sessionSelect,
    });
  });

  // notify the user that their charging session started
  await notifySessionCheckedIn(
    session.userId,
    session.id,
    session.reservationId,
  );

  return session;
}

/**
 * Check out of an active charging session and create a payment
 */
export async function checkOutSession(data: CheckOutSessionInput) {
  // get session by id
  const session = await prisma.chargingSession.findUnique({
    where: { id: data.sessionId },
    include: {
      reservation: true,
      payment: true,
    },
  });

  // if session not found, throw an error
  if (!session) {
    throw new ApiError(404, "Charging session not found");
  }

  // if session is not active, throw an error
  if (session.status !== SessionStatus.ACTIVE) {
    throw new ApiError(409, "Only active sessions can be checked out");
  }

  // get current time
  const endedAt = new Date();

  // create a completed session
  const completedSession = await prisma.$transaction(async (transaction) => {
    // free the charger
    await transaction.charger.update({
      where: { id: session.chargerId },
      data: {
        status: ChargerStatus.AVAILABLE,
      },
    });

    // mark reservation as completed
    await transaction.reservation.update({
      where: { id: session.reservationId },
      data: {
        status: ReservationStatus.COMPLETED,
      },
    });

    // update session status to completed
    return transaction.chargingSession.update({
      where: { id: session.id },
      data: {
        endedAt,
        kwhDelivered: data.kwhDelivered,
        status: SessionStatus.COMPLETED,
      },
      select: sessionSelect,
    });
  });

  // notify the user that their charging session ended
  await notifySessionCheckedOut(
    completedSession.userId,
    completedSession.id,
    completedSession.reservationId,
  );

  // create and charge payment after session is completed
  const payment = await createPaymentForSession({
    sessionId: completedSession.id,
    userId: completedSession.userId,
    reservationId: completedSession.reservationId,
    stationId: completedSession.stationId,
    chargerId: completedSession.chargerId,
    startedAt: completedSession.startedAt,
    endedAt,
    kwhDelivered: data.kwhDelivered,
  });

  return {
    session: completedSession,
    payment,
  };
}

/**
 * Cancel confirmed reservations that were never checked in past the grace period
 */
export async function processNoShowReservations() {
  // get current time
  const now = new Date();
  // get the grace period in milliseconds
  const graceMs = env.NO_SHOW_GRACE_MINUTES * 60 * 1000;

  // find confirmed reservations past grace period with no charging session
  const noShowReservations = await prisma.reservation.findMany({
    where: {
      status: ReservationStatus.CONFIRMED,
      startTime: {
        lt: new Date(now.getTime() - graceMs),
      },
      chargingSession: null,
    },
  });

  // list of cancelled reservations
  const cancelledReservations = [];

  // loop through each no-show reservation
  for (const reservation of noShowReservations) {
    // update reservation status to CANCELLED
    const cancelled = await prisma.reservation.update({
      where: { id: reservation.id },
      data: {
        status: ReservationStatus.CANCELLED,
      },
      select: {
        id: true,
        userId: true,
        stationId: true,
        chargerId: true,
        startTime: true,
        endTime: true,
        status: true,
      },
    });

    // notify the user that their reservation was cancelled for no-show
    await notifyReservationNoShow(cancelled.userId, cancelled.id);

    cancelledReservations.push(cancelled);
  }

  return cancelledReservations;
}

/**
 * Force stop an active charging session without creating a payment
 */
export async function abortActiveSession(sessionId: string) {
  // get session by id
  const session = await prisma.chargingSession.findUnique({
    where: { id: sessionId },
  });

  // if session not found, throw an error
  if (!session) {
    throw new ApiError(404, "Charging session not found");
  }

  // if session is not active, throw an error
  if (session.status !== SessionStatus.ACTIVE) {
    throw new ApiError(409, "Only active sessions can be aborted");
  }

  // abort the active session
  return prisma.$transaction(async (transaction) => {
    // free the charger
    await transaction.charger.update({
      where: { id: session.chargerId },
      data: {
        status: ChargerStatus.AVAILABLE,
      },
    });

    // cancel the reservation
    await transaction.reservation.update({
      where: { id: session.reservationId },
      data: {
        status: ReservationStatus.CANCELLED,
      },
    });

    // update session status to aborted
    return transaction.chargingSession.update({
      where: { id: session.id },
      data: {
        endedAt: new Date(),
        status: SessionStatus.ABORTED,
      },
      select: sessionSelect,
    });
  });
}
