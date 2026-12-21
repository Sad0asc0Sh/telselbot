ALTER TABLE subscription_links ADD COLUMN ip_edge_verified INTEGER NOT NULL DEFAULT 0 CHECK(ip_edge_verified IN (0,1));
