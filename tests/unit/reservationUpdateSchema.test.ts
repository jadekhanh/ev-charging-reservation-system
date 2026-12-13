// Infra-free: which reservation updates are accepted at all.
import {
  reservationUpdateSchema,
  updateReservationSchema,
} from "../../src/modules/reservations/reservations.schema";

const time = "2030-01-01T10:00:00.000Z";

describe("reservation update body", () => {
  it.each([
    ["startTime only", { startTime: time }],
    ["endTime with an offset", { endTime: "2030-01-01T11:00:00+02:00" }],
    ["chargerId only", { chargerId: crypto.randomUUID() }],
  ])("accepts %s", (_name, body) => {
    expect(updateReservationSchema.safeParse(body).success).toBe(true);
  });

  it.each([
    ["nothing", {}],
    ["userId", { userId: crypto.randomUUID() }],
    ["stationId", { stationId: crypto.randomUUID() }],
    ["status with a valid field", { startTime: time, status: "COMPLETED" }],
    ["id", { id: crypto.randomUUID() }],
    ["a nested write", { startTime: time, chargingSession: { delete: true } }],
    ["a null time", { startTime: null }],
    ["a numeric time", { startTime: 0 }],
    ["a date without a time", { startTime: "2030-01-01" }],
    ["an impossible date", { startTime: "2030-02-30T10:00:00.000Z" }],
    ["a malformed chargerId", { chargerId: "not-a-uuid" }],
  ])("rejects %s", (_name, body) => {
    expect(updateReservationSchema.safeParse(body).success).toBe(false);
  });

  it("applies the same rules to service input", () => {
    expect(reservationUpdateSchema.safeParse({ startTime: new Date(time) }).success).toBe(true);
    for (const input of [{}, { startTime: new Date("x") }, { userId: crypto.randomUUID() }]) {
      expect(reservationUpdateSchema.safeParse(input).success).toBe(false);
    }
  });
});
