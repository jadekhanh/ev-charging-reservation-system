import prisma from "../src/config/prisma";
import redis, { connectRedis } from "../src/config/redis";
import { setStateForTests } from "../src/lifecycle/state";

// the lifecycle starts as "starting"; suites that import the app directly treat it as ready
setStateForTests("ready");

beforeAll(async () => {
    await connectRedis();
});

// Each test file gets its own module registry, so it owns (and must close) its own clients.
async function closeRedis() {
    if (!redis.isOpen) return; // never connected, or already closed
    if (redis.isReady) {
        await redis.close(); // graceful: waits for pending replies
    } else {
        redis.destroy(); // half-connected (still reconnecting): close() could hang
    }
}

afterAll(async () => {
    // Both are always attempted; any failure still fails the suite.
    const results = await Promise.allSettled([
        closeRedis(),
        prisma.$disconnect(), // safe if never connected or already disconnected
    ]);
    const failures = results.flatMap((result, i) =>
        result.status === "rejected"
            ? [`${["Redis", "Prisma"][i]}: ${result.reason?.message ?? result.reason}`]
            : [],
    );
    if (failures.length > 0) {
        throw new Error(`Test resource cleanup failed. ${failures.join("; ")}`);
    }
});
