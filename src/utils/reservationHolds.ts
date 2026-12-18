import { boundedRedis } from "./boundedRedis";
import { parseHoldKey } from "./holdKey";

export { createHoldKey } from "./holdKey";

/**
 * Check if there's an overlapping Redis reservation hold for a charger.
 *
 * Reads key names only, so a damaged value cannot fail the check. KEYS returns unexpired keys in
 * one round trip but scans the whole keyspace: acceptable while holds (5 minute TTL) are nearly
 * all Redis stores. Move to SCAN or a per-charger index before the keyspace grows.
 */
export async function hasOverlappingHold(
  chargerId: string,
  startTime: Date,
  endTime: Date,
) {
  const keys = await boundedRedis((client) => client.keys(`hold:${chargerId}:*`));

  return keys.some((key) => {
    const hold = parseHoldKey(chargerId, key);
    return hold !== null && hold.startTime < endTime && hold.endTime > startTime;
  });
}
