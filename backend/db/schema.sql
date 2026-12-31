-- Timely v2 — production-parity PostgreSQL DDL (matches backend/src/Timely.Api model).
-- Apply as the deploy-time migration baseline; EF EnsureCreated is dev-only.

CREATE TABLE IF NOT EXISTS tenants (
  id uuid PRIMARY KEY,
  name text NOT NULL UNIQUE);

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  employee_code text NOT NULL,
  full_name text NOT NULL,
  role varchar(16) NOT NULL,
  password_hash text NOT NULL,
  must_change_password boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CONSTRAINT uq_users_tenant_code UNIQUE (tenant_id, employee_code));

CREATE TABLE IF NOT EXISTS refresh_tokens (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id),
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  revoked boolean NOT NULL DEFAULT false);
CREATE INDEX IF NOT EXISTS ix_refresh_expiry ON refresh_tokens (expires_at);

CREATE TABLE IF NOT EXISTS centers (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  name text NOT NULL,
  latitude double precision,
  longitude double precision,
  geofence_radius_meters double precision,
  updated_at timestamptz NOT NULL,
  CONSTRAINT uq_centers_tenant_code UNIQUE (tenant_id, code));
CREATE INDEX IF NOT EXISTS ix_centers_updated ON centers (updated_at);

CREATE TABLE IF NOT EXISTS batches (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  name text NOT NULL,
  center_id uuid NOT NULL REFERENCES centers(id),
  starts_on date NOT NULL,
  ends_on date,
  updated_at timestamptz NOT NULL,
  CONSTRAINT uq_batches_tenant_code UNIQUE (tenant_id, code));
CREATE INDEX IF NOT EXISTS ix_batches_updated ON batches (updated_at);

CREATE TABLE IF NOT EXISTS members (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  first_name text NOT NULL,
  last_name text,
  batch_id uuid NOT NULL REFERENCES batches(id),
  status text,
  attendance_percentage double precision,
  updated_at timestamptz NOT NULL,
  CONSTRAINT uq_members_tenant_code UNIQUE (tenant_id, code));
CREATE INDEX IF NOT EXISTS ix_members_updated ON members (updated_at);
CREATE INDEX IF NOT EXISTS ix_members_updated_id ON members (tenant_id, updated_at, id);
CREATE INDEX IF NOT EXISTS ix_members_batch ON members (tenant_id, batch_id);

-- Trainer-to-batch assignment. A trainer only sees and marks attendance for
-- their assigned batches. RemovedAt IS NULL = active assignment.
CREATE TABLE IF NOT EXISTS trainer_batches (
  id           uuid PRIMARY KEY,
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  trainer_id   uuid NOT NULL REFERENCES users(id),
  batch_id     uuid NOT NULL REFERENCES batches(id),
  assigned_at  timestamptz NOT NULL,
  removed_at   timestamptz
);
-- Only one active assignment per trainer+batch at a time.
CREATE UNIQUE INDEX IF NOT EXISTS uq_trainer_batches_active
  ON trainer_batches (tenant_id, trainer_id, batch_id)
  WHERE removed_at IS NULL;
-- Fast lookup of all batches for a trainer.
CREATE INDEX IF NOT EXISTS ix_trainer_batches_trainer
  ON trainer_batches (tenant_id, trainer_id)
  WHERE removed_at IS NULL;

CREATE TABLE IF NOT EXISTS attendance_events (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  user_id uuid NOT NULL REFERENCES users(id),
  member_id uuid REFERENCES members(id),
  batch_id uuid REFERENCES batches(id),
  center_id uuid REFERENCES centers(id),
  kind varchar(16) NOT NULL CHECK (kind IN ('punch_in','punch_out')),
  client_timestamp timestamptz NOT NULL,
  server_timestamp timestamptz NOT NULL,
  server_day date NOT NULL,
  latitude double precision,
  longitude double precision,
  gps_accuracy_meters double precision,
  photo_object_key text,
  reason text,
  source varchar(24) NOT NULL CHECK (source IN ('app_foreground','headless_sync','background_fetch','web')),
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL,
  CONSTRAINT uq_events_idempotency UNIQUE (tenant_id, idempotency_key));
CREATE INDEX IF NOT EXISTS ix_events_user_ts ON attendance_events (tenant_id, user_id, server_timestamp);
CREATE INDEX IF NOT EXISTS ix_events_member_day ON attendance_events (tenant_id, member_id, server_day);

