import path from 'node:path';
import fsp from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { InputFile } from 'grammy';
import { AppError, createErrorId, getTelegramErrorInfo, isTelegramBlockedError } from '../utils/errors.mjs';
import { ensureDir, removeDir } from '../utils/paths.mjs';
import { escapeHtml, formatDuration } from '../utils/text.mjs';
import { nowIso, sleep, startOfLocalDayIso } from '../utils/time.mjs';
import { buildProgressText, queueEstimate, safeEdit } from '../bot/helpers.mjs';
import { cancelKeyboard, resultFormatKeyboard, subscriptionKeyboard } from '../bot/keyboards/index.mjs';
import { FairJobQueue } from './job-queue.mjs';

const MEGABYTE = 1024 * 1024;

class ProgressReporter {
  constructor({ api, job, i18n, language, logger, cancelKeyboardMarkup }) {
    this.api = api;
    this.job = job;
    this.i18n = i18n;
    this.language = language;
    this.logger = logger;
    this.cancelKeyboardMarkup = cancelKeyboardMarkup;
    this.lastPercent = -100;
    this.lastAt = 0;
    this.lastText = '';
  }

  async update(percent, stage, extra = {}, { force = false } = {}) {
    const rounded = Math.max(0, Math.min(100, Math.round(percent)));
    const now = Date.now();
    if (!force && rounded - this.lastPercent < 10 && now - this.lastAt < 30_000) return;
    const text = buildProgressText(this.i18n, this.language, {
      percent: rounded,
      stage,
      ...extra,
    });
    if (text === this.lastText && !force) return;
    this.lastPercent = rounded;
    this.lastAt = now;
    this.lastText = text;
    try {
      await safeEdit(this.api, this.job.chat_id, this.job.message_id, text, {
        reply_markup: this.cancelKeyboardMarkup,
      });
    } catch (error) {
      this.logger.debug({ err: error, jobId: this.job.id }, 'progress edit failed');
    }
  }
}

const MEDIA_KIND_EXPR = `
  COALESCE(
    media_kind,
    CASE
      WHEN file_name LIKE 'voice-%' THEN 'voice'
      WHEN file_name LIKE 'video-note-%' THEN 'video_note'
      WHEN lower(COALESCE(mime_type, '')) LIKE 'video/%' THEN 'video'
      WHEN lower(COALESCE(mime_type, '')) LIKE 'audio/%' THEN 'audio'
      WHEN lower(COALESCE(file_name, '')) GLOB '*.mp4' OR lower(COALESCE(file_name, '')) GLOB '*.mkv' OR lower(COALESCE(file_name, '')) GLOB '*.mov' OR lower(COALESCE(file_name, '')) GLOB '*.webm' OR lower(COALESCE(file_name, '')) GLOB '*.avi' THEN 'video'
      WHEN lower(COALESCE(file_name, '')) GLOB '*.mp3' OR lower(COALESCE(file_name, '')) GLOB '*.wav' OR lower(COALESCE(file_name, '')) GLOB '*.m4a' OR lower(COALESCE(file_name, '')) GLOB '*.ogg' OR lower(COALESCE(file_name, '')) GLOB '*.opus' OR lower(COALESCE(file_name, '')) GLOB '*.flac' THEN 'audio'
      ELSE 'other'
    END
  )
`;

