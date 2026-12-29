-- Adds per-batch daily schedule window to batches table.
-- scheduled_start_time / scheduled_end_time are nullable IST times (HH:MM:SS).
-- When set, the app warns the trainer if they start a session outside this window.
-- Safe to re-run: ALTER TABLE ADD COLUMN IF NOT EXISTS.

ALTER TABLE batches ADD COLUMN IF NOT EXISTS scheduled_start_time time;
ALTER TABLE batches ADD COLUMN IF NOT EXISTS scheduled_end_time   time;
