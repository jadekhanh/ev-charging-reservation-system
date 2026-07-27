ALTER TABLE "Station" ADD COLUMN "latitude" DECIMAL(9,6);
ALTER TABLE "Station" ADD COLUMN "longitude" DECIMAL(9,6);

UPDATE "Station" SET "latitude" = 42.360100, "longitude" = -71.058900 WHERE "latitude" IS NULL;

ALTER TABLE "Station" ALTER COLUMN "latitude" SET NOT NULL;
ALTER TABLE "Station" ALTER COLUMN "longitude" SET NOT NULL;

CREATE INDEX "Station_latitude_longitude_idx" ON "Station"("latitude", "longitude");
