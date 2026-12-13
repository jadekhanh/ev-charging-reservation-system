-- Read-only check to run before migration 20261213000000_add_reservation_overlap_constraints.
-- Both queries must return no rows. Resolve any row by hand; nothing here changes data.
\set ON_ERROR_STOP on
BEGIN TRANSACTION READ ONLY;

\echo 'Reservations whose endTime is not after startTime (any status):'
SELECT id, "chargerId", status, "startTime", "endTime"
FROM "Reservation"
WHERE "endTime" <= "startTime"
ORDER BY id;

\echo 'Overlapping non-cancelled reservations on the same charger:'
SELECT a."chargerId",
       a.id AS first_id, a.status AS first_status, a."startTime" AS first_start, a."endTime" AS first_end,
       b.id AS second_id, b.status AS second_status, b."startTime" AS second_start, b."endTime" AS second_end
FROM "Reservation" a
JOIN "Reservation" b
  ON a."chargerId" = b."chargerId"
 AND a.id < b.id
 AND a."startTime" < b."endTime"
 AND b."startTime" < a."endTime"
WHERE a.status <> 'CANCELLED'
  AND b.status <> 'CANCELLED'
ORDER BY a."chargerId", a."startTime";

ROLLBACK;
