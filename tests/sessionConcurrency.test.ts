/**
 * Session transitions take turns on the charger, recheck what they read, and happen once.
 * Interleavings are forced with database locks, never left to timing.
 *
 * The global rate limiter allows 100 requests per test file: keep HTTP tests under that.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  BillingType,
  ChargerStatus,
  ConnectorType,
  PowerLevel,
  Prisma,
  ReservationStatus,
  SessionStatus,
  UserRole,
} from "@prisma/client";
import prisma from "../src/config/prisma";
import { updateCharger, createCharger } from "../src/modules/chargers/chargers.service";
import * as notifications from "../src/modules/notifications/notifications.service";
import {
  cancelReservation,
  createReservationHold,
  updateReservation,
} from "../src/modules/reservations/reservations.service";
import {
  abortActiveSession,
  checkInSession,
  checkOutSession,
  processNoShowReservations,
} from "../src/modules/sessions/sessions.service";
import { isActiveSessionViolation } from "../src/utils/dbErrors";
import { createLockObserver } from "./support/dbLocks";
import { resetState } from "./support/resetState";

const MINUTE = 60_000;
/** Minutes from now. */
const at = (minutes: number) => new Date(Date.now() + minutes * MINUTE);

const observer = createLockObserver();

async function makeUser(role: UserRole = UserRole.CUSTOMER) {
  return prisma.user.create({
    data: { email: `user-${crypto.randomUUID()}@test.com`, passwordHash: "unused", role },
  });
}

async function makeStation() {
  return prisma.station.create({
    data: {
      name: "Synthetic Station",
      address: "1 Test Road",
      city: "Boston",
      state: "MA",
      zipCode: "12345",
      latitude: 42.3601,
      longitude: -71.0589,
    },
  });
}

async function makeCharger(status: ChargerStatus = ChargerStatus.AVAILABLE) {
  const station = await makeStation();
  return prisma.charger.create({
    data: {
      stationId: station.id,
      connectorType: ConnectorType.NACS,
      powerLevel: PowerLevel.DC_FAST,
      status,
    },
  });
}

type Charger = { id: string; stationId: string };

/** A CONFIRMED reservation from `from` to `to` minutes from now. */
async function book(
  charger: Charger,
  from = 0,
  to = 60,
  status: ReservationStatus = ReservationStatus.CONFIRMED,
) {
  const user = await makeUser();
  const reservation = await prisma.reservation.create({
    data: {
      userId: user.id,
      chargerId: charger.id,
      stationId: charger.stationId,
      startTime: at(from),
      endTime: at(to),
      status,
    },
  });
  return { ...reservation, actor: { id: user.id } };
}

function addSession(
  r: { id: string; userId: string; chargerId: string; stationId: string },
  startedAt: Date,
  endedAt: Date | null = null,
) {
  return prisma.chargingSession.create({
    data: {
      reservationId: r.id,
      userId: r.userId,
      chargerId: r.chargerId,
      stationId: r.stationId,
      startedAt,
      endedAt,
      status: endedAt ? SessionStatus.COMPLETED : SessionStatus.ACTIVE,
    },
  });
}

/** A charger in use by a checked-in reservation. */
async function charging() {
  const charger = await makeCharger();
  const reservation = await book(charger);
  const session = await checkInSession(reservation.id, reservation.actor);
  await prisma.pricingRule.create({
    data: { billingType: BillingType.PER_MINUTE, rateCents: 30 },
  });
  return { charger, reservation, session };
}

const chargerStatus = async (id: string) =>
  (await prisma.charger.findUniqueOrThrow({ where: { id } })).status;
const reservationStatus = async (id: string) =>
  (await prisma.reservation.findUniqueOrThrow({ where: { id } })).status;
const noticeTitles = async (userId: string) =>
  (await prisma.notification.findMany({ where: { userId, channel: "IN_APP" } })).map((n) => n.title);

