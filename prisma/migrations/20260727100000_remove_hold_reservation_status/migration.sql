-- Ensure no reservations use the unused HOLD status before removing it
UPDATE "Reservation" SET "status" = 'CONFIRMED' WHERE "status" = 'HOLD';

ALTER TABLE "Reservation" ALTER COLUMN "status" DROP DEFAULT;

ALTER TYPE "ReservationStatus" RENAME TO "ReservationStatus_old";
CREATE TYPE "ReservationStatus" AS ENUM ('CONFIRMED', 'CANCELLED', 'COMPLETED');

ALTER TABLE "Reservation"
  ALTER COLUMN "status" TYPE "ReservationStatus"
  USING ("status"::text::"ReservationStatus");

DROP TYPE "ReservationStatus_old";

ALTER TABLE "Reservation" ALTER COLUMN "status" SET DEFAULT 'CONFIRMED';
