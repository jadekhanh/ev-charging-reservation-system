/**
 * Reservations service talks to database
 */
import {
  ChargerStatus,
  Prisma,
  ReservationStatus,
  SessionStatus,
  UserRole,
} from "@prisma/client";
import prisma from "../../config/prisma";
import redis from "../../config/redis";
import { ApiError } from "../../utils/ApiError";
import {
  Actor,
  CurrentActor,
  assertAdmin,
  forbidden,
  loadActor,
} from "../../utils/actor";
import { withChargerLock } from "../../utils/chargerLock";
import {
  createHoldKey,
  hasOverlappingHold,
} from "../../utils/reservationHolds";
import { notifyReservationConfirmed } from "../notifications/notifications.service";
import { reservationUpdateSchema } from "./reservations.schema";

/**
 * Expected data for createReservationHold(data), confirmReservation(data)
 */
type ReservationInput = {
  userId: string;
  stationId: string;
  chargerId: string;
  startTime: Date;
  endTime: Date;
};

/**
 * Expected output
 */
const reservationSelect = {
  id: true,
  userId: true,
  stationId: true,
  chargerId: true,
  startTime: true,
  endTime: true,
  status: true,
};

/**
 * Check if a confirmed reservation already exists for the a charger and time range
 */
async function hasReservationConflict(
  chargerId: string,
  startTime: Date,
  endTime: Date,
) {
  const existingReservation = await prisma.reservation.findFirst({
    where: {
      // check if they have same charger and this reservation is already confirmed
      chargerId,
      status: ReservationStatus.CONFIRMED,
      // check overlapping time slot: if existing startTime < new endTime and existing endTime > new startTime
      startTime: {
        lt: endTime,
      },
      endTime: {
        gt: startTime,
      },
    },
  });

  // return true if such reservation exists
  return Boolean(existingReservation);
}

function assertOwnerOrAdmin(current: CurrentActor, ownerId: string) {
  if (current.role !== UserRole.ADMIN && current.id !== ownerId) {
    throw forbidden("Do not have permission to access this reservation");
  }
}

function listReservations(where: Prisma.ReservationWhereInput) {
  return prisma.reservation.findMany({
    where,
    select: reservationSelect,
    orderBy: {
      id: "asc",
    },
  });
}

/**
 * Get all reservations in ascending order (ADMIN)
 */
export async function getAllReservations(actor: Actor) {
  assertAdmin(await loadActor(prisma, actor));
  return listReservations({});
}

/**
 * Get all reservations belonging to a station (ADMIN)
 */
export async function getReservationsByStationId(actor: Actor, stationId: string) {
  assertAdmin(await loadActor(prisma, actor));
  return listReservations({ stationId });
}

/**
 * Get all reservations belonging to a user (that user or ADMIN)
 */
export async function getReservationsByUserId(actor: Actor, userId: string) {
  const current = await loadActor(prisma, actor);
  if (current.id !== userId) assertAdmin(current);
  return listReservations({ userId });
}

/**
 * Get all reservations belonging to a charger (ADMIN)
 */
export async function getReservationsByChargerId(actor: Actor, chargerId: string) {
  assertAdmin(await loadActor(prisma, actor));
  return listReservations({ chargerId });
}

/**
 * Get a reservation by its id (its owner or ADMIN)
 */
export async function getReservationById(actor: Actor, id: string) {
  const current = await loadActor(prisma, actor);
  const reservation = await prisma.reservation.findUnique({
    where: { id },
    select: reservationSelect,
  });
  if (!reservation) {
    throw new ApiError(404, "Reservation not found");
  }
  assertOwnerOrAdmin(current, reservation.userId);
  return reservation;
}

/**
 * Runs a change to one reservation in a transaction that first locks its row. Everything `work`
 * reads afterwards, including the actor's role, is current as of the end of any wait for the lock.
 */
