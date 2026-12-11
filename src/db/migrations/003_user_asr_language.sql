-- Per-user transcription language. NULL means "use the global admin setting".
ALTER TABLE users ADD COLUMN asr_language TEXT;
