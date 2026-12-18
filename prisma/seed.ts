import {
  BillingType,
  ChargerStatus,
  ConnectorType,
  PowerLevel,
  PrismaClient,
  ReservationStatus,
} from "@prisma/client";
import { loadDevEnv } from "../src/config/loadDevEnv";
import { assertSafeSeedTarget } from "../src/config/testTargets";

/**
 * Seeds the local DEV database only. Wipes all tables first.
 * Requires: NODE_ENV=development, ALLOW_DEV_SEED=1 (set in the shell, never in a file), and the exact
 * local dev target (postgres@localhost|127.0.0.1:5432/ev_charging_db). Test targets are rejected.
 */
async function main() {
  // Explicit shell opt-in is checked BEFORE .env.local is loaded, so the file can never grant it.
  if (process.env.ALLOW_DEV_SEED !== "1") {
    throw new Error("Unsafe seed target: set ALLOW_DEV_SEED=1 in the shell to opt in");
  }
  // .env.local, only if NODE_ENV is development or unset; shell values win.
  loadDevEnv(process.env, { allowUnsetNodeEnv: true });
  assertSafeSeedTarget(process.env); // validate BEFORE any Prisma client exists
  // Dedicated client with the validated URL; not the shared cached application client.
  const prisma = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
  try {
    await seed(prisma);
  } finally {
    await prisma.$disconnect(); // always completes before the process can exit
  }
}

