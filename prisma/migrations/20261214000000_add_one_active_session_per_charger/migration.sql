-- At most one ACTIVE charging session per charger.
-- Prisma's schema cannot express a partial index: it exists only through this file.
-- Run scripts/preflight-active-sessions.sql first. This never changes existing rows.
BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE UNIQUE INDEX "ChargingSession_one_active_per_charger"
  ON "ChargingSession" ("chargerId") WHERE status = 'ACTIVE';

COMMIT;
