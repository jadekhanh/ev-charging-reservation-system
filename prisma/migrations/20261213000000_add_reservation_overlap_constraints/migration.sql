-- Reservations for one charger must not overlap unless CANCELLED. Intervals are half-open.
-- Prisma's schema cannot express these constraints: they exist only through this file.
-- Run scripts/preflight-reservation-constraints.sql first. This never changes existing rows.
BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE EXTENSION IF NOT EXISTS btree_gist;

ALTER TABLE "Reservation" ADD CONSTRAINT "Reservation_positive_duration"
  CHECK ("endTime" > "startTime");

ALTER TABLE "Reservation" ADD CONSTRAINT "Reservation_no_overlap"
  EXCLUDE USING gist ("chargerId" WITH =, tsrange("startTime", "endTime", '[)') WITH &&)
  WHERE (status <> 'CANCELLED');

COMMIT;
