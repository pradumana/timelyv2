-- migrate_005_sync_audit_reason.sql
-- Adds the rejection reason to sync_audits so quarantined events can be
-- diagnosed from the admin dashboard and recovered on the device.
-- Reasons: invalid_payload | clock_drift | batch_not_assigned | session_ended.
-- Safe to re-run: ADD COLUMN IF NOT EXISTS.
ALTER TABLE sync_audits ADD COLUMN IF NOT EXISTS reason text;
