/**
 * Sessions service talks to database
 */
import {
  ChargerStatus,
  Prisma,
  ReservationStatus,
  SessionStatus,
  UserRole,
} from "@prisma/client";
import { env } from "../../config/env";
import prisma from "../../config/prisma";
import { Actor, assertAdmin, forbidden, loadActor } from "../../utils/actor";
import { afterCommit } from "../../utils/afterCommit";
import { ApiError } from "../../utils/ApiError";
import {
  lockChargers,
  lockReservationRow,
  lockSessionRow,
  runLockingTransaction,
} from "../../utils/chargerRowLock";
import { isActiveSessionViolation } from "../../utils/dbErrors";
import {
  chargeObligation,
  createPaymentObligation,
} from "../billing/billing.service";
import {
  notifyReservationNoShow,
  notifyReservationUnavailable,
  notifySessionCheckedIn,
  notifySessionCheckedOut,
} from "../notifications/notifications.service";
import { checkInWindow } from "./checkInWindow";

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
 * The check-in window of a reservation, from the sessions recorded on its charger.
 */
async function windowFor(
  tx: Prisma.TransactionClient,
  reservation: { id: string; chargerId: string; startTime: Date; endTime: Date },
) {
  const occupancy = await tx.chargingSession.findMany({
    where: {
      chargerId: reservation.chargerId,
      reservationId: { not: reservation.id },
      OR: [{ endedAt: null }, { endedAt: { gt: reservation.startTime } }],
    },
    select: { startedAt: true, endedAt: true },
  });

  return checkInWindow({
    startTime: reservation.startTime,
    endTime: reservation.endTime,
    occupancy,
    earlyMinutes: env.CHECK_IN_EARLY_MINUTES,
    graceMinutes: env.NO_SHOW_GRACE_MINUTES,
  });
}

/** Whether a booking that starts before this one can still check in on the same charger. */
async function earlierBookingPending(
  tx: Prisma.TransactionClient,
  reservation: { id: string; chargerId: string; startTime: Date },
  now: Date,
) {
  const earlier = await tx.reservation.findMany({
    where: {
      id: { not: reservation.id },
      chargerId: reservation.chargerId,
      status: ReservationStatus.CONFIRMED,
      startTime: { lt: reservation.startTime },
      chargingSession: null,
    },
    select: { id: true, chargerId: true, startTime: true, endTime: true },
  });

  for (const other of earlier) {
    if ((await windowFor(tx, other)).latest >= now) return true;
  }
  return false;
}

const chargerNotAvailable = () =>
  new ApiError(409, "Charger is not available for check-in");

/**
 * Check in to a confirmed reservation and start an active charging session (its owner only)
 */
