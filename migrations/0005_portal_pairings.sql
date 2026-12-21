CREATE TABLE portal_pairings (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  browser_hash TEXT NOT NULL,
  display_code TEXT NOT NULL CHECK(length(display_code)=4),
  expires_at INTEGER NOT NULL,
  approved_at INTEGER,
  redeemed_by TEXT
) STRICT;
CREATE INDEX portal_pairings_expiry ON portal_pairings(expires_at);
