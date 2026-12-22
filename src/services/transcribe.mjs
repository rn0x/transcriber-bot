import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { AppError } from '../utils/errors.mjs';
import { hasMemoryHeadroom } from './system-profile.mjs';

const WORKER_URL = new URL('../workers/asr.worker.mjs', import.meta.url);

function mapWorkerError(errorInfo) {
  const code = String(errorInfo?.code ?? 'Error');
  const message = String(errorInfo?.message ?? 'ASR failed');
  const mapping = {
    ModelFileNotFound: ['MODEL_MISSING', 'errors.modelMissing'],
    ModelLoadError: ['MODEL_LOAD_FAILED', 'errors.processingFailed'],
    OutOfMemory: ['ASR_OUT_OF_MEMORY', 'errors.processingFailed'],
    BackendError: ['ASR_BACKEND_ERROR', 'errors.processingFailed'],
    VersionMismatch: ['ASR_VERSION_MISMATCH', 'errors.processingFailed'],
    AbiError: ['ASR_ABI_ERROR', 'errors.processingFailed'],
    InputTooShort: ['ASR_INPUT_TOO_SHORT', 'errors.invalidMedia'],
    InputTooLong: ['ASR_INPUT_TOO_LONG', 'errors.processingFailed'],
    UnsupportedRequest: ['ASR_UNSUPPORTED', 'errors.processingFailed'],
    NotImplementedByModel: ['ASR_UNSUPPORTED', 'errors.processingFailed'],
    UnsupportedRole: ['ASR_UNSUPPORTED', 'errors.processingFailed'],
  };
  const [appCode, userKey] = mapping[code] ?? ['ASR_FAILED', 'errors.transcriptionFailed'];
  return new AppError(appCode, `${code}: ${message}`, {
    userKey,
    meta: { workerError: code, status: errorInfo?.status ?? 0 },
  });
}

const FATAL_WORKER_CODES = new Set([
  'ASR_WORKER_CRASH',
  'ASR_WORKER_EXIT',
  'ASR_TIMEOUT',
  'ASR_OUT_OF_MEMORY',
  'ASR_BACKEND_ERROR',
  'ASR_ABI_ERROR',
]);

class AsrWorkerClient {
  constructor({ modelPath, threads, backend, maxOldGenMb }) {
    this.modelPath = modelPath;
    this.threads = threads;
    this.backend = backend;
    this.maxOldGenMb = maxOldGenMb;
    this.worker = null;
    this.readyInfo = null;
    this.startPromise = null;
    this.pending = new Map();
    this.nextId = 1;
    this.tasksCompleted = 0;
    this.intentionalExit = false;
  }