export async function checkInSession(reservationId: string, actor: Actor) {
  // only to learn which charger to lock; everything is read again under the lock
  const stored = await prisma.reservation.findUnique({
    where: { id: reservationId },
    select: { chargerId: true },
  });
  if (!stored) {
    throw new ApiError(404, "Reservation not found");
  }

  let session;
  try {
    session = await runLockingTransaction(async (tx) => {
      await lockChargers(tx, [stored.chargerId]);
      await lockReservationRow(tx, reservationId);
      const current = await loadActor(tx, actor);

      const reservation = await tx.reservation.findUnique({
        where: { id: reservationId },
        include: { charger: true, chargingSession: true },
      });
      if (!reservation) {
        throw new ApiError(404, "Reservation not found");
      }
      if (reservation.userId !== current.id) {
        throw forbidden("Do not have permission to check in to this reservation");
      }
      if (reservation.chargerId !== stored.chargerId) {
        throw new ApiError(409, "Reservation changed during this request; try again");
      }
      if (reservation.status !== ReservationStatus.CONFIRMED) {
        throw new ApiError(409, "Only confirmed reservations can be checked in");
      }
      if (reservation.chargingSession !== null) {
        throw new ApiError(409, "A charging session already exists for this reservation");
      }
      if (reservation.charger.status === ChargerStatus.OUT_OF_SERVICE) {
        throw new ApiError(409, "Charger is out of service");
      }

      const now = new Date();
      const { earliest, latest } = await windowFor(tx, reservation);
      if (now < earliest) {
        throw new ApiError(409, "Check-in is not available yet");
      }
      if (now > latest) {
        throw new ApiError(409, "Check-in window has expired");
      }
      if (reservation.charger.status !== ChargerStatus.AVAILABLE) {
        throw chargerNotAvailable();
      }
      // arriving early must not take the charger from someone still entitled to it
      if (now < reservation.startTime && (await earlierBookingPending(tx, reservation, now))) {
        throw chargerNotAvailable();
      }

      await tx.charger.update({
        where: { id: reservation.chargerId },
        data: { status: ChargerStatus.IN_USE },
      });

      return tx.chargingSession.create({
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
  } catch (error) {
    if (isActiveSessionViolation(error)) throw chargerNotAvailable();
    throw error;
  }

  await afterCommit("check-in notification", () =>
    notifySessionCheckedIn(session.userId, session.id, session.reservationId),
  );

  return session;
}

/**
 * Ends an ACTIVE session in one transaction, holding charger, reservation and session in that
 * order. `authorize` sees the actor and owner as they are after any wait.
 */
async function endActiveSession<T = undefined>(
  sessionId: string,
  actor: Actor,
  authorize: (current: { id: string; role: UserRole }, ownerId: string) => void,
  refusal: string,
  end: { session: SessionStatus; reservation: ReservationStatus; kwhDelivered?: number },
  // further writes that must commit with the session, or not at all
  alongside?: (
    tx: Prisma.TransactionClient,
    ended: Prisma.ChargingSessionGetPayload<{ select: typeof sessionSelect }>,
  ) => Promise<T>,
) {
  // the charger and reservation of a session never change
  const stored = await prisma.chargingSession.findUnique({
    where: { id: sessionId },
    select: { chargerId: true, reservationId: true },
  });
  if (!stored) {
    throw new ApiError(404, "Charging session not found");
  }

  return runLockingTransaction(async (tx) => {
    await lockChargers(tx, [stored.chargerId]);
    await lockReservationRow(tx, stored.reservationId);
    await lockSessionRow(tx, sessionId);
    const current = await loadActor(tx, actor);

    const session = await tx.chargingSession.findUnique({
      where: { id: sessionId },
      select: { userId: true, status: true },
    });
    if (!session) {
      throw new ApiError(404, "Charging session not found");
    }
    authorize(current, session.userId);
    if (session.status !== SessionStatus.ACTIVE) {
      throw new ApiError(409, refusal);
    }

    // frees only a charger in use: one taken out of service stays out of service
    await tx.charger.updateMany({
      where: { id: stored.chargerId, status: ChargerStatus.IN_USE },
      data: { status: ChargerStatus.AVAILABLE },
    });
    await tx.reservation.update({
      where: { id: stored.reservationId },
      data: { status: end.reservation },
    });
    const ended = await tx.chargingSession.update({
      where: { id: sessionId },
      // stamped after the locks, so it is when the charger really became free
      data: { endedAt: new Date(), kwhDelivered: end.kwhDelivered, status: end.session },
      select: sessionSelect,
    });
    return { ended, extra: (await alongside?.(tx, ended)) as T };
  });
}

/**
 * Check out of an active charging session and create a payment (its owner or ADMIN)
 */
export async function checkOutSession(data: CheckOutSessionInput, actor: Actor) {
  // the booked interval of a COMPLETED reservation stays blocked, even after an early check-out
  const { ended: completedSession, extra: obligation } = await endActiveSession(
    data.sessionId,
    actor,
    (current, ownerId) => {
      if (current.role !== UserRole.ADMIN && current.id !== ownerId) {
        throw forbidden("Do not have permission to check out this session");
      }
    },
    "Only active sessions can be checked out",
    {
      session: SessionStatus.COMPLETED,
      reservation: ReservationStatus.COMPLETED,
      kwhDelivered: data.kwhDelivered,
    },
    createPaymentObligation,
  );

  // a failed notification must not stop the charge below
  await afterCommit("check-out notification", () =>
    notifySessionCheckedOut(
      completedSession.userId,
      completedSession.id,
      completedSession.reservationId,
    ),
  );

  // the debt is already recorded; this only tries to collect it
  const payment = obligation.created
    ? await chargeObligation(obligation.payment)
    : obligation.payment;

  return {
    session: completedSession,
    payment,
  };
}

/**
 * Cancels one overdue reservation, if it still is one once locked. Of several processors only the
 * one whose transaction commits the change gets a result.
 */
function cancelIfOverdue(candidate: { id: string; chargerId: string }, actor?: Actor) {
  return runLockingTransaction(async (tx) => {
    await lockChargers(tx, [candidate.chargerId]);
    await lockReservationRow(tx, candidate.id);
    if (actor) assertAdmin(await loadActor(tx, actor));

    const reservation = await tx.reservation.findUnique({
      where: { id: candidate.id },
      include: { charger: true, chargingSession: true },
    });
    if (
      !reservation ||
      reservation.status !== ReservationStatus.CONFIRMED ||
      reservation.chargingSession !== null ||
      // moved while we waited: the next run sees it under its new charger
      reservation.chargerId !== candidate.chargerId
    ) {
      return null;
    }

    const { latest, blocked } = await windowFor(tx, reservation);
    if (new Date() <= latest) return null;

    const cancelled = await tx.reservation.update({
      where: { id: reservation.id },
      data: { status: ReservationStatus.CANCELLED },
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
    // Out-of-service history is not stored: today's status only withholds the no-show notice
    const atFault =
      !blocked && reservation.charger.status !== ChargerStatus.OUT_OF_SERVICE;
    return { cancelled, atFault };
  });
}

/**
 * Cancel confirmed reservations whose check-in window has passed. Safe to run concurrently, in one
 * process or several. `actor` is the ADMIN asking; the scheduler has none.
 */
export async function processNoShowReservations(actor?: Actor) {
  if (actor) assertAdmin(await loadActor(prisma, actor));

  const graceMs = env.NO_SHOW_GRACE_MINUTES * 60 * 1000;
  const candidates = await prisma.reservation.findMany({
    where: {
      status: ReservationStatus.CONFIRMED,
      startTime: { lt: new Date(Date.now() - graceMs) },
      chargingSession: null,
    },
    select: { id: true, chargerId: true },
    orderBy: [{ startTime: "asc" }, { id: "asc" }],
  });

  const cancelledReservations = [];

  for (const candidate of candidates) {
    let result;
    try {
      result = await cancelIfOverdue(candidate, actor);
    } catch (error) {
      // the caller lost the right to ask; anything else is left for the next run
      if (error instanceof ApiError && [401, 403].includes(error.statusCode)) throw error;
      console.error("Failed to process an overdue reservation");
      continue;
    }
    if (!result) continue;

    const { cancelled, atFault } = result;
    const notify = atFault ? notifyReservationNoShow : notifyReservationUnavailable;
    await afterCommit("no-show notification", () => notify(cancelled.userId, cancelled.id));
    cancelledReservations.push(cancelled);
  }

  return cancelledReservations;
}

/**
 * Force stop an active charging session without creating a payment (ADMIN)
 */
export async function abortActiveSession(sessionId: string, actor: Actor) {
  const { ended } = await endActiveSession(
    sessionId,
    actor,
    assertAdmin,
    "Only active sessions can be aborted",
    { session: SessionStatus.ABORTED, reservation: ReservationStatus.CANCELLED },
  );
  return ended;
}
