-- Zero keeps the legacy subscription and single-browser replacement policy.
ALTER TABLE plans ADD COLUMN user_limit INTEGER NOT NULL DEFAULT 0 CHECK(user_limit BETWEEN 0 AND 2147483647);
ALTER TABLE subscriptions ADD COLUMN user_limit INTEGER NOT NULL DEFAULT 0 CHECK(user_limit BETWEEN 0 AND 2147483647);

CREATE TABLE portal_sessions (
  subscription_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  session_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  ip_hash TEXT NOT NULL,
  ip_until INTEGER NOT NULL,
  PRIMARY KEY(subscription_id,session_hash)
) STRICT;
CREATE INDEX portal_sessions_expiry ON portal_sessions(expires_at);

CREATE TABLE subscription_devices (
  subscription_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  hwid_hash TEXT NOT NULL,
  challenge TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  approved_at INTEGER,
  ip_hash TEXT NOT NULL,
  ip_until INTEGER NOT NULL,
  PRIMARY KEY(subscription_id,hwid_hash)
) STRICT;
CREATE INDEX pending_devices ON subscription_devices(expires_at) WHERE approved_at IS NULL;