CREATE TABLE IF NOT EXISTS attendance_days (
  tenant_id uuid NOT NULL,
  member_id uuid NOT NULL,
  day date NOT NULL,
  first_in timestamptz,
  last_out timestamptz,
  status text NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, member_id, day));
CREATE INDEX IF NOT EXISTS ix_attendance_days_member_day ON attendance_days (tenant_id, member_id, day);
CREATE INDEX IF NOT EXISTS ix_attendance_days_tenant_day ON attendance_days (tenant_id, day);

-- Attendance rule columns: the server computes counted time and percentage;
-- first_in / last_out keep the real device tap times for display and audit.
ALTER TABLE attendance_days ADD COLUMN IF NOT EXISTS scheduled_start_utc timestamptz;
ALTER TABLE attendance_days ADD COLUMN IF NOT EXISTS scheduled_end_utc   timestamptz;
ALTER TABLE attendance_days ADD COLUMN IF NOT EXISTS late_minutes        int NOT NULL DEFAULT 0;
ALTER TABLE attendance_days ADD COLUMN IF NOT EXISTS early_leave_minutes int NOT NULL DEFAULT 0;
ALTER TABLE attendance_days ADD COLUMN IF NOT EXISTS counted_minutes     int NOT NULL DEFAULT 0;
ALTER TABLE attendance_days ADD COLUMN IF NOT EXISTS percentage          double precision NOT NULL DEFAULT 0;
ALTER TABLE attendance_days ADD COLUMN IF NOT EXISTS missing_checkout    boolean NOT NULL DEFAULT false;

-- Append-only edit history for admin attendance corrections.
CREATE TABLE IF NOT EXISTS attendance_corrections (
  id            bigserial PRIMARY KEY,
  tenant_id     uuid NOT NULL,
  member_id     uuid NOT NULL,
  day           date NOT NULL,
  actor_user_id uuid NOT NULL,
  old_first_in  timestamptz,
  new_first_in  timestamptz,
  old_last_out  timestamptz,
  new_last_out  timestamptz,
  old_percentage double precision NOT NULL DEFAULT 0,
  new_percentage double precision NOT NULL DEFAULT 0,
  reason        varchar(256),
  created_at    timestamptz NOT NULL);
CREATE INDEX IF NOT EXISTS ix_attendance_corrections_member_day
  ON attendance_corrections (tenant_id, member_id, day);

-- ── Session start/end (change-4 parity — tables previously missing here) ─────
CREATE TABLE IF NOT EXISTS session_starts (
  id                  uuid PRIMARY KEY,
  tenant_id           uuid NOT NULL REFERENCES tenants(id),
  user_id             uuid NOT NULL REFERENCES users(id),
  batch_id            uuid NOT NULL REFERENCES batches(id),
  ist_day             date NOT NULL,
  client_started_at   timestamptz NOT NULL,
  server_received_at  timestamptz NOT NULL,
  clock_drift_seconds int NOT NULL DEFAULT 0,
  is_suspicious       boolean NOT NULL DEFAULT false,
  scheduled_start_utc timestamptz,
  scheduled_end_utc   timestamptz);
CREATE UNIQUE INDEX IF NOT EXISTS uq_session_starts_batch_day
  ON session_starts (tenant_id, batch_id, ist_day);
CREATE INDEX IF NOT EXISTS ix_session_starts_tenant_day
  ON session_starts (tenant_id, ist_day);

CREATE TABLE IF NOT EXISTS session_ends (
  id                  uuid PRIMARY KEY,
  tenant_id           uuid NOT NULL REFERENCES tenants(id),
  user_id             uuid NOT NULL REFERENCES users(id),
  batch_id            uuid NOT NULL REFERENCES batches(id),
  ist_day             date NOT NULL,
  ended_at            timestamptz NOT NULL,
  client_ended_at     timestamptz,
  server_received_at  timestamptz NOT NULL,
  clock_drift_seconds int NOT NULL DEFAULT 0,
  is_suspicious       boolean NOT NULL DEFAULT false);
CREATE UNIQUE INDEX IF NOT EXISTS uq_session_ends_trainer_batch_day
  ON session_ends (tenant_id, user_id, batch_id, ist_day);
CREATE INDEX IF NOT EXISTS ix_session_ends_batch_day
  ON session_ends (tenant_id, batch_id, ist_day);

