-- Migration 001: add attendance_percentage to members table
-- Apply once in Supabase SQL editor:
--   https://supabase.com/dashboard/project/xkubwdzgklbkhmilovop/sql
--
-- Safe to run multiple times (ADD COLUMN IF NOT EXISTS).

ALTER TABLE members
  ADD COLUMN IF NOT EXISTS attendance_percentage double precision;

-- Also add the composite index used by the reference endpoint cursor pagination
-- (already exists on the live DB from an earlier run, IF NOT EXISTS makes it safe)
CREATE INDEX IF NOT EXISTS ix_members_updated_id ON members (tenant_id, updated_at, id);
