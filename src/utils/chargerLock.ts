/**
 * The short per-charger Redis lock, shared by key with createReservationHold.
 */
import { randomUUID } from "node:crypto";
import redis from "../config/redis";
import { ApiError } from "./ApiError";

/** Must outlast the longest work done under the lock. */
const TTL_SECONDS = 15;

// atomic compare-and-delete: never removes a lock someone else now holds
const RELEASE = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) end return 0`;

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
        await redis.eval(RELEASE, { keys: [key], arguments: [token] }).catch(() => {
            console.error("Failed to release a charger lock; it expires on its own");
        });
    }
}
