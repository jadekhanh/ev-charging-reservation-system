/**
 * Synthetic errors only. The real message shape is pinned by tests/reservationConstraints.test.ts.
 */
import { Prisma } from "@prisma/client";
import { Request, Response } from "express";
import { errorHandler } from "../../src/middleware/error.middleware";
import { isDeadlock, isReservationOverlapViolation } from "../../src/utils/dbErrors";

const unknown = (message: string) =>
    new Prisma.PrismaClientUnknownRequestError(message, { clientVersion: "test" });
const known = (code: string) =>
    new Prisma.PrismaClientKnownRequestError("synthetic", { code, clientVersion: "test" });

// the shape observed from Prisma 6.19 and PostgreSQL 16
const overlap = unknown(
    'ConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "23P01", ' +
        'message: "conflicting key value violates exclusion constraint \\"Reservation_no_overlap\\"" }) })',
);

function respond(error: unknown) {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const req = { originalUrl: "/api/reservations/confirm", method: "POST" } as Request;
    errorHandler(error, req, res as unknown as Response, jest.fn());
    return { status: res.status.mock.calls[0][0], body: res.json.mock.calls[0][0] };
}

beforeEach(() => {
    jest.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
    jest.restoreAllMocks();
});

describe("reservation overlap mapping", () => {
    it("answers 409 without database text", () => {
        expect(respond(overlap)).toEqual({
            status: 409,
            body: { success: false, message: "This charger time slot is already reserved" },
        });
    });

    it.each([
        ["another exclusion constraint", unknown('code: "23P01" "Other_no_overlap"')],
        ["another code on this table", unknown('code: "23514" "Reservation_no_overlap"')],
        ["the code outside the PostgreSQL error", unknown("23P01 Reservation_no_overlap")],
        ["a plain error with the same text", new Error('code: "23P01" Reservation_no_overlap')],
    ])("leaves %s as a 500", (_label, error) => {
        expect(isReservationOverlapViolation(error)).toBe(false);
        expect(respond(error).status).toBe(500);
    });
});

describe("deadlock detection", () => {
    it("recognizes both forms and nothing else", () => {
        expect(isDeadlock(known("P2034"))).toBe(true);
        expect(isDeadlock(unknown('code: "40P01"'))).toBe(true);
        expect(isDeadlock(known("P2002"))).toBe(false);
        expect(isDeadlock(overlap)).toBe(false);
        expect(isDeadlock(new Error("40P01"))).toBe(false);
    });
});
