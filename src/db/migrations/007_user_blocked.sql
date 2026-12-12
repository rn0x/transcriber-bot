-- Users who blocked the bot or deleted their account are kept for usage and
-- quota history, but flagged so broadcasts and outbound messages skip them.
ALTER TABLE users ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN blocked_at TEXT;