function withReservationRow<T>(
  id: string,
  work: (tx: Prisma.TransactionClient) => Promise<T>,
) {
  return prisma.$transaction(
    async (tx) => {
      // maxWait + timeout must stay below the charger lock's TTL
      await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
      await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`;
      await tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${id} FOR UPDATE`;
      return work(tx);
    },
    { isolationLevel: "ReadCommitted", maxWait: 2000, timeout: 8000 },
  );
}

/**
 * Move a CONFIRMED reservation with no charging session (ADMIN). Only the times and charger can
 * change; the station follows the charger.
 */
export async function updateReservation(actor: Actor, id: string, input: unknown) {
  // refuse before touching Redis; the check that counts is inside the transaction
  assertAdmin(await loadActor(prisma, actor));

  const parsed = reservationUpdateSchema.safeParse(input);
  if (!parsed.success) {
    throw new ApiError(400, "Invalid reservation update");
  }
  const changes = parsed.data;

  const stored = await prisma.reservation.findUnique({
    where: { id },
    select: { chargerId: true },
  });
  if (!stored) {
    throw new ApiError(404, "Reservation not found");
  }
  const chargerId = changes.chargerId ?? stored.chargerId;

  return withChargerLock(chargerId, () =>
    withReservationRow(id, async (tx) => {
      assertAdmin(await loadActor(tx, actor));

      const current = await tx.reservation.findUnique({
        where: { id },
        include: { chargingSession: { select: { id: true } } },
      });
      if (!current) {
        throw new ApiError(404, "Reservation not found");
      }
      if (current.status !== ReservationStatus.CONFIRMED) {
        throw new ApiError(409, "Only confirmed reservations can be updated");
      }
      if (current.chargingSession) {
        throw new ApiError(409, "A charging session already exists for this reservation");
      }
      // the lock must be for the charger we are about to write
      if (changes.chargerId === undefined && current.chargerId !== chargerId) {
        throw new ApiError(409, "Reservation changed during this request; try again");
      }

      const startTime = changes.startTime ?? current.startTime;
      const endTime = changes.endTime ?? current.endTime;
      if (endTime <= startTime) {
        throw new ApiError(400, "endTime must be after startTime");
      }
      const startMoved = startTime.getTime() !== current.startTime.getTime();
      if (startMoved && startTime.getTime() < Date.now()) {
        throw new ApiError(400, "startTime cannot be moved into the past");
      }

      const charger = await tx.charger.findUnique({
        where: { id: chargerId },
        select: { stationId: true, status: true },
      });
      if (!charger) {
        throw new ApiError(404, "Charger not found");
      }
      if (chargerId !== current.chargerId && charger.status === ChargerStatus.OUT_OF_SERVICE) {
        throw new ApiError(409, "Charger is out of service");
      }

      // holds before reservations: a confirm removes its hold only after committing, so a hold
      // missed here is visible to the query below
      if (await hasOverlappingHold(chargerId, startTime, endTime)) {
        throw new ApiError(409, "This charger time slot is currently being held");
      }
      const conflict = await tx.reservation.findFirst({
        where: {
          id: { not: id },
          chargerId,
          status: { not: ReservationStatus.CANCELLED },
          startTime: { lt: endTime },
          endTime: { gt: startTime },
        },
        select: { id: true },
      });
      if (conflict) {
        throw new ApiError(409, "This charger time slot is already reserved");
      }

      // explicit allowlist: nothing else from the caller is ever written
      return tx.reservation.update({
        where: { id },
        data: { startTime, endTime, chargerId, stationId: charger.stationId },
        select: reservationSelect,
      });
    }),
  );
}

/**
 * Delete a reservation by its id (ADMIN)
 */
export async function deleteReservation(actor: Actor, id: string) {
  return withReservationRow(id, async (tx) => {
    assertAdmin(await loadActor(tx, actor));
    return tx.reservation.delete({
      where: { id },
      select: reservationSelect,
    });
  });
}

/**
 * Cancel a reservation by its id (its owner or ADMIN)
 */
