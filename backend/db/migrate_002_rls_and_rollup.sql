-- migrate_002_rls_and_rollup.sql
-- Apply this in the Supabase SQL editor (or via psql) after the base schema.
-- Safe to re-run: all statements use IF NOT EXISTS / DROP IF EXISTS guards.
--
-- Fixes two production issues:
--   1. RLS enabled with no policies → every INSERT/SELECT returns 0 rows or
--      "new row violates row-level security policy" for the postgres role.
--   2. rollup_queue missing → DayRollupWorker silently skips, attendance_days
--      is never populated, calendar view always blank.

-- ── 1. Ensure rollup_queue exists ─────────────────────────────────────────────
-- The base schema.sql already has this CREATE TABLE IF NOT EXISTS, but Supabase
-- projects provisioned before the base schema was finalised may be missing it.
CREATE TABLE IF NOT EXISTS rollup_queue (
  id        bigserial PRIMARY KEY,
  tenant_id uuid    NOT NULL,
  member_id uuid    NOT NULL,
  day       date    NOT NULL,
  CONSTRAINT uq_rollup_queue UNIQUE (tenant_id, member_id, day)
);

-- ── 2. RLS policies ────────────────────────────────────────────────────────────
-- The API connects as the `postgres` role via the Supabase session pooler
-- (connection string: postgres.<project-ref>). That role is NOT a superuser
-- on Supabase — without explicit policies, RLS blocks every row.
--
-- These policies give the API's DB role and Supabase's service_role full access.
-- Tenant isolation is enforced at the application layer (every EF query filters
-- by tenantId from the JWT claim). These policies are intentionally permissive
-- for the API role only; they do NOT grant access to anon or authenticated roles.

-- attendance_events
DROP POLICY IF EXISTS api_full_access ON attendance_events;
CREATE POLICY api_full_access ON attendance_events
  FOR ALL TO postgres, service_role USING (true) WITH CHECK (true);

-- attendance_days
DROP POLICY IF EXISTS api_full_access ON attendance_days;
CREATE POLICY api_full_access ON attendance_days
  FOR ALL TO postgres, service_role USING (true) WITH CHECK (true);

-- members
DROP POLICY IF EXISTS api_full_access ON members;
CREATE POLICY api_full_access ON members
  FOR ALL TO postgres, service_role USING (true) WITH CHECK (true);

-- batches
DROP POLICY IF EXISTS api_full_access ON batches;
CREATE POLICY api_full_access ON batches
  FOR ALL TO postgres, service_role USING (true) WITH CHECK (true);

-- centers
DROP POLICY IF EXISTS api_full_access ON centers;
CREATE POLICY api_full_access ON centers
  FOR ALL TO postgres, service_role USING (true) WITH CHECK (true);

-- ── 3. Verification queries (run these after applying to confirm) ─────────────
-- Expected: rowsecurity = true AND at least one policy row per table.
--
-- SELECT tablename, rowsecurity
-- FROM pg_tables
-- WHERE schemaname = 'public'
--   AND tablename IN ('attendance_events','attendance_days','members','batches','centers');
--
-- SELECT tablename, policyname, roles, cmd
-- FROM pg_policies
-- WHERE tablename IN ('attendance_events','attendance_days','members','batches','centers');
--
-- SELECT COUNT(*) FROM rollup_queue;   -- should not error
-- SELECT COUNT(*) FROM attendance_days; -- will be 0 until DayRollupWorker runs