  async start() {
    if (this.worker && this.readyInfo) return this.readyInfo;
    if (this.startPromise) return this.startPromise;
    this.startPromise = new Promise((resolve, reject) => {
      const worker = new Worker(WORKER_URL, {
        workerData: {
          modelPath: this.modelPath,
          threads: this.threads,
          backend: this.backend,
          language: 'ar',
        },
        resourceLimits: {
          maxOldGenerationSizeMb: this.maxOldGenMb,
          maxYoungGenerationSizeMb: 64,
          stackSizeMb: 8,
        },
      });
      this.worker = worker;
      this.intentionalExit = false;
      let readySettled = false;
      const readyTimer = setTimeout(() => {
        if (readySettled) return;
        readySettled = true;
        this.terminate().catch(() => {});
        reject(
          new AppError('ASR_LOAD_TIMEOUT', 'The ASR model did not load in time', {
            userKey: 'errors.processingFailed',
          }),
        );
      }, 300_000);
      readyTimer.unref?.();

      worker.on('message', (message) => {
        if (!message || typeof message !== 'object') return;
        if (message.type === 'ready') {
          if (readySettled) return;
          readySettled = true;
          clearTimeout(readyTimer);
          this.readyInfo = message;
          resolve(message);
          return;
        }
        if (message.type === 'init-error') {
          if (readySettled) return;
          readySettled = true;
          clearTimeout(readyTimer);
          const error = mapWorkerError(message.error);
          this.terminate().catch(() => {});
          reject(error);
          return;
        }
        if (message.type === 'fatal') {
          this.failAll(mapWorkerError(message.error));
          return;
        }
        if (message.type === 'result' && message.id != null) {
          const waiter = this.pending.get(message.id);
          if (!waiter) return;
          this.pending.delete(message.id);
          clearTimeout(waiter.timer);
          waiter.signal?.removeEventListener?.('abort', waiter.onAbort);
          this.tasksCompleted += 1;
          if (message.cancelled) {
            waiter.reject(
              new AppError('ASR_CANCELLED', 'Transcription cancelled', { userKey: 'errors.cancelled' }),
            );
          } else if (!message.ok) {
            waiter.reject(mapWorkerError(message.error));
          } else {
            waiter.resolve(message);
          }
        }
      });

      worker.on('error', (error) => {
        const appError = new AppError('ASR_WORKER_CRASH', `ASR worker crashed: ${error.message}`, {
          cause: error,
          userKey: 'errors.processingFailed',
        });
        if (!readySettled) {
          readySettled = true;
          clearTimeout(readyTimer);
          reject(appError);
        }
        this.failAll(appError);
      });

      worker.on('exit', (code) => {
        clearTimeout(readyTimer);
        if (!readySettled) {
          readySettled = true;
          reject(
            new AppError('ASR_WORKER_EXIT', `ASR worker exited during startup (code ${code})`, {
              userKey: 'errors.processingFailed',
            }),
          );
        }
        if (!this.intentionalExit) {
          this.failAll(
            new AppError('ASR_WORKER_EXIT', `ASR worker exited unexpectedly (code ${code})`, {
              userKey: 'errors.processingFailed',
            }),
          );
        }
        if (this.worker === worker) {
          this.worker = null;
          this.readyInfo = null;
        }
      });

      worker.postMessage({ type: 'init' });
    }).finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  failAll(error) {
    for (const [id, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.signal?.removeEventListener?.('abort', waiter.onAbort);
      waiter.reject(error);
      this.pending.delete(id);
    }
  }

  async transcribe(wavPath, { timeoutMs, signal, language = 'ar' } = {}) {
    if (signal?.aborted) throw new AppError('ASR_CANCELLED', 'Cancelled before start', { userKey: 'errors.cancelled' });
    await this.start();
    if (signal?.aborted) throw new AppError('ASR_CANCELLED', 'Cancelled before start', { userKey: 'errors.cancelled' });
    if (!this.worker) throw new AppError('ASR_WORKER_EXIT', 'ASR worker is not running', { userKey: 'errors.processingFailed' });

    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let timer;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
      };
      const onAbort = () => {
        this.worker?.postMessage({ type: 'cancel', id });
        const killTimer = setTimeout(() => {
          if (this.pending.has(id)) {
            this.pending.delete(id);
            cleanup();
            this.terminate().catch(() => {});
            reject(new AppError('ASR_CANCELLED', 'Transcription cancelled', { userKey: 'errors.cancelled' }));
          }
        }, 5000);
        killTimer.unref?.();
      };

      timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        cleanup();
        this.terminate().catch(() => {});
        reject(
          new AppError('ASR_TIMEOUT', `ASR segment timed out after ${timeoutMs}ms`, {
            userKey: 'errors.processingTimeout',
          }),
        );
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, {
        resolve: (message) => {
          cleanup();
          resolve(message);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
        timer,
        signal,
        onAbort,
      });
      signal?.addEventListener?.('abort', onAbort, { once: true });
      this.worker.postMessage({
        type: 'transcribe',
        id,
        wavPath,
        language,
      });
    });
  }

  async terminate() {
    const worker = this.worker;
    this.intentionalExit = true;
    this.worker = null;
    this.readyInfo = null;
    this.failAll(new AppError('ASR_CANCELLED', 'Transcription cancelled', { userKey: 'errors.cancelled' }));
    if (!worker) return;
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      worker.once('exit', finish);
      try {
        worker.postMessage({ type: 'shutdown' });
      } catch {
        // The worker may already be dead.
      }
      setTimeout(async () => {
        try {
          await worker.terminate();
        } catch {
          // Already gone.
        }
        finish();
      }, 2500).unref?.();
    });
  }
}

