import { checkInWindow, Occupancy } from "../../src/modules/sessions/checkInWindow";

const BASE = Date.parse("2030-01-01T10:00:00.000Z");
/** Minutes from the booked start. */
const at = (minutes: number) => new Date(BASE + minutes * 60_000);
const session = (from: number, to: number | null): Occupancy => ({
    startedAt: at(from),
    endedAt: to === null ? null : at(to),
});

function window(occupancy: Occupancy[], endMinutes = 60) {
    return checkInWindow({
        startTime: at(0),
        endTime: at(endMinutes),
        occupancy,
        earlyMinutes: 15,
        graceMinutes: 15,
    });
}

describe("check-in window", () => {
    it("is the normal grace with no occupancy", () => {
        expect(window([])).toEqual({ earliest: at(-15), latest: at(15), blocked: false });
    });

    it.each([
        ["freed at the start", session(-60, 0), 15, false],
        ["freed just after the start", session(-60, 1), 16, true],
        ["freed at the end of the grace", session(-60, 15), 30, true],
        ["freed after the grace", session(-60, 40), 55, true],
        ["freed close to the booked end", session(-60, 50), 60, true],
        ["freed after the booked end", session(-60, 90), 60, true],
        ["never freed", session(-60, null), 60, true],
        ["starting at the deadline", session(15, 40), 15, false],
        ["starting just before the deadline", session(14, 40), 55, true],
    ])("with a session %s ends at minute %i", (_label, occupancy, latest, blocked) => {
        expect(window([occupancy])).toMatchObject({ latest: at(latest), blocked });
    });

    it("never shortens the normal grace of a short booking", () => {
        expect(window([session(-60, 2)], 5)).toMatchObject({ latest: at(15), blocked: true });
    });

    it("extends again for a session inside the extended window, in any order", () => {
        const chain = [session(20, 35), session(-60, 10)];
        expect(window(chain).latest).toEqual(at(50));
    });
});
