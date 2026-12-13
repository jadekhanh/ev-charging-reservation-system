/**
 * The Redis key of a hold carries its charger and interval. Pure: no connections.
 */

// Date#toISOString, including the signed six-digit form for years outside 0000-9999
const ISO = String.raw`(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z`;
const INTERVAL = new RegExp(`^(${ISO}):(${ISO})$`);

export function createHoldKey(chargerId: string, startTime: Date, endTime: Date) {
    return `hold:${chargerId}:${startTime.toISOString()}:${endTime.toISOString()}`;
}

/** Null unless the key is exactly what createHoldKey builds for this charger and a real interval. */
export function parseHoldKey(chargerId: string, key: string) {
    const prefix = `hold:${chargerId}:`;
    const match = key.startsWith(prefix) ? INTERVAL.exec(key.slice(prefix.length)) : null;
    if (!match) return null;

    const startTime = new Date(match[1]);
    const endTime = new Date(match[2]);
    // also refuses impossible dates, which would be rolled over or invalid
    if (Number.isNaN(startTime.getTime()) || Number.isNaN(endTime.getTime())) return null;
    if (createHoldKey(chargerId, startTime, endTime) !== key || endTime <= startTime) return null;

    return { startTime, endTime };
}