export function createJobsService({
  db,
  config,
  logger,
  api,
  settings,
  users,
  quota,
  subscription,
  downloader,
  media,
  transcriber,
  formatter,
  i18n,
  audit,
  adminNotifier,
}) {
  const profile = config.runtimeProfile ?? { tuning: {}, detected: {} };
  const queueConcurrency = config.queueConcurrency > 0
    ? config.queueConcurrency
    : Math.max(1, profile.tuning?.pipelineConcurrency ?? 1);
  const prepareConcurrency = Math.max(1, profile.tuning?.prepareConcurrency ?? 1);

  function jobDurationHint(job) {
    if (Number(job?.duration_sec) > 0) return Number(job.duration_sec);
    if (Number(job?.size_bytes) > 0) {
      // Rough fallback for files without metadata; only used for ordering/ETA.
      return Math.min((config.maxDurationMin || 180) * 60, Math.max(15, Number(job.size_bytes) / 24000));
    }
    return 60;
  }

  function estimateCostSeconds(entry) {
    const meta = entry?.meta ?? {};
    if (Number(meta.durationSec) > 0) return Number(meta.durationSec);
    const job = meta.jobId ? getJob.get(meta.jobId) : meta.job;
    return jobDurationHint(job);
  }

  function compareEntries(a, b) {
    const now = Date.now();
    const score = (entry) => {
      const base = Number(entry.meta?.priority) || 0;
      const costMin = Math.min(120, estimateCostSeconds(entry) / 60);
      const waitMin = Math.max(0, (now - entry.addedAt) / 60_000);
      // Short jobs jump ahead of long ones, but waiting jobs age forward to
      // avoid starving long files; admin priority stays dominant.
      return base + costMin * 0.25 - Math.min(90, waitMin);
    };
    const diff = score(a) - score(b);
    if (Math.abs(diff) > 1e-9) return diff;
    if (a.seq !== b.seq) return a.seq - b.seq;
    return 0;
  }

  const queue = new FairJobQueue({ concurrency: queueConcurrency, compare: compareEntries });
  const controllers = new Map();
  const progressReporters = new Map();
  let etaTimer = null;
  let shuttingDown = false;

  function createPrioritySemaphore(limit) {
    let active = 0;
    let seq = 0;
    const waiters = [];
    function score(waiter) {
      const now = Date.now();
      const costMin = Math.min(120, waiter.durationSec / 60);
      const waitMin = Math.max(0, (now - waiter.addedAt) / 60_000);
      return (Number(waiter.priority) || 0) + costMin * 0.25 - Math.min(90, waitMin);
    }
    function drain() {
      while (active < limit && waiters.length > 0) {
        waiters.sort((a, b) => score(a) - score(b) || a.seq - b.seq);
        const waiter = waiters.shift();
        active += 1;
        waiter.resolve();
      }
    }
    return async function runLimited(fn, meta = {}) {
      if (active >= limit) {
        await new Promise((resolve) => {
          waiters.push({
            seq: ++seq,
            addedAt: Date.now(),
            priority: meta.priority,
            durationSec: Number(meta.durationSec) || 60,
            resolve,
          });
        });
      } else {
        active += 1;
      }
      try {
        return await fn();
      } finally {
        active -= 1;
        drain();
      }
    };
  }
  const runPrepare = createPrioritySemaphore(prepareConcurrency);

  function transcriberStats() {
    try {
      return transcriber.stats?.() ?? { pools: [] };
    } catch {
      return { pools: [] };
    }
  }

  function modelStatsFor(accurate) {
    const key = accurate ? 'accurate' : 'fast';
    const stats = transcriberStats();
    return stats.pools?.find((pool) => pool.key === key) ?? null;
  }

  // Model routing: accurate mode applies to short files. When
  // long_fast_threshold_min > 0, files longer than that threshold use the
  // lighter/faster model so long jobs finish much sooner. Threshold 0 disables
  // routing, so every file uses the accurate model.
  function usesAccurateModel(durationSec) {
    if (!settings.get('accurate_mode')) return false;
    const thresholdMin = Number(settings.get('long_fast_threshold_min')) || 0;
    const duration = Number(durationSec);
    if (thresholdMin > 0 && Number.isFinite(duration) && duration > thresholdMin * 60) {
      return false;
    }
    return true;
  }

  function estimateForJob(jobId, { accurate } = {}) {
    const job = getJob.get(jobId);
    if (!job) return { position: 1, jobsAhead: 0, audioAheadSec: 0, etaSec: 5 };
    const useAccurate = accurate ?? usesAccurateModel(jobDurationHint(job));
    const pool = modelStatsFor(useAccurate);
    const maxWorkers = Math.max(
      1,
      Number(pool?.maxWorkers) ||
        (useAccurate ? profile.tuning?.accurateWorkers : profile.tuning?.fastWorkers) ||
        1,
    );
    const speed = Math.max(
      0.2,
      Number(pool?.speed) ||
        (useAccurate
          ? Math.max(1.5, (profile.tuning?.accurateThreads || 4) * 0.7)
          : Math.max(3, (profile.tuning?.fastThreads || 4) * 1.5)),
    );
    const ahead = queue.aheadEntries(jobId);
    const ownDuration = jobDurationHint(job);
    // Approximate remaining work for each entry. Running entries use a reduced
    // estimate once they are already transcribing.
    const wallWork = [];
    let audioAheadSec = 0;
    for (const entry of ahead) {
      const entryJobId = entry.meta?.jobId;
      const entryJob = entryJobId ? getJob.get(entryJobId) : entry.meta?.job;
      const duration = jobDurationHint(entryJob);
      let remaining = duration;
      if (entryJobId && queue.running.has(entry.seq)) {
        const row = getJob.get(entryJobId);
        if (row?.stage === 'transcribe' && Number(row.progress) > 30) {
          const fractionDone = Math.min(0.98, Math.max(0, (Number(row.progress) - 30) / 62));
          remaining = Math.max(duration * 0.02, duration * (1 - fractionDone));
        }
        wallWork.push({ id: entryJobId, work: remaining / speed + 1 });
      } else {
        wallWork.push({ id: entryJobId, work: remaining / speed + 3 });
      }
      audioAheadSec += remaining;
    }
    wallWork.push({ id: jobId, work: ownDuration / speed + 3 });

    // Simulate fair sharing of the pool's workers among active jobs until this
    // job finishes. This handles both "one long file behind shorts" and the
    // opposite case much better than multiplying position by a constant.
    let remaining = wallWork.map((item) => ({ ...item }));
    let elapsed = 0;
    const selfId = jobId;
    let selfFinish = null;
    let guard = 0;
    while (remaining.length > 0 && guard < 500) {
      guard += 1;
      const active = remaining.length;
      const ratePerJob = maxWorkers / active; // workers per job, in wall-seconds
      let nextDt = Number.POSITIVE_INFINITY;
      for (const item of remaining) {
        if (item.work > 0) nextDt = Math.min(nextDt, item.work / ratePerJob);
      }
      if (!Number.isFinite(nextDt)) break;
      elapsed += nextDt;
      const finished = [];
      for (const item of remaining) {
        item.work -= nextDt * ratePerJob;
        if (item.work <= 1e-6) finished.push(item.id);
      }
      remaining = remaining.filter((item) => item.work > 1e-6);
      if (finished.includes(selfId)) {
        selfFinish = elapsed;
        break;
      }
    }
    const etaSec = Math.max(0, selfFinish ?? elapsed + ownDuration / speed);
    return {
      position: ahead.length + 1,
      jobsAhead: ahead.length,
      audioAheadSec,
      etaSec,
      maxWorkers,
      speed,
    };
  }

  function queueMessagePayload(job, language) {
    const user = users.getUser(job.user_id);
    const lang = language ?? user?.language ?? 'ar';
    const estimate = estimateForJob(job.id);
    const estimateText = queueEstimate({
      position: estimate.position,
      durationSec: jobDurationHint(job),
      language: lang,
      etaSec: estimate.etaSec,
      audioAheadSec: estimate.audioAheadSec,
    });
    return {
      estimate,
      text: i18n.t(lang, 'queue.queued', {
        position: estimate.position,
        ahead: estimate.jobsAhead,
        audioAhead: formatDuration(estimate.audioAheadSec, lang),
        estimate: estimateText,
      }),
    };
  }

  function sendQueueMessage(job) {
    const payload = queueMessagePayload(job);
    return {
      text: payload.text,
      position: payload.estimate.position,
      estimate: payload.estimate,
    };
  }

  function startEtaUpdater() {
    if (etaTimer || config.etaUpdateMs <= 0) return;
    etaTimer = setInterval(() => {
      refreshQueuedMessages().catch((error) => logger.debug({ err: error }, 'queue status update failed'));
    }, config.etaUpdateMs);
    etaTimer.unref?.();
  }

  async function refreshQueuedMessages() {
    const rows = db.prepare("SELECT * FROM jobs WHERE status = 'queued' AND message_id IS NOT NULL").all();
    for (const row of rows) {
      const user = users.getUser(row.user_id);
      if (!user) continue;
      const { text } = queueMessagePayload(row, user.language);
      const key = `${row.id}:${text}`;
      if (queueMessageCache.get(row.id) === text) continue;
      queueMessageCache.set(row.id, text);
      try {
        await safeEdit(api, row.chat_id, row.message_id, text, {
          reply_markup: cancelKeyboard(i18n, user.language, row.id),
        });
      } catch (error) {
        logger.debug({ err: error, jobId: row.id }, 'queue status edit failed');
      }
      void key;
    }
  }
  const queueMessageCache = new Map();

  const insertJob = db.prepare(`
    INSERT INTO jobs (
      id, user_id, chat_id, message_id, status, stage, file_unique_id, file_id,
      file_name, mime_type, media_kind, size_bytes, duration_sec, output_format, asr_language,
      progress, priority, created_at, updated_at
    ) VALUES (
      @id, @user_id, @chat_id, @message_id, 'queued', NULL, @file_unique_id, @file_id,
      @file_name, @mime_type, @media_kind, @size_bytes, @duration_sec, @output_format, @asr_language,
      0, @priority, @created_at, @updated_at
    )
  `);
  const getJob = db.prepare('SELECT * FROM jobs WHERE id = ?');
  const activeForUser = db.prepare(`
    SELECT * FROM jobs WHERE user_id = ? AND status IN ('queued', 'processing')
    ORDER BY created_at ASC LIMIT 1
  `);
  const activeByFile = db.prepare(`
    SELECT * FROM jobs WHERE user_id = ? AND file_unique_id = ? AND status IN ('queued', 'processing')
    LIMIT 1
  `);
  const waitingCount = db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'queued'");
  const activePipelineCount = db.prepare(
    "SELECT COUNT(*) AS n FROM jobs WHERE status IN ('queued', 'processing')",
  );
  const setProcessing = db.prepare(`
    UPDATE jobs SET status = 'processing', stage = 'download', progress = 0,
      attempts = attempts + 1, started_at = COALESCE(started_at, ?), updated_at = ?
    WHERE id = ?
  `);
  const setStage = db.prepare('UPDATE jobs SET stage = ?, progress = ?, updated_at = ? WHERE id = ?');
  const setDuration = db.prepare('UPDATE jobs SET duration_sec = ?, updated_at = ? WHERE id = ?');
  const setCancelled = db.prepare(`
    UPDATE jobs SET status = 'cancelled', stage = NULL, updated_at = ?, finished_at = ?
    WHERE id = ? AND status IN ('queued', 'processing')
  `);
  const setFailed = db.prepare(`
    UPDATE jobs SET status = 'failed', error_code = ?, error_detail = ?, updated_at = ?, finished_at = ?
    WHERE id = ?
  `);
  const setQueued = db.prepare(`
    UPDATE jobs SET status = 'queued', stage = NULL, progress = 0, updated_at = ?
    WHERE id = ? AND status = 'processing'
  `);
  const requeueFromShutdown = db.prepare(`
    UPDATE jobs SET status = 'queued', stage = NULL, progress = 0,
      attempts = MAX(attempts - 1, 0), updated_at = ?
    WHERE id = ? AND status = 'processing'
  `);
  const setDone = db.prepare(`
    UPDATE jobs SET status = 'done', stage = 'done', progress = 100, duration_sec = ?,
      model = ?, speed = ?, updated_at = ?, finished_at = ?
    WHERE id = ?
  `);
  const setMessageId = db.prepare('UPDATE jobs SET message_id = ?, updated_at = ? WHERE id = ?');
  const staleProcessing = db.prepare(`
    SELECT * FROM jobs WHERE status = 'processing'
  `);
  const queuedJobs = db.prepare("SELECT * FROM jobs WHERE status = 'queued' ORDER BY created_at ASC");
  const activeJobsList = db.prepare(
    "SELECT * FROM jobs WHERE status IN ('queued', 'processing') ORDER BY created_at ASC LIMIT ?",
  );
  const queuePageStmt = db.prepare(`
    SELECT jobs.*, ${MEDIA_KIND_EXPR} AS effective_kind
    FROM jobs
    WHERE jobs.status IN ('queued', 'processing')
    ORDER BY CASE jobs.status WHEN 'processing' THEN 0 ELSE 1 END, jobs.created_at ASC
    LIMIT ? OFFSET ?
  `);
  const queueSummaryStmt = db.prepare(`
    SELECT COUNT(*) AS total, COALESCE(SUM(COALESCE(duration_sec, 0)), 0) AS seconds
    FROM jobs WHERE status IN ('queued', 'processing')
  `);
  const upsertResult = db.prepare(`
    INSERT INTO results (file_unique_id, user_id, job_id, payload_json, asr_language, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(file_unique_id, user_id) DO UPDATE SET
      job_id = excluded.job_id,
      payload_json = excluded.payload_json,
      asr_language = excluded.asr_language,
      created_at = excluded.created_at,
      expires_at = excluded.expires_at
  `);
  const resultByFile = db.prepare(`
    SELECT * FROM results WHERE file_unique_id = ? AND user_id = ? AND asr_language = ? AND expires_at > ?
  `);
  const resultByJob = db.prepare(`
    SELECT * FROM results WHERE job_id = ? AND user_id = ? AND expires_at > ?
  `);
  const deleteResultByJob = db.prepare('DELETE FROM results WHERE job_id = ?');
  const selectJobSegments = db.prepare(
    'SELECT segment_index, payload_json FROM job_segments WHERE job_id = ? ORDER BY segment_index',
  );
  const upsertJobSegment = db.prepare(`
    INSERT INTO job_segments (job_id, segment_index, payload_json, created_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(job_id, segment_index) DO UPDATE SET
      payload_json = excluded.payload_json,
      created_at = excluded.created_at
  `);
  const deleteJobSegments = db.prepare('DELETE FROM job_segments WHERE job_id = ?');
  const statsToday = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
      AVG(CASE WHEN status = 'done' AND speed IS NOT NULL THEN speed END) AS speed
    FROM jobs WHERE created_at >= ?
  `);
  const allTimeStatsStmt = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
      SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
      SUM(CASE WHEN status IN ('queued', 'processing') THEN 1 ELSE 0 END) AS active,
      COALESCE(SUM(CASE WHEN status = 'done' THEN duration_sec ELSE 0 END), 0) AS done_seconds,
      COALESCE(SUM(CASE WHEN status = 'done' AND speed IS NOT NULL AND speed > 0 THEN duration_sec / speed ELSE 0 END), 0) AS processing_seconds,
      MIN(created_at) AS first_at,
      MAX(CASE WHEN status = 'done' THEN finished_at END) AS last_done_at
    FROM jobs
  `);
  const mediaStatsStmt = db.prepare(`
    SELECT ${MEDIA_KIND_EXPR} AS kind, COUNT(*) AS n, COALESCE(SUM(duration_sec), 0) AS seconds
    FROM jobs WHERE status = 'done'
    GROUP BY kind
  `);
  const failedByCodeStmt = db.prepare(`
    SELECT COALESCE(error_code, 'UNKNOWN') AS code, COUNT(*) AS n
    FROM jobs WHERE status = 'failed'
    GROUP BY code ORDER BY n DESC LIMIT 8
  `);
  const countProcessingStmt = db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'processing'");
  const stageCountsStmt = db.prepare(`
    SELECT COALESCE(stage, 'unknown') AS stage, COUNT(*) AS n
    FROM jobs WHERE status = 'processing' GROUP BY stage
  `);

  function checkQueueCapacity() {
    if (activePipelineCount.get().n >= config.maxQueue) {
      throw new AppError('QUEUE_FULL', 'The job queue is full', { userKey: 'errors.queueFull' });
    }
  }

  function enqueue({ user, chatId, messageId, media: descriptor, outputFormat, asrLanguage = null }) {
    checkQueueCapacity();
    const active = activeForUser.get(user.id);
    if (active) {
      throw new AppError('ALREADY_ACTIVE', 'The user already has an active job', {
        userKey: 'queue.alreadyActive',
        meta: { jobId: active.id },
      });
    }
    if (descriptor.fileUniqueId) {
      const duplicate = activeByFile.get(user.id, descriptor.fileUniqueId);
      if (duplicate) {
        throw new AppError('DUPLICATE_JOB', 'The same file is already being processed', {
          userKey: 'queue.duplicate',
          meta: { jobId: duplicate.id },
        });
      }
    }

    const id = randomUUID();
    const now = nowIso();
    const isAdmin = users.isAdmin(user.id);
    insertJob.run({
      id,
      user_id: user.id,
      chat_id: chatId,
      message_id: messageId ?? null,
      file_unique_id: descriptor.fileUniqueId,
      file_id: descriptor.fileId,
      file_name: descriptor.fileName,
      mime_type: descriptor.mimeType,
      media_kind: descriptor.kind ?? 'other',
      size_bytes: descriptor.size,
      duration_sec: descriptor.duration || null,
      output_format: outputFormat,
      asr_language: asrLanguage,
      priority: isAdmin ? -100 : 0,
      created_at: now,
      updated_at: now,
    });

    const job = getJob.get(id);
    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      queue
        .add(() => processJob(id), {
          jobId: id,
          priority: job.priority,
          durationSec: jobDurationHint(job),
        })
        .catch((error) => logger.error({ err: error, jobId: id }, 'queued job task failed'));
    };

    return { job, position: queue.positionOf(id), start };
  }

  function findCachedResult(fileUniqueId, userId, asrLanguage) {
    if (!fileUniqueId || !asrLanguage) return null;
    const row = resultByFile.get(fileUniqueId, userId, asrLanguage, nowIso());
    if (!row) return null;
    try {
      return { row, payload: JSON.parse(row.payload_json) };
    } catch {
      return null;
    }
  }

  function findResultForJob(jobId, userId) {
    const row = resultByJob.get(jobId, userId, nowIso());
    if (!row) return null;
    try {
      return { row, payload: JSON.parse(row.payload_json) };
    } catch {
      return null;
    }
  }

  function markMessage(jobId, messageId) {
    setMessageId.run(messageId, nowIso(), jobId);
    const job = getJob.get(jobId);
    if (job) job.message_id = messageId;
  }

  async function sendSubscriptionRequired(job, user, check) {
    const language = user.language ?? 'ar';
    const bodyKey = check.requiredMissing?.length ? 'subscription.bodyRequired' : 'subscription.bodyOptional';
    const text = [
      i18n.t(language, 'subscription.title'),
      '',
      i18n.t(language, bodyKey),
      '',
      ...(check.channels ?? []).map((channel) => `• ${escapeHtml(channel.title || channel.chatId)}`),
    ].join('\n');
    await api
      .sendMessage(job.chat_id, text, {
        parse_mode: 'HTML',
        reply_markup: subscriptionKeyboard(i18n, language, check),
        disable_web_page_preview: true,
      })
      .catch((error) => logger.warn({ err: error, jobId: job.id }, 'failed to send subscription prompt'));
  }

  async function failJob(job, user, error) {
    const errorId = createErrorId();
    const language = user?.language ?? 'ar';
    const appError = error instanceof AppError ? error : new AppError('UNKNOWN', error?.message ?? 'unknown', { cause: error });
    const userKey = appError.userKey?.startsWith('queue.') ? appError.userKey : `errors.${appError.code}`;
    let text;
    if (appError.code === 'DURATION_TOO_LONG') {
      text = i18n.t(language, 'media.durationTooLong', { maxMinutes: settings.get('max_duration_min') });
    } else if (appError.code === 'FILE_TOO_LARGE') {
      text = i18n.t(language, 'media.tooLarge', { maxMb: settings.get('max_file_mb') });
    } else if (appError.code === 'QUOTA_INSUFFICIENT') {
      text = i18n.t(language, 'quota.insufficient', {
        duration: formatDuration(appError.meta?.durationSec ?? 0, language),
        remaining: formatDuration(appError.meta?.remainingSec ?? 0, language),
      });
    } else if (appError.code === 'NOT_SUBSCRIBED') {
      text = i18n.t(language, 'errors.notSubscribed');
    } else if (appError.code === 'MODEL_MISSING') {
      text = i18n.t(language, 'errors.modelMissing');
    } else if (['INVALID_MEDIA', 'NO_AUDIO', 'UNSAFE_FILE', 'PROBE_FAILED', 'INVALID_DURATION'].includes(appError.code)) {
      text = i18n.t(language, appError.code === 'NO_AUDIO' ? 'errors.noAudio' : 'errors.invalidMedia');
    } else if (appError.code === 'CANCELLED' || appError.code === 'ASR_CANCELLED' || appError.code === 'JOB_CANCELLED') {
      text = i18n.t(language, 'queue.cancelled');
    } else {
      text = i18n.t(language, 'errors.generic', { errorId });
      if (!appError.userKey || appError.userKey === 'errors.processingFailed') {
        text = `${i18n.t(language, 'errors.processingFailed')}\n\n${i18n.t(language, 'errors.generic', { errorId })}`;
      }
    }

    setFailed.run(appError.code, `${appError.message}`.slice(0, 2000), nowIso(), nowIso(), job.id);
    logger.error(
      {
        errorId,
        jobId: job.id,
        userId: job.user_id,
        code: appError.code,
        err: appError,
        meta: appError.meta,
      },
      'job failed',
    );
    try {
      await safeEdit(api, job.chat_id, job.message_id, text, { reply_markup: undefined });
      if (!job.message_id) await api.sendMessage(job.chat_id, text, { parse_mode: 'HTML' });
    } catch {
      await api.sendMessage(job.chat_id, text, { parse_mode: 'HTML' }).catch(() => {});
    }

    const internalCodes = [
      'MODEL_MISSING',
      'MODEL_LOAD_FAILED',
      'ASR_OUT_OF_MEMORY',
      'ASR_WORKER_CRASH',
      'ASR_WORKER_EXIT',
      'ASR_FAILED',
      'ASR_BACKEND_ERROR',
      'ASR_VERSION_MISMATCH',
      'ASR_ABI_ERROR',
      'UNKNOWN',
      'INTERNAL',
    ];
    if (internalCodes.includes(appError.code)) {
      await adminNotifier
        .sendToAdmins(appError.code === 'MODEL_MISSING' ? 'adminAlerts.modelMissing' : 'adminAlerts.jobFailed', {
          path: usesAccurateModel(job.duration_sec ?? jobDurationHint(job))
            ? config.asrAccurateModelPath
            : config.asrModelPath,
          jobId: job.id,
          userId: job.user_id,
          error: `${appError.code}: ${appError.message}`.slice(0, 500),
        })
        .catch(() => {});
    }
    return errorId;
  }

  async function retryTelegram(operation, label) {
    const maxAttempts = Math.max(1, config.deliveryMaxAttempts ?? 4);
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await operation();
      } catch (error) {
        lastError = error;
        if (isTelegramBlockedError(error)) throw error;
        const info = getTelegramErrorInfo(error);
        const retryable = info.code === 429 || info.code >= 500 || info.code === 0;
        if (!retryable || attempt >= maxAttempts) throw error;
        const delayMs = info.retryAfter > 0
          ? Math.min(60_000, info.retryAfter * 1000)
          : Math.min(10_000, 500 * 2 ** (attempt - 1));
        logger.warn({ err: error, label, attempt, delayMs }, 'Telegram call failed; retrying');
        await sleep(delayMs);
      }
    }
    throw lastError;
  }

  async function deliver(job, user, payload, { cached = false } = {}) {
    const language = user?.language ?? 'ar';
    const format = job.output_format || 'text';
    const summary = i18n.t(language, 'result.done') +
      '\n\n' +
      i18n.t(language, 'result.summary', {
        duration: formatDuration(payload.duration_sec, language),
        words: payload.words?.length ?? 0,
        speed: Number(
          payload.duration_sec > 0 && payload.processing_sec ? payload.duration_sec / payload.processing_sec : 0,
        ).toFixed(1),
        model: payload.model,
      });

    const keyboard = resultFormatKeyboard(i18n, language, job.id, format);
    const doneText = `${summary}\n\n${i18n.t(language, 'result.moreFormats')}`;
    try {
      await retryTelegram(
        () => safeEdit(api, job.chat_id, job.message_id, doneText, { reply_markup: keyboard }),
        'result-summary-edit',
      );
      if (!job.message_id) {
        await retryTelegram(
          () => api.sendMessage(job.chat_id, doneText, { parse_mode: 'HTML', reply_markup: keyboard }),
          'result-summary-send',
        );
      }
    } catch (error) {
      if (isTelegramBlockedError(error)) throw error;
      await retryTelegram(
        () => api.sendMessage(job.chat_id, doneText, { parse_mode: 'HTML', reply_markup: keyboard }),
        'result-summary-fallback',
      ).catch((fallbackError) => logger.warn({ err: fallbackError, jobId: job.id }, 'failed to send result summary'));
    }

    if (format === 'text') {
      if (!payload.text?.trim()) {
        await retryTelegram(
          () => api.sendMessage(job.chat_id, i18n.t(language, 'result.empty'), { parse_mode: 'HTML' }),
          'result-empty',
        );
        return;
      }
      const chunks = formatter.buildTextChunks(payload, language);
      for (const chunk of chunks) {
        await retryTelegram(
          () =>
            api.sendMessage(job.chat_id, chunk, {
              parse_mode: 'HTML',
              disable_web_page_preview: true,
            }),
          'result-chunk',
        );
        await sleep(50);
      }
    } else {
      const document = formatter.buildDocument(format, payload);
      await retryTelegram(
        () =>
          api.sendDocument(
            job.chat_id,
            new InputFile(Buffer.from(document.content, 'utf8'), document.filename),
            {
              caption: i18n.t(language, 'result.fileReady'),
              reply_markup: keyboard,
            },
          ),
        'result-document',
      );
    }
    if (payload.truncated) {
      await retryTelegram(
        () => api.sendMessage(job.chat_id, i18n.t(language, 'result.truncatedNote'), { parse_mode: 'HTML' }),
        'result-truncated',
      ).catch(() => {});
    }
    if (cached) logger.debug({ jobId: job.id }, 'delivered cached result');
  }

  async function sendCachedResult({ chatId, messageId, user, cached, sourceJob }) {
    const job = {
      id: cached.payload.job_id ?? sourceJob.id,
      chat_id: chatId,
      message_id: messageId ?? null,
      user_id: user.id,
      output_format: user.output_format ?? 'text',
      file_name: cached.payload.file_name,
    };
    try {
      await deliver(job, user, cached.payload, { cached: true });
    } catch (error) {
      if (isTelegramBlockedError(error)) users.setBlocked(user.id, true);
      throw error;
    }
    audit.record(user.id, 'cache_hit', String(job.id), { fileUniqueId: cached.row.file_unique_id });
  }

  async function processJob(jobId) {
    const job = getJob.get(jobId);
    if (!job) return;
    if (job.status === 'cancelled' || job.cancel_requested) {
      setCancelled.run(nowIso(), nowIso(), job.id);
      return;
    }
    if (job.status !== 'queued') return;

    const user = users.getUser(job.user_id);
    if (!user) {
      setFailed.run('USER_MISSING', 'user row missing', nowIso(), nowIso(), job.id);
      return;
    }
    if (user.is_banned) {
      setFailed.run('USER_BANNED', 'user banned before processing', nowIso(), nowIso(), job.id);
      return;
    }
    if (user.blocked) {
      setFailed.run('USER_BLOCKED', 'user blocked the bot before processing', nowIso(), nowIso(), job.id);
      return;
    }

    const controller = new AbortController();
    controllers.set(job.id, controller);
    const language = user.language ?? 'ar';
    const asrLanguage = job.asr_language || user.asr_language || settings.get('asr_language');
    const reporter = new ProgressReporter({
      api,
      job,
      i18n,
      language,
      logger,
      cancelKeyboardMarkup: cancelKeyboard(i18n, language, job.id),
    });
    progressReporters.set(job.id, reporter);
    const jobDir = path.join(config.tmpDir, job.id);
    setProcessing.run(nowIso(), nowIso(), job.id);

    let resultStored = false;
    let keepCheckpoints = false;
    try {
      await reporter.update(1, 'Download', {}, { force: true });

      const prepared = await runPrepare(async () => {
        if (controller.signal.aborted || job.cancel_requested) {
          throw new AppError('JOB_CANCELLED', 'Job cancelled', { userKey: 'errors.cancelled' });
        }
        let subscribed = false;
        const privileged = user.is_vip || users.isAdmin(user.id);
        if (!privileged && quota.freeAttemptsExhausted(user)) {
          const check = await subscription.check(user.id, { force: true });
          if (!check.ok) {
            throw new AppError('NOT_SUBSCRIBED', 'Subscription check failed at job start', {
              userKey: 'errors.notSubscribed',
              meta: { check },
            });
          }
          subscribed = true;
        }

        await ensureDir(jobDir);
        const maxBytes = settings.get('max_file_mb') * MEGABYTE;
        const downloaded = await downloader.downloadFile(job.file_id, jobDir, {
          maxBytes,
          signal: controller.signal,
          fallbackName: job.file_name || 'media',
        });
        await reporter.update(10, 'Download', {});
        setStage.run('probe', 10, nowIso(), job.id);

        const maxDurationSec = settings.get('max_duration_min') * 60;
        const probe = await media.probe(downloaded.path, { maxDurationSec });
        const duration = probe.durationSec;
        setDuration.run(duration, nowIso(), job.id);

        if (!privileged) {
          const quotaCheck = quota.check(user, duration, { subscribed });
          if (!quotaCheck.ok) {
            throw new AppError('QUOTA_INSUFFICIENT', 'Daily quota is insufficient for this file', {
              meta: {
                durationSec: duration,
                remainingSec: quotaCheck.remainingSec,
                usedSec: quotaCheck.usage.seconds,
                limitSec: quotaCheck.limitSec,
              },
            });
          }
        }

        await reporter.update(15, 'Convert', {}, { force: true });
        setStage.run('convert', 15, nowIso(), job.id);
        const conversion = await media.convertToSegments(downloaded.path, path.join(jobDir, 'wav'), {
          segmentSeconds: config.segmentSeconds,
          signal: controller.signal,
          durationSec: duration,
          onProgress: (percent) => {
            reporter.update(15 + percent * 0.15, 'Convert', {}).catch(() => {});
            setStage.run('convert', Math.round(15 + percent * 0.15), nowIso(), job.id);
          },
        });
        // The source media is no longer needed once WAV segments exist; drop
        // it early so many queued jobs do not accumulate large temp files.
        await fsp.rm(downloaded.path, { force: true }).catch(() => {});
        return { durationSec: duration, conversion, isPrivileged: privileged };
      }, { jobId: job.id, priority: job.priority, durationSec: jobDurationHint(job) });

      const { durationSec, conversion, isPrivileged } = prepared;
      const accurate = usesAccurateModel(durationSec);
      const transcribeStartedAt = Date.now();
      const poolSpeed = modelStatsFor(accurate)?.speed ?? (accurate ? 2.5 : 6);
      await reporter.update(30, 'Transcribe', { segment: 1, total: conversion.segments.length }, { force: true });

      const resumeResults = {};
      for (const row of selectJobSegments.all(job.id)) {
        try {
          const parsed = JSON.parse(row.payload_json);
          if (parsed?.result) resumeResults[row.segment_index] = parsed;
        } catch {
          // Ignore corrupt checkpoints and recompute that segment.
        }
      }

      const result = await transcriber.transcribeSegments(conversion.segments, {
        signal: controller.signal,
        accurate,
        language: asrLanguage,
        priority: job.priority ?? 0,
        resumeResults,
        onSegmentResult: ({ segmentIndex, message }) => {
          upsertJobSegment.run(job.id, segmentIndex, JSON.stringify(message), nowIso());
        },
        onProgress: ({ segmentIndex, segmentCount, percent }) => {
          const overall = 30 + (percent / 100) * 62;
          const completed = Math.max(0, Math.min(segmentCount, Number(segmentIndex) || 0));
          const elapsed = (Date.now() - transcribeStartedAt) / 1000;
          let etaText;
          if (percent > 0) {
            const remaining = Math.max(0, (elapsed * (100 - percent)) / Math.max(1, percent));
            if (remaining >= 2) etaText = formatDuration(remaining, language);
          }
          reporter.update(overall, 'Transcribe', {
            segment: Math.min(segmentCount, Math.max(1, completed)),
            total: segmentCount,
            ...(etaText ? { eta: etaText } : {}),
          }).catch(() => {});
          setStage.run('transcribe', Math.round(overall), nowIso(), job.id);
        },
      });
      void poolSpeed;

      if (controller.signal.aborted) {
        throw new AppError('JOB_CANCELLED', 'Job cancelled', { userKey: 'errors.cancelled' });
      }

      await reporter.update(96, 'Send', {}, { force: true });
      setStage.run('send', 96, nowIso(), job.id);
      const payload = formatter.payloadFromJob(
        { ...job, duration_sec: durationSec },
        { ...result, durationSec, language: result.language ?? asrLanguage },
      );
      payload.processing_sec = result.processingSec;
      payload.truncated = result.truncated;

      if (job.file_unique_id) {
        const expiresAt = new Date(
          Date.now() + config.resultCacheHours * 60 * 60 * 1000,
        ).toISOString();
        upsertResult.run(
          job.file_unique_id,
          user.id,
          job.id,
          JSON.stringify(payload),
          asrLanguage,
          nowIso(),
          expiresAt,
        );
      }
      resultStored = true;
      queueMessageCache.delete(job.id);

      await deliver(job, user, payload);

      setDone.run(
        durationSec,
        result.model,
        Number(result.speed.toFixed(2)),
        nowIso(),
        nowIso(),
        job.id,
      );
      if (!isPrivileged) {
        quota.addUsage(user.id, durationSec);
        users.addFreeUsed(user.id, 1);
      } else {
        quota.addUsage(user.id, durationSec);
      }
    } catch (error) {
      if (
        shuttingDown &&
        !job.cancel_requested &&
        (controller.signal.aborted ||
          error?.code === 'JOB_CANCELLED' ||
          error?.code === 'ASR_CANCELLED' ||
          error?.name === 'AbortError')
      ) {
        // Interrupted by deploy/shutdown: keep completed segment checkpoints so
        // the next process resumes instead of cancelling or restarting.
        keepCheckpoints = true;
        requeueFromShutdown.run(nowIso(), job.id);
        logger.info({ jobId: job.id }, 'job requeued for graceful shutdown');
      } else if (job.cancel_requested || controller.signal.aborted || error?.code === 'JOB_CANCELLED' || error?.name === 'AbortError') {
        setCancelled.run(nowIso(), nowIso(), job.id);
        const languageNow = user.language ?? 'ar';
        await safeEdit(api, job.chat_id, job.message_id, i18n.t(languageNow, 'queue.cancelled'), {
          reply_markup: undefined,
        }).catch(() => {});
      } else if (error instanceof AppError && error.code === 'NOT_SUBSCRIBED' && error.meta?.check) {
        setFailed.run(error.code, error.message, nowIso(), nowIso(), job.id);
        const check = error.meta.check;
        if (check.noChannels) {
          await safeEdit(api, job.chat_id, job.message_id, i18n.t(language, 'subscription.noChannelsBlocked'), {
            reply_markup: undefined,
          }).catch(() => {});
        } else if (check.unavailable && !check.failOpen) {
          await safeEdit(api, job.chat_id, job.message_id, i18n.t(language, 'subscription.unavailable'), {
            reply_markup: undefined,
          }).catch(() => {});
        } else {
          await safeEdit(api, job.chat_id, job.message_id, i18n.t(language, 'errors.notSubscribed'), {
            reply_markup: undefined,
          }).catch(() => {});
          await sendSubscriptionRequired(job, user, check);
        }
      } else if (isTelegramBlockedError(error)) {
        users.setBlocked(job.user_id, true);
        setFailed.run('USER_BLOCKED', 'bot was blocked by the user', nowIso(), nowIso(), job.id);
        logger.warn(
          { jobId: job.id, userId: job.user_id },
          'job delivery failed because the user blocked the bot',
        );
      } else {
        if (!resultStored) deleteResultByJob.run(job.id);
        if (error?.code === 'ASR_OUT_OF_MEMORY') {
          await adminNotifier.sendToAdmins('adminAlerts.workerOom').catch(() => {});
        }
        await failJob(job, user, error);
      }
    } finally {
      controllers.delete(job.id);
      progressReporters.delete(job.id);
      queueMessageCache.delete(job.id);
      if (!keepCheckpoints) {
        try {
          deleteJobSegments.run(job.id);
        } catch (error) {
          logger.debug({ err: error, jobId: job.id }, 'failed to clear segment checkpoints');
        }
      }
      await removeDir(jobDir).catch((error) =>
        logger.warn({ err: error, jobId: job.id }, 'failed to remove job directory'),
      );
    }
  }

  async function cancel(jobId, userId, { isAdmin = false } = {}) {
    const job = getJob.get(jobId);
    if (!job) return { ok: false, reason: 'not_found' };
    if (!isAdmin && Number(job.user_id) !== Number(userId)) return { ok: false, reason: 'not_owner' };
    if (['done', 'failed', 'cancelled'].includes(job.status)) return { ok: false, reason: 'finished' };
    db.prepare('UPDATE jobs SET cancel_requested = 1, updated_at = ? WHERE id = ?').run(nowIso(), jobId);
    controllers.get(jobId)?.abort();
    if (job.status === 'queued') {
      setCancelled.run(nowIso(), nowIso(), jobId);
    }
    return { ok: true, job };
  }

  async function recover() {
    // This process is the only queue owner. Every row left in "processing"
    // belongs to a previous (crashed or stopped) process and is orphaned; the
    // attempts counter prevents an endless crash/restart loop.
    const stale = staleProcessing.all();
    for (const job of stale) {
      if (job.attempts >= 3) {
        setFailed.run('STALE_JOB', 'job was stuck in processing', nowIso(), nowIso(), job.id);
        const user = users.getUser(job.user_id);
        if (user) {
          const text = i18n.t(user.language ?? 'ar', 'errors.staleJob');
          await api.sendMessage(job.chat_id, text, { parse_mode: 'HTML' }).catch(() => {});
        }
      } else {
        setQueued.run(nowIso(), job.id);
        logger.info({ jobId: job.id, attempts: job.attempts }, 'requeued stale job');
      }
    }

    const queued = queuedJobs.all();
    for (const job of queued) {
      queue
        .add(() => processJob(job.id), {
          jobId: job.id,
          priority: job.priority,
          durationSec: jobDurationHint(job),
        })
        .catch((error) => {
          logger.error({ err: error, jobId: job.id }, 'recovery task failed');
        });
    }
    startEtaUpdater();
    logger.info(
      { recovered: queued.length, stale: stale.length, concurrency: queue.concurrency },
      'job queue recovered',
    );
  }

  function pause() {
    queue.pause();
  }

  async function drain(timeoutMs = config.jobDrainMs ?? 12_000) {
    shuttingDown = true;
    if (etaTimer) {
      clearInterval(etaTimer);
      etaTimer = null;
    }
    queue.pause();
    const deadline = Date.now() + timeoutMs;
    // Waiting jobs are already persisted as `queued`; only running jobs need
    // time to finish. The rest will be picked up by the next process.
    while (queue.pending > 0 && Date.now() < deadline) {
      await sleep(200);
    }
    if (queue.pending > 0) {
      for (const controller of controllers.values()) controller.abort();
      await sleep(500);
      const processing = db.prepare("SELECT id FROM jobs WHERE status = 'processing'").all();
      for (const row of processing) requeueFromShutdown.run(nowIso(), row.id);
      logger.warn(
        { remaining: queue.pending + queue.size },
        'running jobs requeued during shutdown',
      );
    }
  }

  function stats() {
    const since = startOfLocalDayIso(new Date(), config.timezone);
    const row = statsToday.get(since) ?? {};
    const active = db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'processing'").get().n;
    return {
      jobs: row.total ?? 0,
      done: row.done ?? 0,
      failed: row.failed ?? 0,
      speed: row.speed ? Number(row.speed).toFixed(1) : '0',
      queue: queue.size,
      active,
      waiting: waitingCount.get().n,
      running: queue.pending,
      concurrency: queue.concurrency,
      prepareConcurrency,
      pools: transcriberStats().pools ?? [],
      profile: {
        detected: profile.detected,
        tuning: profile.tuning,
      },
    };
  }

  async function sendFormat({ jobId, userId, chatId, format, language = 'ar' }) {
    const found = findResultForJob(jobId, userId);
    if (!found) return false;
    const payload = found.payload;
    if (format === 'text') {
      if (!payload.text?.trim()) {
        await api.sendMessage(chatId, i18n.t(language, 'result.empty'), { parse_mode: 'HTML' });
        return true;
      }
      const chunks = formatter.buildTextChunks(payload, language);
      for (const chunk of chunks) {
        await api.sendMessage(chatId, chunk, { parse_mode: 'HTML', disable_web_page_preview: true });
        await sleep(50);
      }
    } else {
      const document = formatter.buildDocument(format, payload);
      await api.sendDocument(chatId, new InputFile(Buffer.from(document.content, 'utf8'), document.filename));
    }
    return true;
  }

  function get(jobId) {
    return getJob.get(jobId);
  }

  function findActiveForUser(userId) {
    return activeForUser.get(userId) ?? null;
  }

  function listActive(limit = 10) {
    return activeJobsList.all(Math.max(1, Math.min(50, Number(limit) || 10)));
  }

  function globalStats(now = new Date()) {    const all = allTimeStatsStmt.get() ?? {};
    const total = Number(all.total) || 0;
    const done = Number(all.done) || 0;
    const failed = Number(all.failed) || 0;
    const cancelled = Number(all.cancelled) || 0;
    const active = Number(all.active) || 0;
    const processing = Number(countProcessingStmt.get()?.n) || 0;
    const queued = Math.max(0, active - processing);
    const doneSeconds = Number(all.done_seconds) || 0;
    const processingSeconds = Number(all.processing_seconds) || 0;
    const media = { voice: 0, audio: 0, video: 0, video_note: 0, document: 0, other: 0 };
    const mediaMinutes = { voice: 0, audio: 0, video: 0, video_note: 0, document: 0, other: 0 };
    for (const row of mediaStatsStmt.all()) {
      const kind = Object.prototype.hasOwnProperty.call(media, row.kind) ? row.kind : 'other';
      media[kind] += Number(row.n) || 0;
      mediaMinutes[kind] = (Number(row.seconds) || 0) / 60;
    }
    const since = startOfLocalDayIso(now, config.timezone);
    const todayRow = statsToday.get(since) ?? {};
    const todayDone = Number(todayRow.done) || 0;
    const todayTotal = Number(todayRow.total) || 0;
    const todayFailed = Number(todayRow.failed) || 0;
    return {
      total,
      done,
      failed,
      cancelled,
      active,
      processing,
      queued,
      doneSeconds,
      doneMinutes: doneSeconds / 60,
      processingSeconds,
      averageSpeed: processingSeconds > 0 ? doneSeconds / processingSeconds : 0,
      media,
      mediaMinutes,
      errors: failedByCodeStmt.all().map((row) => ({ code: row.code, count: Number(row.n) || 0 })),
      firstAt: all.first_at ?? null,
      lastDoneAt: all.last_done_at ?? null,
      today: {
        total: todayTotal,
        done: todayDone,
        failed: todayFailed,
        cancelled: Math.max(0, todayTotal - todayDone - todayFailed),
      },
    };
  }

  function stageCounts() {
    const counts = { download: 0, convert: 0, transcribe: 0, send: 0, other: 0 };
    for (const row of stageCountsStmt.all()) {
      const key = Object.prototype.hasOwnProperty.call(counts, row.stage) ? row.stage : 'other';
      counts[key] += Number(row.n) || 0;
    }
    return counts;
  }

  function listQueuePage(limit = 6, offset = 0) {
    const safeLimit = Math.max(1, Math.min(20, Number(limit) || 6));
    const safeOffset = Math.max(0, Number(offset) || 0);
    return queuePageStmt.all(safeLimit, safeOffset);
  }

  function queueSummary() {
    const row = queueSummaryStmt.get() ?? { total: 0, seconds: 0 };
    return {
      total: Number(row.total) || 0,
      seconds: Number(row.seconds) || 0,
    };
  }

  function activeCount() {
    return queue.size + queue.pending;
  }

  return {
    enqueue,
    cancel,
    recover,
    findCachedResult,
    findResultForJob,
    sendCachedResult,
    sendFormat,
    deliver,
    markMessage,
    pause,
    drain,
    stats,
    get,
    findActiveForUser,
    listActive,
    globalStats,
    stageCounts,
    listQueuePage,
    queueSummary,
    activeCount,
    queue,
    sendQueueMessage,
    estimateForJob,
    refreshQueuedMessages,
    _processJob: processJob,
  };
}
