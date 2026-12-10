-- Adds blackout dates (2026-12-10). Apply once, after schema.sql has created site_blackouts:
--   npx wrangler d1 execute client-forms --remote --file forms/schema.sql -c forms/wrangler.jsonc
--   npx wrangler d1 execute client-forms --remote --file forms/migrations/0002-blackouts.sql -c forms/wrangler.jsonc
-- Carries over Aerospot's first blackout, which was set in sites.js before.
INSERT INTO site_blackouts (site, from_date, to_date, created_by, created_at)
SELECT 'aerospot', '2026-12-28', '2027-01-31', 'sites.js', '2026-12-10T00:00:00Z'
WHERE NOT EXISTS (SELECT 1 FROM site_blackouts WHERE site = 'aerospot' AND from_date = '2026-12-28' AND to_date = '2027-01-31');
