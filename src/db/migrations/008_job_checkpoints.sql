-- Per-segment ASR checkpoints let long jobs resume after restart/shutdown
-- instead of re-transcribing segments that already completed.
CREATE TABLE IF NOT EXISTS job_segments (
  job_id         TEXT NOT NULL,
  segment_index  INTEGER NOT NULL,
  payload_json   TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  PRIMARY KEY (job_id, segment_index)
);

CREATE INDEX idx_job_segments_job ON job_segments (job_id);
CREATE INDEX idx_job_segments_created ON job_segments (created_at);
