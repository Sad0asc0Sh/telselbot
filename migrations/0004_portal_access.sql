CREATE TABLE portal_access (
  subscription_id TEXT PRIMARY KEY REFERENCES subscriptions(id) ON DELETE CASCADE,
  alias TEXT NOT NULL UNIQUE CHECK(length(alias) = 11),
  password_salt TEXT,
  password_hash TEXT,
  reset_hash TEXT,
  reset_until INTEGER NOT NULL DEFAULT 0,
  issued_at INTEGER NOT NULL DEFAULT 0,
  session_hash TEXT,
  session_until INTEGER NOT NULL DEFAULT 0
) STRICT;
