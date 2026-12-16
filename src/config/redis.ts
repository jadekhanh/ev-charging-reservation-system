import { createClient } from "redis";
import { env } from "./env";
import { errorFields, logger } from "../utils/logger";

/**
 * Redis client configuration. TLS follows the URL scheme (rediss://). Commands fail fast while the
 * connection is down instead of queueing (disableOfflineQueue); reconnection backs off to 3s.
 */
const redis = createClient({
    url: env.REDIS_URL,
    disableOfflineQueue: true,
    socket: {
        connectTimeout: 5000,
        reconnectStrategy: (retries) => Math.min(50 * 2 ** retries, 3000),
    },
});

redis.on("error", (error) => {
    logger.error("redis_error", errorFields(error));
});

// connect redis client
export async function connectRedis() {
    if (!redis.isOpen) {
        await redis.connect();
    }
}

/** Graceful close when ready; destroy when half-connected (close() could hang). Safe to repeat. */
export async function closeRedis() {
    if (!redis.isOpen) return;
    if (redis.isReady) {
        await redis.close();
    } else {
        redis.destroy();
    }
}

export default redis;
