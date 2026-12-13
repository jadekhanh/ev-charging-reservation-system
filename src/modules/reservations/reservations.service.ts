/**
 * Reservations service talks to database
 */
import { randomUUID } from "node:crypto";
import {
  ChargerStatus,
  Prisma,
  ReservationStatus,
  SessionStatus,
  UserRole,
} from "@prisma/client";
import prisma from "../../config/prisma";
import { ApiError } from "../../utils/ApiError";
import {
  Actor,
  CurrentActor,
  assertAdmin,
  forbidden,
  loadActor,
} from "../../utils/actor";
import { boundedRedis } from "../../utils/boundedRedis";
import { lockChargers, runLockingTransaction } from "../../utils/chargerRowLock";
import { compareAndDelete } from "../../utils/compareAndDelete";
import { isDeadlock } from "../../utils/dbErrors";
import {
  createHoldKey,
  hasOverlappingHold,
} from "../../utils/reservationHolds";
import { notifyReservationConfirmed } from "../notifications/notifications.service";
import { reservationUpdateSchema, storedHoldSchema } from "./reservations.schema";

/**
 * Expected data for createReservationHold and confirmReservation. The owner is always the actor:
 * userId is only checked for agreement.
 */
type ReservationInput = {
  userId?: string;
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
 * The one overlap rule: every reservation that is not CANCELLED blocks its half-open interval.
 * The database enforces the same rule (Reservation_no_overlap).
 */
async function hasReservationConflict(
  db: Prisma.TransactionClient,
  chargerId: string,
  startTime: Date,
  endTime: Date,
  exceptId?: string,
) {
  const conflict = await db.reservation.findFirst({
    where: {
      ...(exceptId ? { id: { not: exceptId } } : {}),
      chargerId,
      status: { not: ReservationStatus.CANCELLED },
      startTime: { lt: endTime },
      endTime: { gt: startTime },
    },
    select: { id: true },
  });

  return Boolean(conflict);
}

/** A failure here leaves a hold that expires on its own; it never fails the request. */
async function removeHold(holdKey: string, value: string) {
  // deletes only our own value, never a replacement
  await compareAndDelete(holdKey, value).catch(() => {
    console.error("Failed to remove a reservation hold; it expires on its own");
  });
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

function lockReservationRow(tx: Prisma.TransactionClient, id: string) {
  return tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${id} FOR UPDATE`;
}

/**
 * Runs a change to one reservation in a transaction that first locks its row. Everything `work`
 * reads afterwards, including the actor's role, is current as of the end of any wait for the lock.
 * For changes that only free a slot: anything that takes one must lock the charger first.
 */
function withReservationRow<T>(
  id: string,
  work: (tx: Prisma.TransactionClient) => Promise<T>,
) {
  return runLockingTransaction(async (tx) => {
    await lockReservationRow(tx, id);
    return work(tx);
  });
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

  return runLockingTransaction(async (tx) => {
    // both the charger being left and the one being taken, then the reservation
    await lockChargers(tx, [stored.chargerId, chargerId]);
    await lockReservationRow(tx, id);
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
    // it moved while we waited: we do not hold the lock of the charger it is on now
    if (current.chargerId !== stored.chargerId) {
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

    if (await hasOverlappingHold(chargerId, startTime, endTime)) {
      throw new ApiError(409, "This charger time slot is currently being held");
    }
    if (await hasReservationConflict(tx, chargerId, startTime, endTime, id)) {
      throw new ApiError(409, "This charger time slot is already reserved");
    }

    // explicit allowlist: nothing else from the caller is ever written
    return tx.reservation.update({
      where: { id },
      data: { startTime, endTime, chargerId, stationId: charger.stationId },
      select: reservationSelect,
    });
  });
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

async function assertChargerAtStation(
  db: Prisma.TransactionClient,
  chargerId: string,
  stationId: string,
) {
  const charger = await db.charger.findUnique({
    where: { id: chargerId },
    select: { stationId: true },
  });
  if (!charger) {
    throw new ApiError(404, "Charger not found");
  }
  if (charger.stationId !== stationId) {
    throw new ApiError(409, "Charger does not belong to this station");
  }
}

/** Never deletes or repairs a bad value: it expires on its own. */
function parseStoredHold(raw: string, requested: ReservationInput) {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    value = undefined;
  }
  const parsed = storedHoldSchema.safeParse(value);
  // the content must agree with the key it was found under
  if (
    !parsed.success ||
    parsed.data.chargerId !== requested.chargerId ||
    parsed.data.startTime.getTime() !== requested.startTime.getTime() ||
    parsed.data.endTime.getTime() !== requested.endTime.getTime()
  ) {
    throw new ApiError(409, "Reservation hold is invalid");
  }
  return parsed.data;
}

/**
 * Runs an insert transaction, and once more if PostgreSQL aborted its insert to break a deadlock
 * (two overlapping inserts can deadlock on the exclusion constraint). Only an error from the
 * insert itself is retried: COMMIT was never sent, so nothing was written. An error from anywhere
 * else, COMMIT included, is never retried.
 */
async function retryDeadlockedInsert<T>(
  work: (
    tx: Prisma.TransactionClient,
    insert: <R>(statement: PromiseLike<R>) => Promise<R>,
  ) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    let deadlocked = false;
    try {
      // a new transaction each time, so `work` locks and revalidates again
      return await runLockingTransaction((tx) =>
        work(tx, async (statement) => {
          try {
            return await statement;
          } catch (error) {
            deadlocked = isDeadlock(error);
            throw error;
          }
        }),
      );
    } catch (error) {
      if (!deadlocked || attempt > 1) throw error;
    }
  }
}

/**
 * Confirm a new reservation from existing Redis reservation hold. Only the user who created the
 * hold may confirm it, ADMIN included. The reservation is built from the stored hold, and a
 * refused attempt writes nothing to Redis or the database.
 */
export async function confirmReservation(actor: Actor, data: ReservationInput) {
  const current = await loadActor(prisma, actor);
  if (Number.isNaN(data.startTime.getTime()) || Number.isNaN(data.endTime.getTime())) {
    throw new ApiError(400, "Invalid reservation time");
  }
  const holdKey = createHoldKey(data.chargerId, data.startTime, data.endTime);

  // check if we have a reservation hold first
  const storedValue = await boundedRedis((client) => client.get(holdKey));
  if (!storedValue) {
    throw new ApiError(409, "Reservation hold expired or does not exist");
  }
  const hold = parseStoredHold(storedValue, data);

  if (hold.userId !== current.id) {
    throw forbidden("This reservation hold belongs to another user");
  }
  if (
    (data.userId !== undefined && data.userId !== hold.userId) ||
    data.stationId !== hold.stationId
  ) {
    throw new ApiError(409, "Request does not match the reservation hold");
  }

  const reservation = await retryDeadlockedInsert(async (tx, insert) => {
    await lockChargers(tx, [hold.chargerId]);
    await loadActor(tx, actor);
    // While we hold the charger nobody can replace this hold, so it is enough to see here that
    // it is still the one we checked: not expired, not replaced.
    if ((await boundedRedis((client) => client.get(holdKey))) !== storedValue) {
      throw new ApiError(409, "Reservation hold expired or does not exist");
    }
    // the charger may have moved since the hold was created
    await assertChargerAtStation(tx, hold.chargerId, hold.stationId);

    if (await hasReservationConflict(tx, hold.chargerId, hold.startTime, hold.endTime)) {
      throw new ApiError(409, "This charger time slot is already reserved");
    }

    // if not, create a new one, from the stored hold only
    return insert(
      tx.reservation.create({
        data: {
          userId: hold.userId,
          stationId: hold.stationId,
          chargerId: hold.chargerId,
          startTime: hold.startTime,
          endTime: hold.endTime,
          status: ReservationStatus.CONFIRMED,
        },
        select: reservationSelect,
      }),
    );
  });

  // The reservation is committed: nothing below may report it as failed.
  await removeHold(holdKey, storedValue);
  await notifyReservationConfirmed(reservation.userId, reservation.id).catch(() => {
    console.error("Failed to send a reservation confirmation notification");
  });

  return reservation;
}

/**
 * Create a temporary reservation hold using Redis
 */
export async function createReservationHold(actor: Actor, data: ReservationInput) {
  const userId = (await loadActor(prisma, actor)).id;
  if (data.userId !== undefined && data.userId !== userId) {
    throw new ApiError(409, "userId does not match the authenticated user");
  }
  // also false for invalid dates
  if (!(data.endTime > data.startTime)) {
    throw new ApiError(400, "endTime must be after startTime");
  }
  // refuse before queueing on the charger; the check that counts is inside the transaction
  await assertChargerAtStation(prisma, data.chargerId, data.stationId);

  const hold = {
    userId,
    stationId: data.stationId,
    chargerId: data.chargerId,
    startTime: data.startTime,
    endTime: data.endTime,
  };
  // unique Redis key for this slot, and a value that is unique to this hold
  const holdKey = createHoldKey(data.chargerId, data.startTime, data.endTime);
  const value = JSON.stringify({ holdId: randomUUID(), ...hold });
  let writeAttempted = false;

  try {
    await runLockingTransaction(async (tx) => {
      await lockChargers(tx, [data.chargerId]);
      await loadActor(tx, actor);
      await assertChargerAtStation(tx, data.chargerId, data.stationId);

      if (await hasReservationConflict(tx, data.chargerId, data.startTime, data.endTime)) {
        throw new ApiError(409, "This charger time slot is already reserved");
      }
      if (await hasOverlappingHold(data.chargerId, data.startTime, data.endTime)) {
        throw new ApiError(409, "This charger time slot is currently being held");
      }

      // the charger lock makes the checks and this write exclusive
      writeAttempted = true;
      const stored = await boundedRedis((client) =>
        client.set(holdKey, value, { EX: 300, NX: true }),
      );
      if (!stored) {
        throw new ApiError(409, "This charger time slot is currently being held");
      }
    });
  } catch (error) {
    // A SET we stopped waiting for may still run. This is queued behind it on the same
    // connection; if Redis is unreachable the stray hold lasts until its TTL.
    if (writeAttempted) await removeHold(holdKey, value);
    throw error;
  }

  // return reservation hold info
  return {
    holdKey,
    expiresInSeconds: 300,
    ...hold,
  };
}
