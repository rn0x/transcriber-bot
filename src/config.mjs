import path from 'node:path';
import process from 'node:process';
import { z } from 'zod';
import dotenv from 'dotenv';
import { buildSystemProfile } from './services/system-profile.mjs';

dotenv.config({ quiet: true });

const boolFromEnv = (defaultValue) =>
  z.preprocess((value) => {
    if (value === undefined || value === null || value === '') return defaultValue;
    if (typeof value === 'boolean') return value;
    const normalized = String(value).trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
    return normalized;
  }, z.boolean());

const intFromEnv = (defaultValue, min, max) =>
  z.preprocess(
    (value) => {
      if (value === undefined || value === null || value === '') return defaultValue;
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : value;
    },
    z.number().int().min(min).max(max),
  );

const csvIds = z.preprocess(
  (value) => {
    if (value === undefined || value === null) return [];
    if (Array.isArray(value)) return value;
    return String(value)
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
      .map((item) => (/^\d+$/.test(item) ? Number(item) : item));
  },
  z.array(z.number().int().positive()).max(100),
);

const optionalString = z.preprocess(
  (value) => (value === undefined || value === null || String(value).trim() === '' ? undefined : String(value).trim()),
  z.string().optional(),
);

const optionalUrl = z.preprocess(
  (value) => (value === undefined || value === null || String(value).trim() === '' ? undefined : String(value).trim()),
  z.url().optional(),
);

