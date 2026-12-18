import { createHoldKey, parseHoldKey } from "../../src/utils/holdKey";

const charger = "c1";
const start = new Date("2030-01-01T10:00:00.000Z");
const end = new Date("2030-01-01T11:00:00.000Z");

describe("hold keys", () => {
    it("reads back what it builds", () => {
        expect(parseHoldKey(charger, createHoldKey(charger, start, end))).toEqual({
            startTime: start,
            endTime: end,
        });
    });

    it.each([
        ["another charger", createHoldKey("c2", start, end)],
        ["a reversed interval", createHoldKey(charger, end, start)],
        ["an empty interval", createHoldKey(charger, start, start)],
        ["an impossible date", "hold:c1:2030-02-30T10:00:00.000Z:2030-03-05T11:00:00.000Z"],
        ["a month out of range", "hold:c1:2030-13-01T10:00:00.000Z:2030-13-01T11:00:00.000Z"],
        ["a missing end", `hold:c1:${start.toISOString()}`],
        ["trailing text", `${createHoldKey(charger, start, end)}:extra`],
        ["times without milliseconds", "hold:c1:2030-01-01T10:00:00Z:2030-01-01T11:00:00Z"],
        ["free text", "hold:c1:anything"],
    ])("ignores %s", (_label, key) => {
        expect(parseHoldKey(charger, key)).toBeNull();
    });
});