function mergeBatchResult(batch, startedAt) {
  const mergedSegments = [];
  const mergedWords = [];
  const texts = [];
  let truncated = false;
  let timedOutSegments = 0;

  for (let index = 0; index < batch.segments.length; index += 1) {
    const segment = batch.segments[index];
    const message = batch.results[index];
    if (!message?.result) {
      throw new AppError('ASR_FAILED', `Missing transcription result for segment ${index}`, {
        userKey: 'errors.transcriptionFailed',
      });
    }
    const result = message.result;
    if (result.truncated || message.partial) {
      truncated = true;
      timedOutSegments += 1;
    }
    const offsetMs = Math.round(segment.offsetSec * 1000);
    const baseWordIndex = mergedWords.length;
    const baseSegmentIndex = mergedSegments.length;

    for (const source of result.segments ?? []) {
      mergedSegments.push({
        index: mergedSegments.length,
        text: source.text ?? '',
        startMs: Math.round(source.t0Ms ?? source.startMs ?? 0) + offsetMs,
        endMs: Math.round(source.t1Ms ?? source.endMs ?? 0) + offsetMs,
        firstWord: baseWordIndex + (source.firstWord ?? 0),
        words: source.nWords ?? 0,
      });
    }
    for (const source of result.words ?? []) {
      mergedWords.push({
        text: source.text ?? '',
        startMs: Math.round(source.t0Ms ?? source.startMs ?? 0) + offsetMs,
        endMs: Math.round(source.t1Ms ?? source.endMs ?? 0) + offsetMs,
        segment: baseSegmentIndex + (source.segIndex ?? source.segment ?? 0),
      });
    }
    if (result.text?.trim()) texts.push(result.text.trim());
  }

  const durationSec = batch.segments.reduce((sum, segment) => sum + (Number(segment.durationSec) || 0), 0);
  const processingSec = Math.max(0.001, (Date.now() - startedAt) / 1000);
  const text = texts.join(' ').replace(/\s+/g, ' ').trim();
  return {
    text,
    segments: mergedSegments,
    words: mergedWords,
    language: batch.language,
    durationSec,
    processingSec,
    speed: durationSec / processingSec,
    model: batch.model ?? 'unknown',
    modelInfo: batch.modelInfo
      ? {
          arch: batch.modelInfo.arch,
          variant: batch.modelInfo.variant,
          backend: batch.modelInfo.backend,
          loadMs: batch.modelInfo.loadMs,
        }
      : null,
    truncated,
    partialSegments: timedOutSegments,
    createdAt: new Date().toISOString(),
  };
}

class ModelPool {
  constructor({
    key,
    modelPath,
    maxWorkers,
    threads,
    backend,
    maxOldGenMb,
    recycleJobs,
    idleTtlMs,
    timeoutMs,
    profile,
    logger,
    shared,
    workerFactory,
  }) {
    this.key = key;
    this.modelPath = modelPath;
    this.maxWorkers = Math.max(1, maxWorkers);
    this.threads = Math.max(1, threads);
    this.backend = backend;
    this.maxOldGenMb = maxOldGenMb;
    this.recycleJobs = Math.max(1, recycleJobs);
    this.idleTtlMs = Math.max(10_000, idleTtlMs);
    this.timeoutMs = timeoutMs;
    this.profile = profile;
    this.logger = logger;
    this.shared = shared; // {closed, lastSpawnWarningAt}
    this.workerFactory = workerFactory;
    this.clients = new Set();
    this.batches = [];
    this.batchSeq = 0;
    this.starting = 0;
    this.speedEwma = null;
    this.completedSegments = 0;
    this.failedSegments = 0;
    this.retryTimer = null;
    this.idleTimer = null;
    this.ooms = 0;
  }

  startMaintenance() {
    if (this.idleTimer) return;
    const interval = Math.max(30_000, Math.min(this.idleTtlMs, 60_000));
    this.idleTimer = setInterval(() => this.shrinkIdle(), interval);
    this.idleTimer.unref?.();
  }

  shrinkIdle() {
    if (this.shared.closed) return;
    if (this.batches.some((batch) => batch.pending.length > 0)) return;
    const now = Date.now();
    const idle = [...this.clients].filter((entry) => !entry.busy && !entry.starting).sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    while (idle.length > 1) {
      const entry = idle[0];
      if (now - entry.lastUsedAt < this.idleTtlMs) break;
      idle.shift();
      this.clients.delete(entry);
      entry.client.terminate().catch(() => {});
      this.logger.debug({ pool: this.key, workers: this.clients.size }, 'shrunk idle ASR worker');
    }
  }