async function seed(prisma: PrismaClient) {
  // clearing database before starting seeding
  await prisma.notification.deleteMany();
  await prisma.paymentEvent.deleteMany();
  await prisma.payment.deleteMany();
  await prisma.chargingSession.deleteMany();
  await prisma.pricingRule.deleteMany();
  await prisma.reservation.deleteMany();
  await prisma.charger.deleteMany();
  await prisma.station.deleteMany();
  await prisma.user.deleteMany();

  /**
   * 1st charging station
   */
  const station1 = await prisma.station.create({
    data: {
      name: "Dedham EV Charging Station",
      address: "840 Providence Hwy",
      city: "Dedham",
      state: "MA",
      zipCode: "02026",
      latitude: 42.2418,
      longitude: -71.1773,
      chargers: {
        create: [
          {
            connectorType: ConnectorType.NACS,
            powerLevel: PowerLevel.DC_FAST,
            status: ChargerStatus.AVAILABLE,
          },
          {
            connectorType: ConnectorType.NACS,
            powerLevel: PowerLevel.DC_FAST,
            status: ChargerStatus.AVAILABLE,
          },
          {
            connectorType: ConnectorType.CCS,
            powerLevel: PowerLevel.LEVEL_2,
            status: ChargerStatus.OUT_OF_SERVICE,
          },
        ],
      },
    },
  });

  /**
   * 2nd charging station
   */
  const station2 = await prisma.station.create({
    data: {
      name: "Fenway EV Charging Station",
      address: "1341 Boylston St",
      city: "Boston",
      state: "MA",
      zipCode: "02215",
      latitude: 42.3467,
      longitude: -71.0972,
      chargers: {
        create: [
          {
            connectorType: ConnectorType.CCS,
            powerLevel: PowerLevel.DC_FAST,
            status: ChargerStatus.AVAILABLE,
          },
          {
            connectorType: ConnectorType.NACS,
            powerLevel: PowerLevel.LEVEL_2,
            status: ChargerStatus.AVAILABLE,
          },
          {
            connectorType: ConnectorType.NACS,
            powerLevel: PowerLevel.DC_FAST,
            status: ChargerStatus.AVAILABLE,
          },
        ],
      },
    },
  });

  /**
   * 3rd charging station
   */
  const station3 = await prisma.station.create({
    data: {
      name: "Cambridge EV Charging Station",
      address: "100 Cambridgeside PI",
      city: "Cambridge",
      state: "MA",
      zipCode: "02141",
      latitude: 42.3684,
      longitude: -71.0759,
      chargers: {
        create: [
          {
            connectorType: ConnectorType.NACS,
            powerLevel: PowerLevel.LEVEL_2,
            status: ChargerStatus.AVAILABLE,
          },
          {
            connectorType: ConnectorType.CCS,
            powerLevel: PowerLevel.DC_FAST,
            status: ChargerStatus.AVAILABLE,
          },
          {
            connectorType: ConnectorType.NACS,
            powerLevel: PowerLevel.DC_FAST,
            status: ChargerStatus.AVAILABLE,
          },
        ],
      },
    },
  });

  /**
   * 4th charging station
   */
  const station4 = await prisma.station.create({
    data: {
      name: "Somerville EV Charging Station",
      address: "779 McGrath Hwy",
      city: "Somerville",
      state: "MA",
      zipCode: "02145",
      latitude: 42.3908,
      longitude: -71.0823,
      chargers: {
        create: [
          {
            connectorType: ConnectorType.NACS,
            powerLevel: PowerLevel.DC_FAST,
            status: ChargerStatus.OUT_OF_SERVICE,
          },
          {
            connectorType: ConnectorType.CCS,
            powerLevel: PowerLevel.LEVEL_2,
            status: ChargerStatus.OUT_OF_SERVICE,
          },
          {
            connectorType: ConnectorType.NACS,
            powerLevel: PowerLevel.LEVEL_2,
            status: ChargerStatus.OUT_OF_SERVICE,
          },
        ],
      },
    },
  });

  /**
   * 5th charging station
   */
  const station5 = await prisma.station.create({
    data: {
      name: "Revere EV Charging Station",
      address: "85 American Legion Hwy",
      city: "Revere",
      state: "MA",
      zipCode: "02151",
      latitude: 42.4084,
      longitude: -71.0119,
      chargers: {
        create: [
          {
            connectorType: ConnectorType.NACS,
            powerLevel: PowerLevel.DC_FAST,
            status: ChargerStatus.AVAILABLE,
          },
          {
            connectorType: ConnectorType.CCS,
            powerLevel: PowerLevel.LEVEL_2,
            status: ChargerStatus.IN_USE,
          },
          {
            connectorType: ConnectorType.NACS,
            powerLevel: PowerLevel.LEVEL_2,
            status: ChargerStatus.AVAILABLE,
          },
        ],
      },
    },
  });

  /**
   * 1 admin
   */
  const admin = await prisma.user.create({
    data: {
      email: "admin@evsystem.com",
      passwordHash: "adminhash1",
      role: "ADMIN",
    },
  });

  /**
   * 1st customer
   */
  const customer1 = await prisma.user.create({
    data: {
      email: "milu@plushie.com",
      passwordHash: "miluhash1",
      role: "CUSTOMER",
    },
  });

  /**
   * 2nd customer
   */
  const customer2 = await prisma.user.create({
    data: {
      email: "ducko@plushie.com",
      passwordHash: "duckohash2",
      role: "CUSTOMER",
    },
  });

  /**
   * 3rd customer
   */
  const customer3 = await prisma.user.create({
    data: {
      email: "teddy@plushie.com",
      passwordHash: "teddyhash3",
      role: "CUSTOMER",
    },
  });

  /**
   * 4th customer
   */
  const customer4 = await prisma.user.create({
    data: {
      email: "cow@plushie.com",
      passwordHash: "cowhash4",
      role: "CUSTOMER",
    },
  });

  /**
   * 5th customer
   */
  const customer5 = await prisma.user.create({
    data: {
      email: "monkey@plushie.com",
      passwordHash: "monkeyhash5",
      role: "CUSTOMER",
    },
  });

  /**
   * 1st reservation at station1 for customer1 from 2 - 3PM
   */
  const charger1 = await prisma.charger.findFirst({
    where: {
      stationId: station1.id,
      status: ChargerStatus.AVAILABLE,
    },
  });
  if (charger1) {
    await prisma.reservation.create({
      data: {
        userId: customer1.id,
        stationId: station1.id,
        chargerId: charger1.id,
        startTime: new Date("2026-05-20T08:00:00.000Z"),
        endTime: new Date("2026-05-20T09:00:00.000Z"),
        status: ReservationStatus.CONFIRMED,
      },
    });
  }

  /**
   * 2nd reservation at station2 for customer2 from 8 - 9AM
   */
  const charger2 = await prisma.charger.findFirst({
    where: {
      stationId: station2.id,
      status: ChargerStatus.AVAILABLE,
    },
  });
  if (charger2) {
    await prisma.reservation.create({
      data: {
        userId: customer2.id,
        stationId: station2.id,
        chargerId: charger2.id,
        startTime: new Date("2026-05-20T18:00:00.000Z"),
        endTime: new Date("2026-05-20T19:00:00.000Z"),
        status: ReservationStatus.CONFIRMED,
      },
    });
  }

  /**
   * 3 default pricing rules: per-minute, per-kWh, and flat rate
   */
  await prisma.pricingRule.createMany({
    data: [
      // global per-minute pricing rule
      {
        billingType: BillingType.PER_MINUTE,
        rateCents: 25,
        currency: "USD",
        isActive: true,
      },
      // per-kWh pricing rule for station1
      {
        stationId: station1.id,
        powerLevel: PowerLevel.DC_FAST,
        billingType: BillingType.PER_KWH,
        rateCents: 45,
        currency: "USD",
        isActive: true,
      },
      // flat rate pricing rule for station2
      {
        stationId: station2.id,
        billingType: BillingType.FLAT,
        rateCents: 1500,
        currency: "USD",
        isActive: true,
      },
    ],
  });
}

main().catch((error: unknown) => {
  // Only our own guard messages are printed; raw driver errors can contain connection details.
  const message =
    error instanceof Error && error.message.startsWith("Unsafe seed target")
      ? error.message
      : `Seed failed (${error instanceof Error ? error.name : "unknown error"})`;
  console.error(message);
  process.exitCode = 1;
});
