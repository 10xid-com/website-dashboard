-- Adds an optional customer message to blackout periods (2026-12-10). Apply once:
--   npx wrangler d1 execute client-forms --remote --file forms/migrations/0003-blackout-note.sql -c forms/wrangler.jsonc
ALTER TABLE site_blackouts ADD COLUMN note TEXT;
