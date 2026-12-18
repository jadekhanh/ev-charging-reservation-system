// Infra-free: no connections are made. Synthetic URLs only.
import { spawnSync } from "child_process";
import path from "path";

const ROOT = path.resolve(__dirname, "../..");

describe("env.ts in test mode", () => {
  it("exits non-zero with 'Unsafe test target' for an unsafe target, before any client is created", () => {
    const result = spawnSync(
      process.execPath,
      ["-r", "ts-node/register/transpile-only", "-e", "require('./src/config/env')"],
      {
        cwd: ROOT,
        encoding: "utf8",
        timeout: 30000,
        // Minimal env: no inherited DATABASE_URL/REDIS_URL, only synthetic unsafe values.
        env: {
          PATH: process.env.PATH,
          NODE_ENV: "test",
          PORT: "5000",
          DATABASE_URL: "postgresql://synthetic_user:synthetic_pw@db.example.invalid:5432/synthetic_db",
          REDIS_URL: "redis://cache.example.invalid:6379",
          JWT_SECRET: "synthetic",
          PAYMENT_PROVIDER: "mock",
          NO_SHOW_GRACE_MINUTES: "15",
          CHECK_IN_EARLY_MINUTES: "15",
          NO_SHOW_PROCESS_INTERVAL_MINUTES: "5",
        },
      },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Unsafe test target");
    expect(result.stderr).not.toContain("synthetic_pw");
  });
});

describe("prisma.ts in test mode", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
    delete (globalThis as { prisma?: unknown }).prisma;
    jest.resetModules();
  });

  it("builds a fresh client and never reads or writes the global Prisma cache", () => {
    process.env.NODE_ENV = "test";
    process.env.DATABASE_URL =
      "postgresql://ev_test:test_only_pw@127.0.0.1:55432/ev_charging_test";
    const sentinel = { sentinel: true };
    (globalThis as { prisma?: unknown }).prisma = sentinel;

    jest.isolateModules(() => {
      // Constructing a PrismaClient is lazy: no connection happens here.
      const mod = require("../../src/config/prisma") as { default: unknown };
      expect(mod.default).not.toBe(sentinel);
    });
    expect((globalThis as { prisma?: unknown }).prisma).toBe(sentinel);
  });

  it("refuses an unsafe DATABASE_URL before constructing a client", () => {
    process.env.NODE_ENV = "test";
    process.env.DATABASE_URL = "postgresql://postgres:synthetic_pw@localhost:5432/ev_charging_db";
    jest.isolateModules(() => {
      expect(() => require("../../src/config/prisma")).toThrow(/Unsafe test target/);
    });
  });
});
