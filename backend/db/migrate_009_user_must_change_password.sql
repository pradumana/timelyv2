-- Temp-password lifecycle for bulk-created trainers.
-- must_change_password = true means the stored hash protects an admin-issued
-- temporary password; the API flags it on login/refresh and rejects attendance
-- writes from such sessions until the password is changed.
ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password boolean NOT NULL DEFAULT false;
