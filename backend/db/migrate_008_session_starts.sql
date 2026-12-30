-- migrate_008_session_starts.sql
-- Adds the server-side session-start record and clock-drift tracking on events.
-- Safe to re-run: CREATE TABLE IF NOT EXISTS / ALTER TABLE ADD COLUMN IF NOT EXISTS.
--
-- Design notes:
--   client_started_at   — device clock when trainer tapped "Start Session".
--                         This is the value used for grace-window math and % calculation.
--   server_received_at  — server UTC when the POST arrived. Audit only.
--   clock_drift_seconds — abs(X-Device-Time header − server UTC) at upload time.
--                         This is pure clock error; offline delay is NOT included
--                         because X-Device-Time is populated at send time, not at
--                         the time the original action occurred.
--   is_suspicious       — true when clock_drift_seconds > 300 (5 min).
--   scheduled_start_utc — batch.ScheduledStartTime converted to UTC for the session's
--                         IST day, captured at session-create time. Never overwritten.
--   scheduled_end_utc   — same for ScheduledEndTime.

CREATE TABLE IF NOT EXISTS session_starts (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id),
  user_id              uuid NOT NULL REFERENCES users(id),
  batch_id             uuid NOT NULL REFERENCES batches(id),
  ist_day              date NOT NULL,
  client_started_at    timestamptz NOT NULL,
  server_received_at   timestamptz NOT NULL,
  clock_drift_seconds  integer NOT NULL DEFAULT 0,
  is_suspicious        boolean NOT NULL DEFAULT false,
  scheduled_start_utc  timestamptz,
  scheduled_end_utc    timestamptz,
  CONSTRAINT uq_session_starts_batch_day UNIQUE (tenant_id, batch_id, ist_day)
);

-- Fast lookup used by the ingestor (session-end gate), rollup worker, and
-- the GET /sessions/state endpoint.
CREATE INDEX IF NOT EXISTS ix_session_starts_batch_day
  ON session_starts (tenant_id, batch_id, ist_day);

-- Needed by AutoCloseFinalisedSessionsAsync to find open past sessions without
-- scanning attendance_events.
CREATE INDEX IF NOT EXISTS ix_session_starts_tenant_day
  ON session_starts (tenant_id, ist_day);

ALTER TABLE session_starts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS api_full_access ON session_starts;
CREATE POLICY api_full_access ON session_starts
  FOR ALL TO postgres, service_role USING (true) WITH CHECK (true);

-- Clock-drift columns on attendance_events (written by ingestor on every accepted event).
-- clock_drift_seconds is from the X-Device-Time header, not from ClientTimestamp vs server.
ALTER TABLE attendance_events
  ADD COLUMN IF NOT EXISTS clock_drift_seconds  integer  NOT NULL DEFAULT 0;
ALTER TABLE attendance_events
  ADD COLUMN IF NOT EXISTS is_clock_suspicious  boolean  NOT NULL DEFAULT false;

-- Session-end device/received times and clock-drift audit (Change 4 follow-up).
-- EndedAt remains the canonical server end used by gates and rollups.
ALTER TABLE session_ends
  ADD COLUMN IF NOT EXISTS client_ended_at     timestamptz;
ALTER TABLE session_ends
  ADD COLUMN IF NOT EXISTS server_received_at   timestamptz NOT NULL DEFAULT now();
ALTER TABLE session_ends
  ADD COLUMN IF NOT EXISTS clock_drift_seconds integer  NOT NULL DEFAULT 0;
ALTER TABLE session_ends
  ADD COLUMN IF NOT EXISTS is_suspicious        boolean  NOT NULL DEFAULT false;

-- App-side session_end_outbox (SQLite only — documented here for reference).
-- See app/src/db/db.ts for the actual CREATE TABLE statement.
-- Columns: batch_id, ist_day, ended_at_iso, attempts, next_retry_at, state.
