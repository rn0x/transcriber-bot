import { z } from 'zod';
import { nowIso } from '../utils/time.mjs';

const SETTING_SCHEMAS = {
  free_attempts: z.coerce.number().int().min(0).max(1000),
  daily_minutes: z.coerce.number().int().min(0).max(100_000),
  max_file_mb: z.coerce.number().int().min(1).max(4000),
  max_duration_min: z.coerce.number().int().min(1).max(1440),
  maintenance: z.preprocess((value) => {
    if (typeof value === 'boolean') return value;
    const normalized = String(value).toLowerCase();
    return ['1', 'true', 'yes', 'on'].includes(normalized);
  }, z.boolean()),
  fail_open: z.preprocess((value) => {
    if (typeof value === 'boolean') return value;
    const normalized = String(value).toLowerCase();
    return ['1', 'true', 'yes', 'on'].includes(normalized);
  }, z.boolean()),
  accurate_mode: z.preprocess((value) => {
    if (typeof value === 'boolean') return value;
    const normalized = String(value).toLowerCase();
    return ['1', 'true', 'yes', 'on'].includes(normalized);
  }, z.boolean()),
  long_fast_threshold_min: z.coerce.number().int().min(0).max(1440),
  asr_language: z.enum(['auto', 'ar', 'en', 'fr', 'de', 'it', 'es', 'pt', 'el', 'nl', 'pl', 'zh', 'ja', 'ko', 'vi']),
};

export const SETTING_KEYS = Object.freeze(Object.keys(SETTING_SCHEMAS));

function defaultsFromConfig(config) {
  return {
    free_attempts: config.freeAttempts,
    daily_minutes: config.dailyMinutes,
    max_file_mb: config.maxFileMb,
    max_duration_min: config.maxDurationMin,
    maintenance: false,
    fail_open: config.subscriptionFailOpen,
    accurate_mode: config.accurateModeDefault !== false,
    long_fast_threshold_min: config.longFastThresholdMin ?? 0,
    asr_language: config.asrLanguage,
  };
}

export function createSettingsService(db, config, logger) {
  const cache = new Map(Object.entries(defaultsFromConfig(config)));
  const selectAll = db.prepare('SELECT key, value FROM settings');
  const upsert = db.prepare(`
    INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `);

  for (const row of selectAll.all()) {
    if (!(row.key in SETTING_SCHEMAS)) continue;
    try {
      const parsed = SETTING_SCHEMAS[row.key].parse(row.value);
      cache.set(row.key, parsed);
    } catch {
      logger.warn({ key: row.key }, 'ignoring invalid stored setting');
    }
  }

  function get(key) {
    if (!(key in SETTING_SCHEMAS)) throw new Error(`Unknown setting: ${key}`);
    return cache.get(key);
  }

  function set(key, rawValue) {
    if (!(key in SETTING_SCHEMAS)) throw new Error(`Unknown setting: ${key}`);
    const value = SETTING_SCHEMAS[key].parse(rawValue);
    upsert.run(key, String(value), nowIso());
    cache.set(key, value);
    return value;
  }

  function all() {
    return Object.fromEntries([...cache.entries()].sort(([a], [b]) => a.localeCompare(b)));
  }

  function snapshot() {
    return Object.freeze({ ...all() });
  }

  return { get, set, all, snapshot, keys: SETTING_KEYS };
}
