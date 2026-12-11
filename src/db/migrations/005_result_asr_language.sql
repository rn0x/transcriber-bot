-- Cache results are language-specific so a repeated file can be re-transcribed
-- in a different language.
ALTER TABLE results ADD COLUMN asr_language TEXT;