const envSchema = z.object({
  BOT_TOKEN: z
    .string()
    .min(20, 'BOT_TOKEN is too short')
    .regex(/^\d+:[A-Za-z0-9_-]+$/, 'BOT_TOKEN must look like 123456:ABC...'),
  ADMIN_IDS: csvIds,
  TELEGRAM_API_ROOT: optionalUrl,
  DB_PATH: z.string().min(1).default('./data/bot.db'),
  TMP_DIR: z.string().min(1).default('./data/tmp'),
  HEARTBEAT_FILE: z.string().min(1).default('./data/heartbeat.json'),
  ASR_MODEL_PATH: z.string().min(1).default('./models/cohere-transcribe-2.0-nano-Q8_0.gguf'),
  ASR_ACCURATE_MODEL_PATH: z.string().min(1).default('./models/cohere-transcribe-2.0-Q4_K_M.gguf'),
  ASR_THREADS: intFromEnv(0, 0, 128),
  ASR_BACKEND: z.enum(['cpu', 'cpu_accel', 'vulkan', 'cuda', 'rocm', 'metal', 'auto']).default('cpu'),
  ASR_ACCURATE_POOL_SIZE: intFromEnv(0, 0, 16),
  ASR_FAST_POOL_SIZE: intFromEnv(0, 0, 16),
  AUTO_TUNE: boolFromEnv(true),
  AUTO_TUNE_RESERVE_CPUS: intFromEnv(0, 0, 64),
  AUTO_TUNE_RESERVE_MB: intFromEnv(0, 0, 1_048_576),
  ACCURATE_MODE_DEFAULT: boolFromEnv(true),
  LONG_FAST_THRESHOLD_MIN: intFromEnv(0, 0, 1440),
  WORKER_IDLE_TTL_MS: intFromEnv(600_000, 10_000, 86_400_000),
  ASR_LANGUAGE: z
    .enum(['auto', 'ar', 'en', 'fr', 'de', 'it', 'es', 'pt', 'el', 'nl', 'pl', 'zh', 'ja', 'ko', 'vi'])
    .default('ar'),
  SEGMENT_SECONDS: intFromEnv(300, 60, 1800),
  WORKER_RECYCLE_JOBS: intFromEnv(100, 1, 10_000),
  WORKER_TIMEOUT_MS: intFromEnv(900_000, 30_000, 7_200_000),
  WORKER_MAX_OLD_GEN_MB: intFromEnv(1536, 256, 8192),
  QUEUE_CONCURRENCY: intFromEnv(0, 0, 64),
  PREPARE_CONCURRENCY: intFromEnv(0, 0, 16),
  MAX_QUEUE: intFromEnv(50, 1, 10_000),
  ETA_UPDATE_MS: intFromEnv(60_000, 10_000, 600_000),
  DELIVERY_MAX_ATTEMPTS: intFromEnv(4, 1, 10),
  JOB_DRAIN_MS: intFromEnv(20_000, 1_000, 300_000),
  FREE_ATTEMPTS: intFromEnv(5, 0, 1000),
  DAILY_MINUTES: intFromEnv(120, 0, 100_000),
  MAX_FILE_MB: intFromEnv(2000, 1, 4000),
  MAX_DURATION_MIN: intFromEnv(180, 1, 1440),
  RESULT_CACHE_HOURS: intFromEnv(24, 0, 720),
  SUBSCRIPTION_FAIL_OPEN: boolFromEnv(false),
  TZ: z.string().min(1).default('Asia/Riyadh'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  LOG_FILE: optionalString,
  LOG_MAX_FILE_MB: intFromEnv(20, 1, 1024),
  LOG_MAX_FILES: intFromEnv(7, 1, 100),
  BROADCAST_RATE: intFromEnv(25, 1, 29),
});

let rawConfig;

function loadConfig(overrides = {}) {
  const merged = { ...process.env, ...overrides };
  const parsed = envSchema.safeParse(merged);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid configuration: ${details}`);
  }
  const env = parsed.data;
  const cwd = process.cwd();

  const config = {
    botToken: env.BOT_TOKEN,
    adminIds: [...new Set(env.ADMIN_IDS)].sort((a, b) => a - b),
    telegramApiRoot: env.TELEGRAM_API_ROOT ? env.TELEGRAM_API_ROOT.replace(/\/+$/, '') : undefined,
    dbPath: env.DB_PATH === ':memory:' ? ':memory:' : path.resolve(cwd, env.DB_PATH),
    tmpDir: path.resolve(cwd, env.TMP_DIR),
    heartbeatFile: path.resolve(cwd, env.HEARTBEAT_FILE),
    asrModelPath: path.resolve(cwd, env.ASR_MODEL_PATH),
    asrAccurateModelPath: path.resolve(cwd, env.ASR_ACCURATE_MODEL_PATH),
    asrThreads: env.ASR_THREADS,
    asrBackend: env.ASR_BACKEND,
    asrAccuratePoolSize: env.ASR_ACCURATE_POOL_SIZE,
    asrFastPoolSize: env.ASR_FAST_POOL_SIZE,
    autoTune: env.AUTO_TUNE,
    autoTuneReserveCpus: env.AUTO_TUNE_RESERVE_CPUS,
    autoTuneReserveMemMb: env.AUTO_TUNE_RESERVE_MB,
    accurateModeDefault: env.ACCURATE_MODE_DEFAULT,
    longFastThresholdMin: env.LONG_FAST_THRESHOLD_MIN,
    workerIdleTtlMs: env.WORKER_IDLE_TTL_MS,
    asrLanguage: env.ASR_LANGUAGE,
    segmentSeconds: env.SEGMENT_SECONDS,
    workerRecycleJobs: env.WORKER_RECYCLE_JOBS,
    workerTimeoutMs: env.WORKER_TIMEOUT_MS,
    workerMaxOldGenMb: env.WORKER_MAX_OLD_GEN_MB,
    queueConcurrency: env.QUEUE_CONCURRENCY,
    prepareConcurrency: env.PREPARE_CONCURRENCY,
    maxQueue: env.MAX_QUEUE,
    etaUpdateMs: env.ETA_UPDATE_MS,
    deliveryMaxAttempts: env.DELIVERY_MAX_ATTEMPTS,
    jobDrainMs: env.JOB_DRAIN_MS,
    freeAttempts: env.FREE_ATTEMPTS,
    dailyMinutes: env.DAILY_MINUTES,
    maxFileMb: env.MAX_FILE_MB,
    maxDurationMin: env.MAX_DURATION_MIN,
    resultCacheHours: env.RESULT_CACHE_HOURS,
    subscriptionFailOpen: env.SUBSCRIPTION_FAIL_OPEN,
    timezone: env.TZ,
    logLevel: env.LOG_LEVEL,
    logFile: env.LOG_FILE ? path.resolve(cwd, env.LOG_FILE) : undefined,
    logMaxFileMb: env.LOG_MAX_FILE_MB,
    logMaxFiles: env.LOG_MAX_FILES,
    broadcastRate: env.BROADCAST_RATE,
    defaultChannels: [
      { chatId: '@i8xApp', username: 'i8xApp', inviteLink: 'https://t.me/i8xApp' },
      { chatId: '@tqw24h', username: 'tqw24h', inviteLink: 'https://t.me/tqw24h' },
    ],
    ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg',
    ffprobePath: process.env.FFPROBE_PATH || 'ffprobe',
    maxTelegramMessageLength: 3800,
    subscriptionCacheTtlMs: 10 * 60 * 1000,
    tmpMaxAgeMs: 60 * 60 * 1000,
    maxActiveJobsPerUser: 1,
    workerMaxQueue: 1,
    runtimeProfile: null,
  };

  config.runtimeProfile = buildSystemProfile(config);

  // Validate the timezone early so every day-boundary calculation is correct.
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: config.timezone }).format(new Date());
  } catch {
    throw new Error(`Invalid TZ: ${config.timezone}`);
  }

  return Object.freeze(config);
}

export function getConfig(overrides = {}) {
  if (!rawConfig) rawConfig = loadConfig(overrides);
  return rawConfig;
}

export function resetConfigForTests() {
  rawConfig = undefined;
}
