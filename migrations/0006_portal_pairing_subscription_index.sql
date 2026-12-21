CREATE INDEX portal_pairings_subscription ON portal_pairings(subscription_id, expires_at);
-- Do not carry outstanding QR-only prompts into the automatic-notification release.
UPDATE portal_pairings SET expires_at=0 WHERE redeemed_by IS NULL AND expires_at>0;
