/**
 * Chargers service talks to database
 */
import {
    ChargerStatus,
    ConnectorType,
    PowerLevel,
    ReservationStatus,
    SessionStatus,
} from "@prisma/client";
import prisma from "../../config/prisma";
import { Actor, assertAdmin, loadActor } from "../../utils/actor";
import { ApiError } from "../../utils/ApiError";
import { lockChargers, runLockingTransaction } from "../../utils/chargerRowLock";

/**
 * Expected data for createCharger(data) and updateCharger(data)
 */
type ChargerInput = {
    stationId: string;
    connectorType: ConnectorType;
    powerLevel: PowerLevel;
    status: ChargerStatus;
}

/**
 * Get all chargers by station in ascending order
 */
export async function getAllChargers() {
    return prisma.charger.findMany({
        select: {
            id: true,
            stationId: true,
            connectorType: true,
            powerLevel: true,
            status: true,
        },
        orderBy: {
            stationId: "asc",
        },
    });
}

/**
 * Get all chargers belonging to a station
 */
export async function getChargersByStationId(stationId: string) {
    return prisma.charger.findMany({
        where: {stationId},
        select: {
            id: true,
            stationId: true,
            connectorType: true,
            powerLevel: true,
            status: true,
        },
    });
}

/**
 * Get a charger by its id
 */
export async function getChargerById(id: string) {
    return prisma.charger.findUnique({
        where: {id},
        select: {
            id: true,
            stationId: true,
            connectorType: true,
            powerLevel: true,
            status: true,
            station: {
                select: {
                    id: true,
                    name: true,
                    city: true,
                    state: true,
                    zipCode: true,
                }
            }
        },
    });
}

const onlyCheckInSetsInUse = () =>
    new ApiError(409, "Only a check-in can mark a charger IN_USE");

/**
 * Create a new charger
 */
export async function createCharger(data: ChargerInput) {
    if (data.status === ChargerStatus.IN_USE) throw onlyCheckInSetsInUse();
    return prisma.charger.create({
        data,
        select: {
            id: true,
            stationId: true,
            connectorType: true,
            powerLevel: true,
            status: true,
        },
    });
}

/**
 * Update an existing charger (ADMIN). Locks it, so the change cannot cross a check-in or booking.
 * During a session it may go OUT_OF_SERVICE, but not be freed or moved.
 */
export async function updateCharger(actor: Actor, id: string, data: Partial<ChargerInput>) {
    return runLockingTransaction(async (tx) => {
        await lockChargers(tx, [id]);
        assertAdmin(await loadActor(tx, actor));

        const current = await tx.charger.findUnique({
            where: {id},
            select: {stationId: true, status: true},
        });
        // a missing charger is reported by the update below
        if (current) {
            const active = await tx.chargingSession.findFirst({
                where: {chargerId: id, status: SessionStatus.ACTIVE},
                select: {id: true},
            });
            if (data.status === ChargerStatus.IN_USE && current.status !== ChargerStatus.IN_USE) {
                throw onlyCheckInSetsInUse();
            }
            if (active && data.status === ChargerStatus.AVAILABLE) {
                throw new ApiError(409, "This charger has an active charging session");
            }
            if (data.stationId !== undefined && data.stationId !== current.stationId) {
                const booked = await tx.reservation.findFirst({
                    where: {
                        chargerId: id,
                        status: ReservationStatus.CONFIRMED,
                        endTime: {gt: new Date()},
                    },
                    select: {id: true},
                });
                if (active || booked) {
                    throw new ApiError(409, "This charger has sessions or bookings at its station");
                }
            }
        }

        return tx.charger.update({
            where: {id},
            data,
            select: {
                id: true,
                stationId: true,
                connectorType: true,
                powerLevel: true,
                status: true,
            },
        });
    });
}

/**
 * Delete a charger by its id
 */
export async function deleteCharger(id: string) {
    return prisma.charger.delete({
        where: {id},
        select: {
            id: true,
            stationId: true,
            connectorType: true,
            powerLevel: true,
            status: true,
        },
    });
}