/**
 * Creates the first ADMIN. Operator use only (src/scripts/bootstrapAdmin.ts): never expose it
 * through a route. Takes its client as an argument and imports Prisma types only.
 */
import type { PrismaClient } from "@prisma/client";
import bcrypt from "bcrypt";
import {
  assertValidCredentials,
  BootstrapRefused,
  BootstrapTarget,
} from "../../config/bootstrapGuards";

/**
 * Transaction-scoped PostgreSQL advisory lock key for changes to who is an ADMIN: shared by this
 * bootstrap and the user writes in users.service.ts. It only serialises code that takes this same
 * key in the same database. Do not reuse it for anything else.
 */
export const ADMIN_BOOTSTRAP_LOCK = [724301, 1] as const;

export async function bootstrapFirstAdmin(
  prisma: PrismaClient,
  { email, password }: { email: string; password: string },
  target: BootstrapTarget,
): Promise<void> {
  assertValidCredentials(email, password);
  const passwordHash = await bcrypt.hash(password, 10); // before the transaction: keep it short
  const [lockClass, lockId] = ADMIN_BOOTSTRAP_LOCK;

  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
      // must exceed lock_timeout, or it fires first; stays under the 10s socket timeout
      await tx.$executeRaw`SET LOCAL statement_timeout = '8s'`;

      // Confirm where we are connected before locking or writing anything.
      const [identity] = await tx.$queryRaw<{ database: string; schema: string | null }[]>`
        SELECT current_database()::text AS database, current_schema()::text AS schema`;
      if (identity?.database !== target.database || identity.schema !== target.schema) {
        throw new BootstrapRefused("connected database or schema differs from the confirmed target");
      }

      // Held until commit or rollback. Under Read Committed, the checks below see whatever a
      // previous lock holder committed.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${lockClass}::int, ${lockId}::int)`;

      if ((await tx.user.count({ where: { role: "ADMIN" } })) > 0) {
        throw new BootstrapRefused("an ADMIN account already exists");
      }
      if (await tx.user.findUnique({ where: { email }, select: { id: true } })) {
        throw new BootstrapRefused("a user with this email already exists; it was not changed");
      }
      // create only: existing users are never updated, promoted or overwritten
      await tx.user.create({
        data: { email, passwordHash, role: "ADMIN" },
        select: { id: true },
      });
    },
    { isolationLevel: "ReadCommitted", maxWait: 5000, timeout: 15000 },
  );
}