export async function cancelReservation(actor: Actor, id: string) {
  return withReservationRow(id, async (tx) => {
    const current = await loadActor(tx, actor);

    // get reservation by id
    const reservation = await tx.reservation.findUnique({
      where: { id },
      include: {
        chargingSession: true,
      },
    });

    // if reservation not found, throw an error
    if (!reservation) {
      throw new ApiError(404, "Reservation not found");
    }
    assertOwnerOrAdmin(current, reservation.userId);

    // if reservation has an active charging session, throw an error
    if (reservation.chargingSession?.status === SessionStatus.ACTIVE) {
      throw new ApiError(
        409,
        "Cannot cancel a reservation with an active charging session",
      );
    }

    // if reservation is completed, throw an error
    if (reservation.status === ReservationStatus.COMPLETED) {
      throw new ApiError(409, "Completed reservations cannot be cancelled");
    }

    // update reservation status to CANCELLED
    return tx.reservation.update({
      where: { id },
      data: {
        status: ReservationStatus.CANCELLED,
      },
      select: reservationSelect,
    });
  });
}

/**
 * Confirm a new reservation from existing Redis reservation hold
 */
export async function confirmReservation(data: ReservationInput) {
  const holdKey = createHoldKey(data.chargerId, data.startTime, data.endTime);

  // check if we have a reservation hold first
  const existingHold = await redis.get(holdKey);
  if (!existingHold) {
    throw new ApiError(409, "Reservation hold expired or does not exist");
  }

  // check if there exists a reservation that overlaps this time slot at this charger
  const reservation = await prisma.$transaction(async (tx) => {
    const existingReservation = await tx.reservation.findFirst({
      where: {
        chargerId: data.chargerId,
        status: {
          not: ReservationStatus.CANCELLED,
        },
        startTime: {
          lt: data.endTime,
        },
        endTime: {
          gt: data.startTime,
        },
      },
    });

    // if there's already a reservation
    if (existingReservation) {
      throw new ApiError(409, "This charger time slot is already reserved");
    }

    // if not, create a new one
    return tx.reservation.create({
      data: {
        ...data,
        status: ReservationStatus.CONFIRMED,
      },
      select: reservationSelect,
    });
  });

  // delete the Redis reservation hold
  await redis.del(holdKey);

  // notify the user that their reservation was confirmed
  await notifyReservationConfirmed(reservation.userId, reservation.id);

  return reservation;
}

/**
 * Create a temporary reservation hold using Redis
 */
export async function createReservationHold(data: ReservationInput) {
  // short distributed lock for this charger
  const lockKey = `lock:${data.chargerId}`;

  const lock = await redis.set(lockKey, "locked", {
    EX: 5,
    NX: true,
  });

  // if another request already holds the lock, stop request
  if (!lock) {
    throw new ApiError(409, "This charger is currently being checked");
  }

  try {
    // check if there's a confirmed reservation conflict with this charger for this time slot
    const hasConflict = await hasReservationConflict(
      data.chargerId,
      data.startTime,
      data.endTime,
    );

    if (hasConflict) {
      throw new ApiError(409, "This charger time slot is already reserved");
    }

    // check if there's an overlapping temporary Redis hold
    const hasHoldConflict = await hasOverlappingHold(
      data.chargerId,
      data.startTime,
      data.endTime,
    );

    if (hasHoldConflict) {
      throw new ApiError(409, "This charger time slot is currently being held");
    }

    // unique Redis key for this hold
    const holdKey = createHoldKey(data.chargerId, data.startTime, data.endTime);

    // store temporary hold for 5 minutes
    await redis.set(holdKey, JSON.stringify(data), {
      EX: 300,
      NX: true,
    });

    // return reservation hold info
    return {
      holdKey,
      expiresInSeconds: 300,
      ...data,
    };
  } finally {
    // always release lock even if request fails
    await redis.del(lockKey);
  }
}
