import { PrismaClient } from "@prisma/client";
import { loadDevEnv } from "./loadDevEnv";
import { assertSafeDatabaseUrl } from "./testTargets";

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

let prisma: PrismaClient;

if (process.env.NODE_ENV === "test") {
  // Test mode: never load dev env values and never touch the global Prisma cache, which could hold
  // a client built for another target. Always build a fresh client from the validated test URL.
  assertSafeDatabaseUrl(process.env.DATABASE_URL);
  prisma = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
} else {
  loadDevEnv();
  prisma = globalForPrisma.prisma ?? new PrismaClient();
  if (process.env.NODE_ENV !== "production") {
    globalForPrisma.prisma = prisma;
  }
}

export default prisma;
