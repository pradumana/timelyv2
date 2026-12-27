-- migrate_003_session_ends.sql
-- Records when a trainer explicitly ended a session for a batch on a given IST day.
-- The ingestor rejects attendance events for a (tenant, batch, ist_day) pair that
-- has a row here, preventing late-arriving offline marks from being accepted after
-- the session was closed.
-- Safe to re-run: CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS guards.

CREATE TABLE IF NOT EXISTS session_ends (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid    NOT NULL REFERENCES tenants(id),
  user_id    uuid    NOT NULL REFERENCES users(id),
  batch_id   uuid    NOT NULL REFERENCES batches(id),
  ist_day    date    NOT NULL,
  ended_at   timestamptz NOT NULL,
  -- One session-end per trainer per batch per IST day (idempotent POST /end).
  CONSTRAINT uq_session_ends_trainer_batch_day UNIQUE (tenant_id, user_id, batch_id, ist_day)
);

-- Fast lookup used by the ingestor on every ingest call to check for ended sessions.
CREATE INDEX IF NOT EXISTS ix_session_ends_batch_day
  ON session_ends (tenant_id, batch_id, ist_day);

-- RLS policy (mirrors other tables in schema.sql)
ALTER TABLE session_ends ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS api_full_access ON session_ends;
CREATE POLICY api_full_access ON session_ends
  FOR ALL TO postgres, service_role USING (true) WITH CHECK (true);
