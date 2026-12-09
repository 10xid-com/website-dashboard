-- Adds the bookings admin to a database made before it (2026-12-09).
-- Apply once: npx wrangler d1 execute client-forms --remote --file forms/migrations/0001-admin.sql -c forms/wrangler.jsonc
-- then the CREATE statements in schema.sql, which are safe to run again.
ALTER TABLE submissions ADD COLUMN updated_at TEXT;
ALTER TABLE submissions ADD COLUMN updated_by TEXT;
ALTER TABLE submissions ADD COLUMN deleted_at TEXT;
ALTER TABLE submissions ADD COLUMN deleted_by TEXT;
