-- Read-only check to run before migration 20261214000000_add_one_active_session_per_charger.
-- The first query must return no rows. Resolve rows by hand; nothing here changes data.
\set ON_ERROR_STOP on
BEGIN TRANSACTION READ ONLY;

\echo 'Chargers with more than one ACTIVE session (blocks the migration):'
SELECT "chargerId", array_agg(id ORDER BY "startedAt") AS session_ids
FROM "ChargingSession"
WHERE status = 'ACTIVE'
GROUP BY "chargerId"
HAVING count(*) > 1
ORDER BY "chargerId";

\echo 'ACTIVE sessions with an unexpected reservation or charger status (review; does not block):'
SELECT s.id AS session_id, s."chargerId", r.status AS reservation_status, c.status AS charger_status
FROM "ChargingSession" s
JOIN "Reservation" r ON r.id = s."reservationId"
JOIN "Charger" c ON c.id = s."chargerId"
WHERE s.status = 'ACTIVE'
  AND (r.status <> 'CONFIRMED' OR c.status = 'AVAILABLE')
ORDER BY s.id;

ROLLBACK;
