ALTER TABLE panels ADD COLUMN dns_endpoints TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(dns_endpoints));
ALTER TABLE subscriptions ADD COLUMN quota_bytes INTEGER CHECK(quota_bytes>=0);
ALTER TABLE subscriptions ADD COLUMN quota_checked_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subscription_links ADD COLUMN ip_expires_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subscription_links ADD COLUMN metered_bytes INTEGER NOT NULL DEFAULT 0 CHECK(metered_bytes>=0);
ALTER TABLE subscription_links ADD COLUMN counter_bytes INTEGER NOT NULL DEFAULT 0 CHECK(counter_bytes>=0);
ALTER TABLE subscription_links ADD COLUMN quota_paused INTEGER NOT NULL DEFAULT 0;
CREATE INDEX subs_quota_poll ON subscriptions(quota_checked_at,id) WHERE quota_bytes>0 AND status='active';
CREATE INDEX link_ip_expiry ON subscription_links(ip_expires_at,id) WHERE ip_expires_at>0 AND status='active';

-- Existing bundles granted the nominal volume on each panel. Keep one grant,
-- using the largest recorded allowance so prior carry-over is preserved.
UPDATE subscriptions SET quota_bytes=(
  SELECT CAST(ROUND(MAX(l.volume_gb)*1073741824) AS INTEGER)
  FROM subscription_links l WHERE l.subscription_id=subscriptions.id
) WHERE (SELECT COUNT(DISTINCT p.kind) FROM subscription_links l JOIN panels p ON p.id=l.panel_id WHERE l.subscription_id=subscriptions.id)=2;