-- Clock-error audit columns written by the ingestor (change-4 parity).
ALTER TABLE attendance_events ADD COLUMN IF NOT EXISTS clock_drift_seconds  int NOT NULL DEFAULT 0;
ALTER TABLE attendance_events ADD COLUMN IF NOT EXISTS is_clock_suspicious boolean NOT NULL DEFAULT false;

-- Timetable columns on batches (change-4 parity).
ALTER TABLE batches ADD COLUMN IF NOT EXISTS scheduled_start_time time;
ALTER TABLE batches ADD COLUMN IF NOT EXISTS scheduled_end_time   time;

ALTER TABLE session_starts ENABLE ROW LEVEL SECURITY;
ALTER TABLE session_ends ENABLE ROW LEVEL SECURITY;
ALTER TABLE attendance_corrections ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS api_full_access ON session_starts;
CREATE POLICY api_full_access ON session_starts
  FOR ALL TO postgres, service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS api_full_access ON session_ends;
CREATE POLICY api_full_access ON session_ends
  FOR ALL TO postgres, service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS api_full_access ON attendance_corrections;
CREATE POLICY api_full_access ON attendance_corrections
  FOR ALL TO postgres, service_role USING (true) WITH CHECK (true);

CREATE TABLE IF NOT EXISTS sync_audits (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL,
  event_id uuid,
  idempotency_key text NOT NULL,
  attempt int NOT NULL,
  outcome text NOT NULL,
  http_status int,
  reason text,
  at timestamptz NOT NULL);
CREATE INDEX IF NOT EXISTS ix_audit_at ON sync_audits (at);

-- Queue written by the ingestor for each newly accepted event.
-- The rollup worker drains this instead of scanning all 45 days of events.
CREATE TABLE IF NOT EXISTS rollup_queue (
  id        bigserial PRIMARY KEY,
  tenant_id uuid    NOT NULL,
  member_id uuid    NOT NULL,
  day       date    NOT NULL,
  CONSTRAINT uq_rollup_queue UNIQUE (tenant_id, member_id, day)
);

-- Composite index used by the reference endpoint member keyset query.
-- Without this Postgres does a seqscan on members when paginating by (updated_at, id).
CREATE INDEX IF NOT EXISTS ix_members_updated_id ON members (tenant_id, updated_at, id);

-- Composite index used by the rollup worker's per-member-day event aggregation.
-- Without this every recompute is a seqscan on attendance_events.
CREATE INDEX IF NOT EXISTS ix_events_member_day_ts
  ON attendance_events (tenant_id, member_id, server_timestamp)
  WHERE member_id IS NOT NULL;

-- Tenant isolation hard-stop. RLS with no policy denies every row to non-superuser
-- roles, so per-table tenant policies (keyed on the app tenant claim, e.g.
-- current_setting('app.tenant')::uuid) MUST be created together with these statements.
ALTER TABLE attendance_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE attendance_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE members ENABLE ROW LEVEL SECURITY;
ALTER TABLE batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE centers ENABLE ROW LEVEL SECURITY;

-- ── RLS policies ─────────────────────────────────────────────────────────────
-- The statements above enable row-level security but created no policies. RLS
-- with no policies denies EVERY row to any role that is not a superuser. On
-- Supabase the API connects as the project's `postgres` role through the
-- session pooler (username `postgres.<project-ref>`), which is NOT a superuser —
-- without the policies below, every EF Core query returns empty result sets and
-- every insert fails with "new row violates row-level security policy".
--
-- Tenant isolation remains enforced in the application layer via the `tenant`
-- claim on every query; these policies restore access for the API's DB role and
-- Supabase's service_role only. Re-running this file is safe (drop + recreate).

DROP POLICY IF EXISTS api_full_access ON attendance_events;
CREATE POLICY api_full_access ON attendance_events
  FOR ALL TO postgres, service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS api_full_access ON attendance_days;
CREATE POLICY api_full_access ON attendance_days
  FOR ALL TO postgres, service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS api_full_access ON members;
CREATE POLICY api_full_access ON members
  FOR ALL TO postgres, service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS api_full_access ON batches;
CREATE POLICY api_full_access ON batches
  FOR ALL TO postgres, service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS api_full_access ON centers;
CREATE POLICY api_full_access ON centers
  FOR ALL TO postgres, service_role USING (true) WITH CHECK (true);
