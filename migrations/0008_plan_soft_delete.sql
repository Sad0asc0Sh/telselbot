ALTER TABLE plans ADD COLUMN deleted_at INTEGER;
ALTER TABLE categories ADD COLUMN deleted_at INTEGER;
CREATE INDEX plans_active ON plans(category_id,id) WHERE deleted_at IS NULL;
CREATE INDEX categories_active ON categories(id) WHERE deleted_at IS NULL;
