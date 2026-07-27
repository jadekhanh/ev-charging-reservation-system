import redis from "../config/redis";

/**
 * Create a unique Redis key for a charger time-slot hold
 */
export function createHoldKey(
  chargerId: string,
  startTime: Date,
  endTime: Date,
) {
  // build a Redis key from charger id and ISO start/end times
  return `hold:${chargerId}:${startTime.toISOString()}:${endTime.toISOString()}`;
}

/**
 * Check if there's an overlapping Redis reservation hold for a charger
 */
export async function hasOverlappingHold(
  chargerId: string,
  startTime: Date,
  endTime: Date,
) {
  // find all hold keys for this charger
  const keys = await redis.keys(`hold:${chargerId}:*`);

  // loop through each hold key
  for (const key of keys) {
    // get the hold data stored in Redis
    const value = await redis.get(key);

    // if the hold expired or was deleted, skip it
    if (!value) continue;

    // parse the hold JSON into start and end times
    const hold = JSON.parse(value) as {
      startTime: string;
      endTime: string;
    };

    // convert hold times to Date objects
    const holdStart = new Date(hold.startTime);
    const holdEnd = new Date(hold.endTime);

    // check if hold overlaps requested time range
    const overlaps = holdStart < endTime && holdEnd > startTime;

    // if there's an overlap, return true immediately
    if (overlaps) {
      return true;
    }
  }

  // no overlapping hold found
  return false;
}
