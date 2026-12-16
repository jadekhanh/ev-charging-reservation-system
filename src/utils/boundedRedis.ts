/**
 * Bounds how long a request waits for Redis.
 */
import redis from "../config/redis";
import { ApiError } from "./ApiError";
import { errorFields, logger } from "./logger";

export const REDIS_DEADLINE_MS = 1000;

/**
 * Runs one command and stops waiting after the deadline (503).
 *
 * This bounds the wait, not the command. node-redis drops a timed-out command only while it is
 * still unsent; one already sent may still run on the server. Commands on the one connection run
 * in the order they were issued, so a later cleanup command runs after it.
 */
export async function boundedRedis<T>(command: (client: typeof redis) => Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Redis deadline exceeded")), REDIS_DEADLINE_MS);
    });

    try {
        const client = redis.withCommandOptions({ timeout: REDIS_DEADLINE_MS }) as typeof redis;
        return await Promise.race([command(client), deadline]);
    } catch (error) {
        logger.error("redis_command_failed", errorFields(error));
        throw new ApiError(503, "Reservation holds are temporarily unavailable");
    } finally {
        clearTimeout(timer);
    }
}
