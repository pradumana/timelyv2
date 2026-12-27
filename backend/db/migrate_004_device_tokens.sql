-- migrate_004_device_tokens.sql
-- Creates the device_tokens table that PushWorker requires.
-- The table was absent from the initial schema, causing PushWorker to crash with
-- "42P01: relation device_tokens does not exist" on every cycle, which poisoned
-- the DbContext scope and caused POST /v1/attendance/events:batch to return 500.
-- Safe to re-run: CREATE TABLE IF NOT EXISTS / DROP POLICY IF EXISTS guards.

CREATE TABLE IF NOT EXISTS device_tokens (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid        NOT NULL REFERENCES tenants(id),
  user_id       uuid        NOT NULL REFERENCES users(id),
  token         text        NOT NULL,
  platform      varchar(8)  NOT NULL,
  registered_at timestamptz NOT NULL DEFAULT now(),
  active        boolean     NOT NULL DEFAULT true
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_device_tokens_tenant_token
  ON device_tokens (tenant_id, token);

CREATE INDEX IF NOT EXISTS ix_device_tokens_tenant_user
  ON device_tokens (tenant_id, user_id);

ALTER TABLE device_tokens ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS api_full_access ON device_tokens;
CREATE POLICY api_full_access ON device_tokens
  FOR ALL TO postgres, service_role USING (true) WITH CHECK (true);