  async spawnClient() {
    if (this.shared.closed) return;
    const entry = {
      client: this.workerFactory({
        modelPath: this.modelPath,
        threads: this.threads,
        backend: this.backend,
        maxOldGenMb: this.maxOldGenMb,
      }),
      busy: false,
      starting: true,
      lastUsedAt: Date.now(),
      batch: null,
      completed: 0,
    };
    this.clients.add(entry);
    this.starting += 1;
    try {
      await entry.client.start();
      entry.starting = false;
      entry.lastUsedAt = Date.now();
      this.starting = Math.max(0, this.starting - 1);
      this.logger.info(
        { pool: this.key, model: path.basename(this.modelPath), threads: this.threads, workers: this.clients.size },
        'ASR worker ready',
      );
      this.schedule();
    } catch (error) {
      this.starting = Math.max(0, this.starting - 1);
      this.clients.delete(entry);
      entry.client.terminate().catch(() => {});
      this.logger.error({ err: error, pool: this.key }, 'ASR worker failed to start');
      if (this.clients.size === 0 && this.batches.length > 0) {
        this.rejectAllBatches(error);
      }
    }
  }

  removeClient(entry, { terminate = true } = {}) {
    this.clients.delete(entry);
    if (terminate) entry.client.terminate().catch(() => {});
  }

