/**
 * The short per-charger Redis lock, shared by key with createReservationHold.
 */
import { randomUUID } from "node:crypto";
import redis from "../config/redis";
import { ApiError } from "./ApiError";
import { compareAndDelete } from "./compareAndDelete";

/** Must outlast the longest work done under the lock. */
const TTL_SECONDS = 15;

export async function withChargerLock<T>(chargerId: string, work: () => Promise<T>): Promise<T> {
    const key = `lock:${chargerId}`;
    const token = randomUUID();

    if (!(await redis.set(key, token, { EX: TTL_SECONDS, NX: true }))) {
        throw new ApiError(409, "This charger is currently being checked");
    }

    try {
        return await work();
    } finally {
        // the work may already be committed: a failed release must not report it as failed
        // never removes a lock someone else now holds
        await compareAndDelete(key, token).catch(() => {
            console.error("Failed to release a charger lock; it expires on its own");
        });
    }
}