/**
 * Holds the charger until every attempt is waiting for a lock, runs `change` in the locking
 * transaction and releases. Which waiter goes first is not defined: assert either order. To force
 * an order, make the competing change in `change`.
 */
async function blockedOn(
  chargerId: string,
  starts: (() => Promise<unknown>)[],
  change?: (tx: Prisma.TransactionClient) => Promise<unknown>,
) {
  const lock = await observer.holdChargers(chargerId);
  const attempts = starts.map((start) => Promise.allSettled([start()]));
  let ready = false;
  try {
    await observer.waitForBlocked(starts.length);
    ready = true;
  } finally {
    await lock.release(ready ? change : undefined);
    await Promise.all(attempts);
  }
  return (await Promise.all(attempts)).map(([result]) => result);
}

const refused = (statusCode: number) => ({ status: "rejected", reason: { statusCode } });
const done = { status: "fulfilled" };
/** One attempt succeeded and the other was refused with 409. */
const expectOneWinner = (results: PromiseSettledResult<unknown>[]) => {
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(results.find((r) => r.status === "rejected")).toMatchObject(refused(409));
};

beforeEach(async () => {
  await resetState();
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  await observer.close();
});

describe("check-in races", () => {
  it("creates one session and one notification set from two check-ins", async () => {
    const charger = await makeCharger();
    const r = await book(charger);
    const checkIn = () => checkInSession(r.id, r.actor);

    expectOneWinner(await blockedOn(charger.id, [checkIn, checkIn]));

    expect(await prisma.chargingSession.count()).toBe(1);
    expect(await prisma.notification.count()).toBe(2);
  });

  it("either checks in or moves the reservation, never both", async () => {
    const charger = await makeCharger();
    const other = await makeCharger();
    const r = await book(charger);
    const admin = await makeUser(UserRole.ADMIN);

    const results = await blockedOn(charger.id, [
      () => checkInSession(r.id, r.actor),
      () => updateReservation(admin, r.id, { chargerId: other.id }),
    ]);

    expectOneWinner(results);
    const checkedIn = results[0].status === "fulfilled";
    expect(await prisma.chargingSession.count()).toBe(checkedIn ? 1 : 0);
    expect(await chargerStatus(charger.id)).toBe(
      checkedIn ? ChargerStatus.IN_USE : ChargerStatus.AVAILABLE,
    );
    const stored = await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } });
    expect(stored.chargerId).toBe(checkedIn ? charger.id : other.id);
  });

  it("starts nothing on a reservation cancelled while it waited", async () => {
    const charger = await makeCharger();
    const r = await book(charger);
    const lock = await observer.holdChargers(charger.id);
    const attempt = checkInSession(r.id, r.actor);
    const settled = Promise.allSettled([attempt]);
    try {
      await observer.waitForBlocked(1);
      await cancelReservation(r.actor, r.id); // needs no charger lock
    } finally {
      await lock.release();
      await settled;
    }

    await expect(attempt).rejects.toMatchObject({ statusCode: 409 });
    expect(await prisma.chargingSession.count()).toBe(0);
    expect(await chargerStatus(charger.id)).toBe(ChargerStatus.AVAILABLE);
  });

  it("starts nothing on a reservation moved while it waited", async () => {
    const charger = await makeCharger();
    const other = await makeCharger();
    const r = await book(charger);

    const [result] = await blockedOn(charger.id, [() => checkInSession(r.id, r.actor)], (tx) =>
      tx.reservation.update({
        where: { id: r.id },
        data: { chargerId: other.id, stationId: other.stationId },
      }),
    );

    expect(result).toMatchObject(refused(409));
    expect(await prisma.chargingSession.count()).toBe(0);
  });

  it("sees a charger taken out of service while it waited", async () => {
    const charger = await makeCharger();
    const r = await book(charger);

    const [result] = await blockedOn(charger.id, [() => checkInSession(r.id, r.actor)], (tx) =>
      tx.charger.update({
        where: { id: charger.id },
        data: { status: ChargerStatus.OUT_OF_SERVICE },
      }),
    );

    expect(result).toMatchObject(refused(409));
    expect(await prisma.chargingSession.count()).toBe(0);
  });

  it("stays IN_USE when racing a request to mark the charger AVAILABLE", async () => {
    const charger = await makeCharger();
    const r = await book(charger);
    const admin = await makeUser(UserRole.ADMIN);

    const [checkIn, update] = await blockedOn(charger.id, [
      () => checkInSession(r.id, r.actor),
      () => updateCharger(admin, charger.id, { status: ChargerStatus.AVAILABLE }),
    ]);

    expect(checkIn).toMatchObject(done);
    // first it changes nothing; second it is refused
    if (update.status === "rejected") expect(update).toMatchObject(refused(409));
    expect(await chargerStatus(charger.id)).toBe(ChargerStatus.IN_USE);
  });

  it("refuses to free a charger checked in to while the update waited", async () => {
    const charger = await makeCharger();
    const r = await book(charger);
    const admin = await makeUser(UserRole.ADMIN);

    const [result] = await blockedOn(
      charger.id,
      [() => updateCharger(admin, charger.id, { status: ChargerStatus.AVAILABLE })],
      async (tx) => {
        await tx.charger.update({ where: { id: charger.id }, data: { status: ChargerStatus.IN_USE } });
        await tx.chargingSession.create({
          data: {
            reservationId: r.id,
            userId: r.userId,
            chargerId: charger.id,
            stationId: charger.stationId,
          },
        });
      },
    );

    expect(result).toMatchObject(refused(409));
    expect(await chargerStatus(charger.id)).toBe(ChargerStatus.IN_USE);
  });

  it("maps the active-session index to a 409, and only that index", async () => {
    const charger = await makeCharger();
    const first = await book(charger, -120, -60);
    const second = await book(charger);
    await addSession(first, at(-100)); // left ACTIVE while the charger reads AVAILABLE

    await expect(checkInSession(second.id, second.actor)).rejects.toMatchObject({
      statusCode: 409,
      message: "Charger is not available for check-in",
    });

    const sameCharger = await addSession(second, at(0)).catch((error: unknown) => error);
    expect(sameCharger).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect(isActiveSessionViolation(sameCharger)).toBe(true);
    const sameReservation = await addSession(first, at(0), at(1)).catch((error: unknown) => error);
    expect(sameReservation).toMatchObject({ code: "P2002" });
    expect(isActiveSessionViolation(sameReservation)).toBe(false);
  });

  it("refuses a direct write that would reactivate a second session", async () => {
    const charger = await makeCharger();
    const first = await book(charger, -120, -60);
    const second = await book(charger);
    const ended = await addSession(first, at(-100), at(-70));
    await addSession(second, at(0));

    const error = await prisma.chargingSession
      .update({ where: { id: ended.id }, data: { status: SessionStatus.ACTIVE } })
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      code: "P2002",
      meta: { modelName: "ChargingSession", target: ["chargerId"] },
    });
  });
});

