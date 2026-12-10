-- Every enquiry the forms Worker accepts, saved before it is emailed.
-- Apply with: npx wrangler d1 execute client-forms --remote --file forms/schema.sql -c forms/wrangler.jsonc
CREATE TABLE IF NOT EXISTS submissions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  site       TEXT NOT NULL,               -- the key in src/sites.js
  form       TEXT NOT NULL,
  page       TEXT,
  origin     TEXT NOT NULL,               -- https://<hostname> it came from
  live       INTEGER NOT NULL,            -- 1 = live site, 0 = staging
  email      TEXT,                        -- the visitor's, when they gave one
  fields     TEXT NOT NULL,               -- JSON [{label, value, type}]
  country    TEXT,
  user_agent TEXT,
  delivery   TEXT NOT NULL,               -- pending, sent or failed
  resend_id  TEXT,
  error      TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT,                        -- last edit in the site's admin
  updated_by TEXT,
  deleted_at TEXT,                        -- deleted in the admin: hidden, still kept
  deleted_by TEXT
);
CREATE INDEX IF NOT EXISTS submissions_site ON submissions (site, created_at);

-- The bookings admin (src/admin.js). Codes and session tokens are stored as
-- SHA-256 only.
CREATE TABLE IF NOT EXISTS admin_codes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  site       TEXT NOT NULL,
  email      TEXT NOT NULL,
  code_hash  TEXT NOT NULL,
  tries      INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS admin_codes_email ON admin_codes (site, email);
CREATE TABLE IF NOT EXISTS admin_sessions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  site       TEXT NOT NULL,
  email      TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
-- Every edit and delete made in the admin: who, when, and the answers before and after.
CREATE TABLE IF NOT EXISTS submission_changes (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  submission_id INTEGER NOT NULL,
  action        TEXT NOT NULL,            -- edited or deleted
  by_email      TEXT NOT NULL,
  before_fields TEXT,
  after_fields  TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS submission_changes_submission ON submission_changes (submission_id);

-- Dates a site takes no bookings for, both days included; set in the admin (src/blackout.js).
CREATE TABLE IF NOT EXISTS site_blackouts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  site       TEXT NOT NULL,
  from_date  TEXT NOT NULL,               -- YYYY-MM-DD
  to_date    TEXT NOT NULL,               -- YYYY-MM-DD
  note       TEXT,                        -- an optional line for customers, shown under the notice
  created_by TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS site_blackouts_site ON site_blackouts (site, to_date);
