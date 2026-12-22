-- Store the media kind for statistics (voice/audio/video/video_note/document)
-- and add indexes used by all-time dashboard aggregates.
ALTER TABLE jobs ADD COLUMN media_kind TEXT;

CREATE INDEX IF NOT EXISTS idx_jobs_media_kind ON jobs (media_kind);
CREATE INDEX IF NOT EXISTS idx_jobs_status_finished ON jobs (status, finished_at);
