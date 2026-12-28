-- migrate_006_attendance_days_indexes.sql
-- attendance_days has only its PK. The two hot query paths both do full scans:
--
--   1. GET /v1/attendance/days  (mobile history tab)
--      WHERE tenant_id = $1 AND member_id = ANY($2) AND day BETWEEN $3 AND $4
--
--   2. GET /v1/admin/attendance  (dashboard report)
--      WHERE tenant_id = $1 AND day BETWEEN $2 AND $3
--
-- Without these indexes each call scans the whole table. At 30 days × 30 members
-- that's already 900 rows per trainer; at 10 trainers running concurrently it
-- compounds fast. The two indexes cover both query shapes.
--
-- Safe to re-run: CREATE INDEX IF NOT EXISTS.

-- Covers the mobile history query: (tenant, member, day)
CREATE INDEX IF NOT EXISTS ix_attendance_days_member_day
  ON attendance_days (tenant_id, member_id, day);

-- Covers the admin report query: (tenant, day)
CREATE INDEX IF NOT EXISTS ix_attendance_days_tenant_day
  ON attendance_days (tenant_id, day);
