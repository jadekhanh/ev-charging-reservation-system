import { env } from "../../src/config/env";
import prisma from "../../src/config/prisma";
import redis from "../../src/config/redis";
import {
  assertSafeDatabaseUrl,
  assertSafeRedisUrl,
  assertSafeTestTargets,
} from "../../src/config/testTargets";

/**
 * The single place tests wipe state. Re-validates the targets the real clients use
 * (env values, the Redis client's own configured URL) before any destructive call.
 * Same behaviour as the old per-suite blocks: optional flushDb, then deleteMany children-first.
 */
export async function resetState({ redis: flushRedis = true } = {}) {
  assertSafeTestTargets(process.env);
  assertSafeDatabaseUrl(env.DATABASE_URL);
  if (flushRedis) {
    assertSafeRedisUrl(env.REDIS_URL);
    assertSafeRedisUrl(redis.options?.url);
    await redis.flushDb();
  }
  await prisma.notification.deleteMany();
  await prisma.paymentEvent.deleteMany();
  await prisma.payment.deleteMany();
  await prisma.chargingSession.deleteMany();
  await prisma.pricingRule.deleteMany();
  await prisma.reservation.deleteMany();
  await prisma.charger.deleteMany();
  await prisma.station.deleteMany();
  await prisma.user.deleteMany();
}
