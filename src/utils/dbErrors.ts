/**
 * Recognizes specific database errors. Callers must never send their text to a client.
 */
import { Prisma } from "@prisma/client";

// as Prisma 6 prints a PostgreSQL error inside an unknown request error
const EXCLUSION_VIOLATION = 'code: "23P01"';
const DEADLOCK_DETECTED = 'code: "40P01"';
const LOCK_NOT_AVAILABLE = "55P03";
// Prisma's own code for a failed raw query; meta.code holds the SQLSTATE
const PRISMA_RAW_QUERY_FAILED = "P2010";
// Prisma's own code for a write conflict or deadlock
const PRISMA_WRITE_CONFLICT = "P2034";

/**
 * True only for the reservation overlap constraint. Prisma 6 has no error code for exclusion
 * violations, so this reads the message; tests/reservationConstraints.test.ts checks its shape.
 */
export function isReservationOverlapViolation(error: unknown): boolean {
    return (
        error instanceof Prisma.PrismaClientUnknownRequestError &&
        error.message.includes(EXCLUSION_VIOLATION) &&
        error.message.includes("Reservation_no_overlap")
    );
}

/** A statement PostgreSQL aborted to break a deadlock: its transaction cannot commit. */
export function isDeadlock(error: unknown): boolean {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
        return error.code === PRISMA_WRITE_CONFLICT;
    }
    return (
        error instanceof Prisma.PrismaClientUnknownRequestError &&
        error.message.includes(DEADLOCK_DETECTED)
    );
}

/**
 * A raw query that gave up waiting for a lock (lock_timeout). Says nothing about which lock: only
 * the caller that ran the statement knows, so this is deliberately not mapped globally.
 */
export function isLockTimeout(error: unknown): boolean {
    return (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === PRISMA_RAW_QUERY_FAILED &&
        error.meta?.code === LOCK_NOT_AVAILABLE
    );
}