describe("ending a session", () => {
  it("charges once for two check-outs", async () => {
    const { charger, reservation, session } = await charging();
    const checkOut = () => checkOutSession({ sessionId: session.id }, reservation.actor);

    expectOneWinner(await blockedOn(charger.id, [checkOut, checkOut]));

    expect(await prisma.payment.count()).toBe(1);
  });

  it("applies exactly one of check-out and abort", async () => {
    const { charger, reservation, session } = await charging();
    const admin = await makeUser(UserRole.ADMIN);

    const results = await blockedOn(charger.id, [
      () => checkOutSession({ sessionId: session.id }, reservation.actor),
      () => abortActiveSession(session.id, admin),
    ]);

    expectOneWinner(results);
    const checkedOut = results[0].status === "fulfilled";
    const stored = await prisma.chargingSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(stored.status).toBe(checkedOut ? SessionStatus.COMPLETED : SessionStatus.ABORTED);
    expect(await reservationStatus(reservation.id)).toBe(
      checkedOut ? ReservationStatus.COMPLETED : ReservationStatus.CANCELLED,
    );
    expect(await prisma.payment.count()).toBe(checkedOut ? 1 : 0);
    expect(await chargerStatus(charger.id)).toBe(ChargerStatus.AVAILABLE);
  });

  it.each([
    ["check-out", SessionStatus.COMPLETED],
    ["check-out", SessionStatus.ABORTED],
    ["abort", SessionStatus.COMPLETED],
  ])("refuses a %s of a session that became %s while it waited", async (how, state) => {
    const { charger, reservation, session } = await charging();
    const admin = await makeUser(UserRole.ADMIN);

    const [result] = await blockedOn(
      charger.id,
      [
        () =>
          how === "abort"
            ? abortActiveSession(session.id, admin)
            : checkOutSession({ sessionId: session.id }, reservation.actor),
      ],
      (tx) =>
        tx.chargingSession.update({
          where: { id: session.id },
          data: { status: state, endedAt: new Date() },
        }),
    );

    expect(result).toMatchObject(refused(409));
    expect(await prisma.payment.count()).toBe(0);
  });

  it.each(["abort", "check-out", "charger update", "no-show run"])(
    "refuses an admin demoted while the %s waited",
    async (how) => {
      const { charger, reservation, session } = await charging();
      const admin = await makeUser(UserRole.ADMIN);
      // something for a no-show run to lock
      await book(charger, -120, -60);
      const attempts: Record<string, () => Promise<unknown>> = {
        abort: () => abortActiveSession(session.id, admin),
        "check-out": () => checkOutSession({ sessionId: session.id }, admin),
        "charger update": () =>
          updateCharger(admin, charger.id, { status: ChargerStatus.OUT_OF_SERVICE }),
        "no-show run": () => processNoShowReservations(admin),
      };

      const [result] = await blockedOn(charger.id, [attempts[how]], (tx) =>
        tx.user.update({ where: { id: admin.id }, data: { role: UserRole.CUSTOMER } }),
      );

      expect(result).toMatchObject(refused(403));
      expect(await chargerStatus(charger.id)).toBe(ChargerStatus.IN_USE);
      expect(await reservationStatus(reservation.id)).toBe(ReservationStatus.CONFIRMED);
      expect(await prisma.reservation.count({ where: { status: "CANCELLED" } })).toBe(0);
    },
  );

  it.each(["check-out", "abort"])("leaves an OUT_OF_SERVICE charger so after %s", async (how) => {
    const { charger, reservation, session } = await charging();
    const admin = await makeUser(UserRole.ADMIN);
    await updateCharger(admin, charger.id, { status: ChargerStatus.OUT_OF_SERVICE });

    if (how === "abort") await abortActiveSession(session.id, admin);
    else await checkOutSession({ sessionId: session.id }, reservation.actor);

    expect(await chargerStatus(charger.id)).toBe(ChargerStatus.OUT_OF_SERVICE);
  });

  it("charges even when the check-out notification fails", async () => {
    const { reservation, session } = await charging();
    jest.spyOn(notifications, "notifySessionCheckedOut").mockRejectedValue(new Error("synthetic"));
    jest.spyOn(notifications, "notifyPaymentPaid").mockRejectedValue(new Error("synthetic"));

    const result = await checkOutSession({ sessionId: session.id }, reservation.actor);

    expect(result.payment.status).toBe("PAID");
  });

  it("keeps the booked interval after an early check-out", async () => {
    const { charger, reservation, session } = await charging();
    await checkOutSession({ sessionId: session.id }, reservation.actor);
    const user = await makeUser();

    await expect(
      createReservationHold(user, {
        stationId: charger.stationId,
        chargerId: charger.id,
        startTime: at(30),
        endTime: at(45),
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe("no-show processing", () => {
  it("cancels once and notifies once across two processors", async () => {
    const charger = await makeCharger();
    const r = await book(charger, -30, 30);

    const notify = jest.spyOn(notifications, "notifyReservationNoShow");

    const results = await blockedOn(charger.id, [
      () => processNoShowReservations(),
      () => processNoShowReservations(),
    ]);

    const cancelled = results.flatMap((x) => (x.status === "fulfilled" ? (x.value as unknown[]) : []));
    expect(cancelled).toHaveLength(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(await reservationStatus(r.id)).toBe(ReservationStatus.CANCELLED);
    expect(await prisma.notification.count()).toBe(2);
  });

  it("skips a reservation checked in while it waited", async () => {
    const charger = await makeCharger();
    const r = await book(charger, -30, 30);

    const [result] = await blockedOn(charger.id, [() => processNoShowReservations()], (tx) =>
      tx.chargingSession.create({
        data: {
          reservationId: r.id,
          userId: r.userId,
          chargerId: charger.id,
          stationId: charger.stationId,
        },
      }),
    );

    expect(result).toEqual({ status: "fulfilled", value: [] });
    expect(await reservationStatus(r.id)).toBe(ReservationStatus.CONFIRMED);
  });

  it("skips and does not notify a reservation cancelled while it waited", async () => {
    const charger = await makeCharger();
    const r = await book(charger, -30, 30);

    const [result] = await blockedOn(charger.id, [() => processNoShowReservations()], (tx) =>
      tx.reservation.update({
        where: { id: r.id },
        data: { status: ReservationStatus.CANCELLED },
      }),
    );

    expect(result).toEqual({ status: "fulfilled", value: [] });
    expect(await prisma.notification.count()).toBe(0);
  });

  async function overdue(status: ChargerStatus = ChargerStatus.AVAILABLE) {
    const charger = await makeCharger(status);
    const previous = await book(charger, -120, -31, ReservationStatus.COMPLETED);
    const r = await book(charger, -30, 30);
    return { charger, previous, r };
  }

  it("gives an ordinary no-show notice when nothing blocked the customer", async () => {
    const { r } = await overdue();

    expect(await processNoShowReservations()).toHaveLength(1);
    expect(await noticeTitles(r.userId)).toEqual(["Reservation cancelled for no-show"]);
  });

  it("leaves a blocked customer time to check in after the charger is freed", async () => {
    const { previous, r } = await overdue();
    await addSession(previous, at(-100), at(-5)); // freed 5 minutes ago

    expect(await processNoShowReservations()).toEqual([]);
    await expect(checkInSession(r.id, r.actor)).resolves.toMatchObject({ status: "ACTIVE" });
  });

  it("does not call it a no-show once the extended deadline passes", async () => {
    const { previous, r } = await overdue();
    await addSession(previous, at(-100), at(-20)); // deadline was 5 minutes ago

    await expect(checkInSession(r.id, r.actor)).rejects.toMatchObject({ statusCode: 409 });
    expect(await processNoShowReservations()).toHaveLength(1);
    expect(await noticeTitles(r.userId)).toEqual(["Reservation cancelled: charger unavailable"]);
  });

  it("waits while the charger stays occupied, then cancels without a penalty", async () => {
    const charger = await makeCharger(ChargerStatus.IN_USE);
    const previous = await book(charger, -180, -121);
    const running = await book(charger, -30, 30);
    const ended = await book(charger, -120, -60);
    await addSession(previous, at(-170));

    // only the booking whose end has passed; the running one still has time
    expect(await processNoShowReservations()).toMatchObject([{ id: ended.id }]);
    expect(await reservationStatus(running.id)).toBe(ReservationStatus.CONFIRMED);
    expect(await reservationStatus(ended.id)).toBe(ReservationStatus.CANCELLED);
    expect(await noticeTitles(ended.userId)).toEqual(["Reservation cancelled: charger unavailable"]);
  });

  it("does not penalize anyone for a charger that is out of service", async () => {
    const { r } = await overdue(ChargerStatus.OUT_OF_SERVICE);

    await processNoShowReservations();

    expect(await noticeTitles(r.userId)).toEqual(["Reservation cancelled: charger unavailable"]);
  });

  it("refuses early check-in while an earlier booking can still check in", async () => {
    const charger = await makeCharger();
    const earlier = await book(charger, -5, 9);
    const later = await book(charger, 10, 40);

    await expect(checkInSession(later.id, later.actor)).rejects.toMatchObject({ statusCode: 409 });
    await cancelReservation(earlier.actor, earlier.id);
    await expect(checkInSession(later.id, later.actor)).resolves.toMatchObject({ status: "ACTIVE" });
  });
});

describe("charger updates", () => {
  it("lets only a check-in set IN_USE", async () => {
    const admin = await makeUser(UserRole.ADMIN);
    const charger = await makeCharger();

    await expect(
      updateCharger(admin, charger.id, { status: ChargerStatus.IN_USE }),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      createCharger({
        stationId: charger.stationId,
        connectorType: ConnectorType.CCS,
        powerLevel: PowerLevel.DC_FAST,
        status: ChargerStatus.IN_USE,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("refuses a station move with future bookings", async () => {
    const admin = await makeUser(UserRole.ADMIN);
    const charger = await makeCharger();
    const r = await book(charger, 60, 120);
    const { id: stationId } = await makeStation();

    await expect(updateCharger(admin, charger.id, { stationId })).rejects.toMatchObject({
      statusCode: 409,
    });
    await cancelReservation(r.actor, r.id);
    await expect(updateCharger(admin, charger.id, { stationId })).resolves.toMatchObject({
      stationId,
    });
  });
});

/**
 * Run against a temporary table that hides ChargingSession for one transaction: it has no indexes,
 * so existing violations can be recreated without touching the real table or its index.
 */
describe("active-session preflight and migration", () => {
  const root = path.resolve(__dirname, "..");
  const read = (file: string) =>
    readFileSync(path.join(root, file), "utf8").replace(/^(--|\\).*$/gm, "");
  const statements = (file: string) =>
    read(file)
      .split(";")
      .map((statement) => statement.trim())
      .filter(Boolean);

  const [duplicates] = statements("scripts/preflight-active-sessions.sql").filter((s) =>
    s.startsWith("SELECT"),
  );
  const [createIndex] = statements(
    "prisma/migrations/20261214000000_add_one_active_session_per_charger/migration.sql",
  ).filter((s) => s.startsWith("CREATE UNIQUE INDEX"));

  const onBadData = (work: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
    prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        'CREATE TEMP TABLE "ChargingSession" (LIKE public."ChargingSession") ON COMMIT DROP',
      );
      await tx.$executeRawUnsafe(`
        INSERT INTO "ChargingSession" (id, "reservationId", "userId", "chargerId", "stationId", "startedAt", status, "createdAt", "updatedAt")
        VALUES ('a','r1','u','c','s',now(),'ACTIVE',now(),now()), ('b','r2','u','c','s',now(),'ACTIVE',now(),now())`);
      await work(tx);
    });

  it("reports chargers with two active sessions", async () => {
    let rows: unknown;
    await onBadData(async (tx) => {
      rows = await tx.$queryRawUnsafe(duplicates);
    });

    expect(rows).toEqual([{ chargerId: "c", session_ids: expect.arrayContaining(["a", "b"]) }]);
  });

  it("cannot build the index over them", async () => {
    await expect(onBadData((tx) => tx.$executeRawUnsafe(createIndex))).rejects.toThrow("23505");
  });

  it("builds it once they are resolved", async () => {
    await onBadData(async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "ChargingSession" SET status = 'ABORTED' WHERE id = 'b'`);
      await tx.$executeRawUnsafe(createIndex);
    });
  });
});
