import path from 'node:path';
import { randomUUID } from 'node:crypto';
import PQueue from 'p-queue';
import { InputFile } from 'grammy';
import { AppError, createErrorId, isTelegramBlockedError } from '../utils/errors.mjs';
import { ensureDir, removeDir } from '../utils/paths.mjs';
import { escapeHtml, formatDuration } from '../utils/text.mjs';
import { nowIso, sleep, startOfLocalDayIso } from '../utils/time.mjs';
import { buildProgressText, safeEdit } from '../bot/helpers.mjs';
import { cancelKeyboard, resultFormatKeyboard, subscriptionKeyboard } from '../bot/keyboards/index.mjs';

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
  const queue = new PQueue({ concurrency: config.queueConcurrency });
  const controllers = new Map();
  const progressReporters = new Map();

  const insertJob = db.prepare(`
    INSERT INTO jobs (
      id, user_id, chat_id, message_id, status, stage, file_unique_id, file_id,
      file_name, mime_type, size_bytes, duration_sec, output_format, asr_language,
      progress, priority, created_at, updated_at
    ) VALUES (
      @id, @user_id, @chat_id, @message_id, 'queued', NULL, @file_unique_id, @file_id,
      @file_name, @mime_type, @size_bytes, @duration_sec, @output_format, @asr_language,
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
  const setProcessing = db.prepare(`
    UPDATE jobs SET status = 'processing', stage = 'download', progress = 0,
      attempts = attempts + 1, started_at = COALESCE(started_at, ?), updated_at = ?
    WHERE id = ?
  `);
  const setStage = db.prepare('UPDATE jobs SET stage = ?, progress = ?, updated_at = ? WHERE id = ?');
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
  const statsToday = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
      AVG(CASE WHEN status = 'done' AND speed IS NOT NULL THEN speed END) AS speed
    FROM jobs WHERE created_at >= ?
  `);

  function checkQueueCapacity() {
    if (queue.size >= config.maxQueue) {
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
        .add(() => processJob(id), { priority: job.priority })
        .catch((error) => logger.error({ err: error, jobId: id }, 'queued job task failed'));
    };

    return { job, position: queue.size + queue.pending, start };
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
          path: settings.get('accurate_mode') ? config.asrAccurateModelPath : config.asrModelPath,
          jobId: job.id,
          userId: job.user_id,
          error: `${appError.code}: ${appError.message}`.slice(0, 500),
        })
        .catch(() => {});
    }
    return errorId;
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
      await safeEdit(api, job.chat_id, job.message_id, doneText, { reply_markup: keyboard });
      if (!job.message_id) {
        await api.sendMessage(job.chat_id, doneText, { parse_mode: 'HTML', reply_markup: keyboard });
      }
    } catch {
      await api
        .sendMessage(job.chat_id, doneText, { parse_mode: 'HTML', reply_markup: keyboard })
        .catch((error) => logger.warn({ err: error, jobId: job.id }, 'failed to send result summary'));
    }

    if (format === 'text') {
      if (!payload.text?.trim()) {
        await api.sendMessage(job.chat_id, i18n.t(language, 'result.empty'), { parse_mode: 'HTML' });
        return;
      }
      const chunks = formatter.buildTextChunks(payload, language);
      for (const chunk of chunks) {
        await api.sendMessage(job.chat_id, chunk, {
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        });
        await sleep(50);
      }
    } else {
      const document = formatter.buildDocument(format, payload);
      await api.sendDocument(
        job.chat_id,
        new InputFile(Buffer.from(document.content, 'utf8'), document.filename),
        {
          caption: i18n.t(language, 'result.fileReady'),
          reply_markup: keyboard,
        },
      );
    }
    if (payload.truncated) {
      await api
        .sendMessage(job.chat_id, i18n.t(language, 'result.truncatedNote'), { parse_mode: 'HTML' })
        .catch(() => {});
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

    try {
      await reporter.update(1, 'Download', {}, { force: true });

      let subscribed = false;
      const isPrivileged = user.is_vip || users.isAdmin(user.id);
      if (!isPrivileged && quota.freeAttemptsExhausted(user)) {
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
      const durationSec = probe.durationSec;

      if (!isPrivileged) {
        const quotaCheck = quota.check(user, durationSec, { subscribed });
        if (!quotaCheck.ok) {
          throw new AppError('QUOTA_INSUFFICIENT', 'Daily quota is insufficient for this file', {
            meta: {
              durationSec,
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
        durationSec,
        onProgress: (percent) => {
          reporter.update(15 + percent * 0.15, 'Convert', {}).catch(() => {});
          setStage.run('convert', Math.round(15 + percent * 0.15), nowIso(), job.id);
        },
      });

      await reporter.update(30, 'Transcribe', { segment: 1, total: conversion.segments.length }, { force: true });

      const result = await transcriber.transcribeSegments(conversion.segments, {
        signal: controller.signal,
        accurate: Boolean(settings.get('accurate_mode')),
        language: asrLanguage,
        onProgress: ({ segmentIndex, segmentCount, percent }) => {
          const overall = 30 + (percent / 100) * 62;
          reporter.update(overall, 'Transcribe', {
            segment: Math.min(segmentCount, segmentIndex + 1),
            total: segmentCount,
          }).catch(() => {});
          setStage.run('transcribe', Math.round(overall), nowIso(), job.id);
        },
      });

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
      if (job.cancel_requested || controller.signal.aborted || error?.code === 'JOB_CANCELLED' || error?.name === 'AbortError') {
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
        deleteResultByJob.run(job.id);
        if (error?.code === 'ASR_OUT_OF_MEMORY') {
          await adminNotifier.sendToAdmins('adminAlerts.workerOom').catch(() => {});
        }
        await failJob(job, user, error);
      }
    } finally {
      controllers.delete(job.id);
      progressReporters.delete(job.id);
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
      queue.add(() => processJob(job.id), { priority: job.priority }).catch((error) => {
        logger.error({ err: error, jobId: job.id }, 'recovery task failed');
      });
    }
    logger.info({ recovered: queued.length, stale: stale.length }, 'job queue recovered');
  }

  function pause() {
    queue.pause();
  }

  async function drain(timeoutMs = 12_000) {
    queue.pause();
    const deadline = Date.now() + timeoutMs;
    while ((queue.pending > 0 || queue.size > 0) && Date.now() < deadline) {
      await sleep(200);
    }
    if (queue.pending > 0 || queue.size > 0) {
      for (const controller of controllers.values()) controller.abort();
      await sleep(500);
      const processing = db.prepare("SELECT id FROM jobs WHERE status = 'processing'").all();
      for (const row of processing) setQueued.run(nowIso(), row.id);
      logger.warn({ remaining: queue.pending + queue.size }, 'jobs requeued during shutdown');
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
    activeCount,
    queue,
    _processJob: processJob,
  };
}