  maybeSpawn() {
    if (this.shared.closed) return;
    const total = this.clients.size;
    if (total >= this.maxWorkers) return;
    // Always allow the first worker; require memory headroom only for extras.
    if (total > 0) {
      const overhead = this.key === 'accurate' ? 220 : 150;
      if (!hasMemoryHeadroom(this.profile, overhead)) {
        const now = Date.now();
        if (now - (this.shared.lastSpawnWarningAt ?? 0) > 30_000) {
          this.shared.lastSpawnWarningAt = now;
          this.logger.warn({ pool: this.key, workers: total }, 'memory pressure: delaying extra ASR worker');
        }
        if (!this.retryTimer) {
          this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            this.schedule();
          }, 5000);
          this.retryTimer.unref?.();
        }
        return;
      }
    }
    this.spawnClient().catch(() => {});
  }

  waitingTasks() {
    return this.batches.reduce((sum, batch) => sum + batch.pending.length, 0);
  }

  hasWaitingWork() {
    return this.batches.some((batch) => batch.pending.length > 0);
  }

  pickNextBatch() {
    const now = Date.now();
    let chosen = null;
    let chosenScore = Number.POSITIVE_INFINITY;
    for (const batch of this.batches) {
      if (batch.pending.length === 0) continue;
      const waitSec = Math.max(0, (now - batch.lastScheduledAt) / 1000);
      // A batch that already has a segment running gets lower priority than
      // idle batches, so every job gets a turn. Among idle batches, prefer the
      // one with the least remaining audio (short jobs finish fast) while
      // aging credits waiting time so long jobs are never starved; admin
      // priority batches jump ahead of normal jobs.
      const adminBonus = batch.priority < 0 ? batch.priority * 1000 : 0;
      const score =
        batch.inFlight * 1_000_000_000 +
        (batch.pendingDurationSec + 30) -
        Math.min(7200, waitSec) * 6 +
        adminBonus;
      if (score < chosenScore) {
        chosenScore = score;
        chosen = batch;
      }
    }
    return chosen;
  }

  schedule() {
    if (this.shared.closed) return;
    while (this.hasWaitingWork()) {
      let idle = null;
      for (const entry of this.clients) {
        if (!entry.busy && !entry.starting) {
          if (!idle || entry.lastUsedAt < idle.lastUsedAt) idle = entry;
          break;
        }
      }
      if (!idle) {
        this.maybeSpawn();
        break;
      }
      const batch = this.pickNextBatch();
      if (!batch) break;
      const segmentIndex = batch.pending.shift();
      batch.inFlight += 1;
      batch.lastScheduledAt = Date.now();
      batch.pendingDurationSec = Math.max(
        0,
        batch.pendingDurationSec - (Number(batch.segments[segmentIndex]?.durationSec) || 0),
      );
      idle.busy = true;
      idle.batch = batch;
      this.runTask(idle, batch, segmentIndex).catch(() => {});
    }
  }

  async runTask(entry, batch, segmentIndex) {
    const segment = batch.segments[segmentIndex];
    const started = Date.now();
    let failed = null;
    try {
      const message = await entry.client.transcribe(segment.path, {
        timeoutMs: this.timeoutMs,
        signal: batch.controller.signal,
        language: batch.language,
      });
      if (batch.settled) return;
      batch.results[segmentIndex] = message;
      batch.completed += 1;
      batch.modelInfo ??= entry.client.readyInfo;
      batch.model ??= path.basename(this.modelPath);
      this.completedSegments += 1;
      const audioSec = Number(segment.durationSec) || 0;
      const procSec = Math.max(0.001, Number(message.processingMs || Date.now() - started) / 1000);
      if (audioSec > 0) {
        const sample = audioSec / procSec;
        this.speedEwma = this.speedEwma === null ? sample : this.speedEwma * 0.8 + sample * 0.2;
      }
      batch.onProgress?.({
        segmentIndex: batch.completed,
        segmentCount: batch.segments.length,
        percent: (batch.completed / batch.segments.length) * 100,
      });
      try {
        batch.onSegmentResult?.({ segmentIndex, segment, message });
      } catch (error) {
        this.logger.warn({ err: error, pool: this.key }, 'segment checkpoint callback failed');
      }
    } catch (error) {
      failed = error;
      if (!batch.settled && !batch.cancelled && error?.code !== 'ASR_CANCELLED' && error?.code !== 'JOB_CANCELLED') {
        this.failedSegments += 1;
        this.failBatch(batch, error);
      }
    } finally {
      batch.inFlight = Math.max(0, batch.inFlight - 1);
      entry.busy = false;
      entry.batch = null;
      entry.lastUsedAt = Date.now();
      entry.completed = (entry.completed ?? 0) + 1;
      if (failed) {
        if (FATAL_WORKER_CODES.has(failed.code)) {
          if (failed.code === 'ASR_OUT_OF_MEMORY') {
            this.ooms += 1;
            this.maxWorkers = Math.max(1, this.maxWorkers - 1);
          }
          this.removeClient(entry);
        } else if (entry.completed >= this.recycleJobs) {
          this.removeClient(entry);
        }
      } else if (entry.completed >= this.recycleJobs) {
        this.removeClient(entry);
      }
      if (!batch.settled && batch.pending.length === 0 && batch.inFlight === 0) {
        this.finishBatch(batch);
      }
      this.schedule();
    }
  }

  finishBatch(batch) {
    if (batch.settled) return;
    batch.settled = true;
    this.batches = this.batches.filter((item) => item !== batch);
    batch.cleanup();
    try {
      const result = mergeBatchResult(batch, batch.startedAt);
      this.logger.info(
        {
          pool: this.key,
          segments: batch.segments.length,
          durationSec: Math.round(result.durationSec),
          processingSec: Math.round(result.processingSec),
          speed: Number(result.speed.toFixed(2)),
          truncated: result.truncated,
          workers: this.clients.size,
        },
        'transcription completed',
      );
      batch.resolve(result);
    } catch (error) {
      batch.reject(error);
    }
  }

  cancelBatch(batch) {
    if (batch.settled) return;
    batch.cancelled = true;
    batch.settled = true;
    batch.pending = [];
    this.batches = this.batches.filter((item) => item !== batch);
    batch.cleanup();
    batch.reject(new AppError('JOB_CANCELLED', 'Job cancelled', { userKey: 'errors.cancelled' }));
  }

  failBatch(batch, error) {
    if (batch.settled) return;
    batch.settled = true;
    batch.pending = [];
    this.batches = this.batches.filter((item) => item !== batch);
    batch.cleanup();
    batch.reject(error);
  }

  rejectAllBatches(error) {
    const list = [...this.batches];
    for (const batch of list) this.failBatch(batch, error);
  }

  runBatch(segments, { signal, onProgress, onSegmentResult, resumeResults, priority = 0, language = 'ar' } = {}) {
    if (this.shared.closed) {
      return Promise.reject(new AppError('SHUTTING_DOWN', 'Service is shutting down', { userKey: 'errors.processingFailed' }));
    }
    if (signal?.aborted) {
      return Promise.reject(new AppError('JOB_CANCELLED', 'Job cancelled', { userKey: 'errors.cancelled' }));
    }
    const controller = new AbortController();
    const onAbort = () => {
      if (batch) this.cancelBatch(batch);
    };
    const results = new Array(segments.length);
    const pending = [];
    let initiallyCompleted = 0;
    for (let index = 0; index < segments.length; index += 1) {
      const cached = resumeResults instanceof Map ? resumeResults.get(index) : resumeResults?.[index];
      if (cached?.result) {
        results[index] = cached;
        initiallyCompleted += 1;
      } else {
        pending.push(index);
      }
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
    const pendingDurationSec = pending.reduce(
      (sum, index) => sum + (Number(segments[index]?.durationSec) || 0),
      0,
    );
    const batch = {
      id: ++this.batchSeq,
      segments,
      pending,
      pendingDurationSec,
      priority: Number(priority) || 0,
      results,
      completed: initiallyCompleted,
      inFlight: 0,
      lastScheduledAt: Date.now(),
      startedAt: Date.now(),
      modelInfo: null,
      model: path.basename(this.modelPath),
      language,
      onProgress,
      onSegmentResult,
      controller,
      settled: false,
      cancelled: false,
      cleanup: (options = {}) => {
        signal?.removeEventListener?.('abort', onAbort);
        if (options.abort !== false) controller.abort();
      },
    };
    const promise = new Promise((resolve, reject) => {
      batch.resolve = resolve;
      batch.reject = reject;
    });
    if (pending.length === 0 && segments.length > 0) {
      // Every segment was restored from a checkpoint.
      queueMicrotask(() => this.finishBatch(batch));
      return promise;
    }
    this.batches.push(batch);
    onProgress?.({
      segmentIndex: initiallyCompleted,
      segmentCount: segments.length,
      percent: (initiallyCompleted / segments.length) * 100,
    });
    this.schedule();
    return promise;
  }

  async warmup() {
    if (this.shared.closed) return;
    if (this.clients.size + this.starting === 0) {
      await this.spawnClient().catch(() => {});
    }
  }

  getStats() {
    const fallbackSpeed = this.key === 'accurate'
      ? Math.max(1.5, this.threads * 0.7)
      : Math.max(3, this.threads * 1.5);
    let busy = 0;
    let idle = 0;
    let starting = 0;
    for (const entry of this.clients) {
      if (entry.starting) starting += 1;
      else if (entry.busy) busy += 1;
      else idle += 1;
    }
    return {
      key: this.key,
      model: path.basename(this.modelPath),
      modelPath: this.modelPath,
      threads: this.threads,
      maxWorkers: this.maxWorkers,
      workers: this.clients.size,
      starting,
      busy,
      idle,
      activeBatches: this.batches.length,
      queuedSegments: this.waitingTasks(),
      speed: Number((this.speedEwma ?? fallbackSpeed).toFixed(2)),
      speedMeasured: this.speedEwma !== null,
      completedSegments: this.completedSegments,
      failedSegments: this.failedSegments,
      ooms: this.ooms,
    };
  }

  async close() {
    if (this.idleTimer) clearInterval(this.idleTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.idleTimer = null;
    this.retryTimer = null;
    this.rejectAllBatches(new AppError('SHUTTING_DOWN', 'Service is shutting down', { userKey: 'errors.processingFailed' }));
    const entries = [...this.clients];
    this.clients.clear();
    await Promise.allSettled(entries.map((entry) => entry.client.terminate()));
  }
}

export function createTranscribeService({ config, logger, workerFactory = (options) => new AsrWorkerClient(options) }) {
  const profile = config.runtimeProfile ?? {
    detected: {},
    tuning: {
      accurateWorkers: 1,
      fastWorkers: 1,
      accurateThreads: config.asrThreads > 0 ? config.asrThreads : 4,
      fastThreads: config.asrThreads > 0 ? config.asrThreads : 4,
      recycleJobs: config.workerRecycleJobs ?? 100,
      idleTtlMs: config.workerIdleTtlMs ?? 600_000,
    },
    overrides: {},
  };
  const tuning = profile.tuning;
  const shared = { closed: false, lastSpawnWarningAt: 0 };
  const pools = new Map();
  let closePromise = null;

  function modelPathFor({ accurate = false } = {}) {
    return accurate ? config.asrAccurateModelPath : config.asrModelPath;
  }

  function getPool(accurate) {
    if (shared.closed) {
      throw new AppError('SHUTTING_DOWN', 'Service is shutting down', { userKey: 'errors.processingFailed' });
    }
    const key = accurate ? 'accurate' : 'fast';
    const modelPath = modelPathFor({ accurate });
    let pool = pools.get(key);
    if (pool && pool.modelPath !== modelPath) {
      pool.close().catch(() => {});
      pools.delete(key);
      pool = null;
    }
    if (!pool) {
      const maxWorkers = accurate
        ? tuning.accurateWorkers ?? profile.tuning.accurateWorkers ?? 1
        : tuning.fastWorkers ?? profile.tuning.fastWorkers ?? 1;
      const threads = accurate
        ? tuning.accurateThreads ?? profile.tuning.accurateThreads ?? Math.max(1, config.asrThreads || 4)
        : tuning.fastThreads ?? profile.tuning.fastThreads ?? Math.max(1, config.asrThreads || 4);
      pool = new ModelPool({
        key,
        modelPath,
        maxWorkers,
        threads,
        backend: config.asrBackend,
        maxOldGenMb: config.workerMaxOldGenMb,
        recycleJobs: config.workerRecycleJobs ?? tuning.recycleJobs ?? 100,
        idleTtlMs: config.workerIdleTtlMs ?? tuning.idleTtlMs ?? 600_000,
        timeoutMs: config.workerTimeoutMs,
        profile,
        logger,
        shared,
        workerFactory,
      });
      pool.startMaintenance();
      pools.set(key, pool);
    }
    return pool;
  }

  async function transcribeSegments(
    segments,
    { signal, onProgress, onSegmentResult, resumeResults, priority = 0, accurate = false, language = 'ar' } = {},
  ) {
    if (!Array.isArray(segments) || segments.length === 0) {
      throw new AppError('NO_SEGMENTS', 'No audio segments to transcribe', { userKey: 'errors.processingFailed' });
    }
    const pool = getPool(accurate);
    return pool.runBatch(segments, { signal, onProgress, onSegmentResult, resumeResults, priority, language });
  }

  async function warmup() {
    if (shared.closed) return;
    // Accurate mode is the default; preload one worker so the first job does not
    // pay model load time. Extra workers spawn on demand.
    const pool = getPool(true);
    await pool.warmup();
  }

  function stats() {
    const list = [...pools.values()].map((pool) => pool.getStats());
    return {
      closed: shared.closed,
      pools: list,
      activeWorkers: list.reduce((sum, item) => sum + item.busy, 0),
      totalWorkers: list.reduce((sum, item) => sum + item.workers, 0),
      queuedSegments: list.reduce((sum, item) => sum + item.queuedSegments, 0),
      activeBatches: list.reduce((sum, item) => sum + item.activeBatches, 0),
      threading: {
        accurateWorkers: tuning.accurateWorkers,
        accurateThreads: tuning.accurateThreads,
        fastWorkers: tuning.fastWorkers,
        fastThreads: tuning.fastThreads,
      },
    };
  }

  function isReady() {
    for (const pool of pools.values()) {
      for (const entry of pool.clients) {
        if (entry.client.readyInfo) return true;
      }
    }
    return false;
  }

  function info() {
    for (const pool of pools.values()) {
      for (const entry of pool.clients) {
        if (entry.client.readyInfo) return entry.client.readyInfo;
      }
    }
    return null;
  }

  async function close() {
    if (closePromise) return closePromise;
    shared.closed = true;
    closePromise = (async () => {
      await Promise.allSettled([...pools.values()].map((pool) => pool.close()));
      pools.clear();
    })();
    return closePromise;
  }

  return { transcribeSegments, close, warmup, isReady, info, stats, modelPathFor };
}
