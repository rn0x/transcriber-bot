-- Extra attempts granted by an administrator. Base attempts come from the
-- free_attempts setting; effective remaining = base + bonus - free_used.
ALTER TABLE users ADD COLUMN bonus_attempts INTEGER NOT NULL DEFAULT 0 CHECK (bonus_attempts >= 0);
