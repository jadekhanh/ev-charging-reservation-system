/**
 * The one lock that serializes booking changes for a charger: its PostgreSQL row.
 *
 * Lock order everywhere: Charger (ascending id) → Reservation → ChargingSession. Never lock a
 * charger while holding a reservation row. The lock ends with the transaction, so it cannot
 * expire while the work it protects can still commit.
 */
import { Prisma } from "@prisma/client";
import prisma from "../config/prisma";
import { ApiError } from "./ApiError";
import { isLockTimeout } from "./dbErrors";

/**
 * Runs a transaction with bounded lock and statement waits. READ COMMITTED: every statement after
 * a lock is granted sees what the previous holder committed.
 */
export function runLockingTransaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>) {
    return prisma.$transaction(
        async (tx) => {
            await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`;
            await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`;
            return work(tx);
        },
        { isolationLevel: "ReadCommitted", maxWait: 2000, timeout: 10000 },
    );
}

/**
 * Locks the chargers, one at a time in id order so two requests cannot wait on each other. A
 * missing charger locks nothing: the caller reports it. NO KEY UPDATE leaves foreign key checks
 * of other inserts free to proceed.
 */
export async function lockChargers(tx: Prisma.TransactionClient, chargerIds: string[]) {
    for (const id of [...new Set(chargerIds)].sort()) {
        try {
            await tx.$queryRaw`SELECT id FROM "Charger" WHERE id = ${id} FOR NO KEY UPDATE`;
        } catch (error) {
            // only a timeout on this statement means the charger is contended
            if (isLockTimeout(error)) {
                throw new ApiError(409, "This charger is currently being checked");
            }
            throw error;
        }
    }
}

/** Only after lockChargers, when a charger is involved. */
export function lockReservationRow(tx: Prisma.TransactionClient, id: string) {
    return tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${id} FOR UPDATE`;
}

/** Only after lockReservationRow. */
export function lockSessionRow(tx: Prisma.TransactionClient, id: string) {
    return tx.$queryRaw`SELECT id FROM "ChargingSession" WHERE id = ${id} FOR UPDATE`;
}
