-- Existing users are already onboarded; the column defaults to 1 so the
-- migration does not resurface the onboarding for them. New users are inserted
-- with onboarded = 0 and see the subscription channels once on their first
-- /start.
ALTER TABLE users ADD COLUMN onboarded INTEGER NOT NULL DEFAULT 1;
