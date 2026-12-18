/**
 * When a reservation can be checked in. Used by check-in and by no-show processing, so the two
 * cannot disagree. Pure: no connections.
 */

const MINUTE_MS = 60_000;

/** A session on the same charger, for another reservation. endedAt null: still charging. */
export type Occupancy = { startedAt: Date; endedAt: Date | null };

type WindowInput = {
    startTime: Date;
    endTime: Date;
    occupancy: Occupancy[];
    earlyMinutes: number;
    graceMinutes: number;
};

/**
 * Normally: from `early` minutes before the start to `grace` minutes after it. If another session
 * held the charger during that time, the customer gets `grace` minutes from when it was freed, but
 * never past the booked end (and never less than the normal grace).
 *
 * Only persisted session times count. Out-of-service periods are not recorded, so they cannot
 * extend a deadline.
 */
export function checkInWindow({ startTime, endTime, occupancy, earlyMinutes, graceMinutes }: WindowInput) {
    const graceMs = graceMinutes * MINUTE_MS;
    const normalLatest = startTime.getTime() + graceMs;
    const cap = Math.max(normalLatest, endTime.getTime());
    let latest = normalLatest;
    let blocked = false;

    // in start order, so a session that begins within an extended window extends it again
    const inOrder = [...occupancy].sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
    for (const session of inOrder) {
        const freedAt = session.endedAt?.getTime() ?? Infinity;
        if (session.startedAt.getTime() >= latest || freedAt <= startTime.getTime()) continue;

        blocked = true;
        latest = Math.max(latest, Math.min(freedAt + graceMs, cap));
    }

    return {
        earliest: new Date(startTime.getTime() - earlyMinutes * MINUTE_MS),
        /** Inclusive. */
        latest: new Date(latest),
        blocked,
    };
}
