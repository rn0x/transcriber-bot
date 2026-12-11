import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { AppError } from '../utils/errors.mjs';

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
    this.recycleEvery = 0;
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
        if (!readySettled) {
          readySettled = true;
          clearTimeout(readyTimer);
          reject(
            new AppError('ASR_WORKER_CRASH', `ASR worker crashed: ${error.message}`, {
              cause: error,
              userKey: 'errors.processingFailed',
            }),
          );
        }
        this.failAll(
          new AppError('ASR_WORKER_CRASH', `ASR worker crashed: ${error.message}`, {
            cause: error,
            userKey: 'errors.processingFailed',
          }),
        );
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
        if (!this.intentionalExit && code !== 0) {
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

  async maybeRecycle(recycleAfter) {
    if (recycleAfter > 0 && this.tasksCompleted >= recycleAfter) {
      await this.terminate();
      this.tasksCompleted = 0;
    }
  }

  async terminate() {
    const worker = this.worker;
    this.intentionalExit = true;
    this.worker = null;
    this.readyInfo = null;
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

export function createTranscribeService({ config, logger }) {
  let client = null;
  let closed = false;

  function modelPathFor({ accurate = false } = {}) {
    return accurate ? config.asrAccurateModelPath : config.asrModelPath;
  }

  function getClient(accurate) {
    if (closed) throw new AppError('SHUTTING_DOWN', 'Service is shutting down', { userKey: 'errors.processingFailed' });
    const modelPath = modelPathFor({ accurate });
    if (client && client.modelPath !== modelPath) {
      // Only one model is resident at a time on a CPU-only server.
      client.terminate().catch(() => {});
      client = null;
    }
    if (!client) {
      client = new AsrWorkerClient({
        modelPath,
        threads: config.asrThreads,
        backend: config.asrBackend,
        maxOldGenMb: config.workerMaxOldGenMb,
      });
    }
    return client;
  }

  /**
   * Transcribe pre-converted 10-minute WAV segments sequentially and merge the
   * timestamps back onto the original timeline.
   */
  async function transcribeSegments(segments, { signal, onProgress, accurate = false, language = 'ar' } = {}) {
    if (!Array.isArray(segments) || segments.length === 0) {
      throw new AppError('NO_SEGMENTS', 'No audio segments to transcribe', { userKey: 'errors.processingFailed' });
    }
    const worker = getClient(accurate);
    const started = Date.now();
    const mergedSegments = [];
    const mergedWords = [];
    const texts = [];
    let modelInfo = null;
    let truncated = false;
    let timedOutSegments = 0;

    for (let index = 0; index < segments.length; index += 1) {
      if (signal?.aborted) throw new AppError('JOB_CANCELLED', 'Job cancelled', { userKey: 'errors.cancelled' });
      const segment = segments[index];
      onProgress?.({
        segmentIndex: index,
        segmentCount: segments.length,
        percent: (index / segments.length) * 100,
      });
      const message = await worker.transcribe(segment.path, {
        timeoutMs: config.workerTimeoutMs,
        signal,
        language,
      });
      modelInfo = worker.readyInfo;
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
          startMs: Math.round(source.t0Ms ?? 0) + offsetMs,
          endMs: Math.round(source.t1Ms ?? 0) + offsetMs,
          firstWord: baseWordIndex + (source.firstWord ?? 0),
          words: source.nWords ?? 0,
        });
      }
      for (const source of result.words ?? []) {
        mergedWords.push({
          text: source.text ?? '',
          startMs: Math.round(source.t0Ms ?? 0) + offsetMs,
          endMs: Math.round(source.t1Ms ?? 0) + offsetMs,
          segment: baseSegmentIndex + (source.segIndex ?? 0),
        });
      }
      if (result.text?.trim()) texts.push(result.text.trim());
      onProgress?.({
        segmentIndex: index + 1,
        segmentCount: segments.length,
        percent: ((index + 1) / segments.length) * 100,
      });
      await worker.maybeRecycle(config.workerRecycleJobs);
    }

    const durationSec = segments.reduce((sum, segment) => sum + segment.durationSec, 0);
    const processingSec = Math.max(0.001, (Date.now() - started) / 1000);
    const text = texts.join(' ').replace(/\s+/g, ' ').trim();
    logger.info(
      {
        segments: segments.length,
        durationSec: Math.round(durationSec),
        processingSec: Math.round(processingSec),
        speed: Number((durationSec / processingSec).toFixed(2)),
        truncated,
      },
      'transcription completed',
    );

    return {
      text,
      segments: mergedSegments,
      words: mergedWords,
      language,
      durationSec,
      processingSec,
      speed: durationSec / processingSec,
      model: path.basename(worker.modelPath),
      modelInfo: modelInfo
        ? { arch: modelInfo.arch, variant: modelInfo.variant, backend: modelInfo.backend, loadMs: modelInfo.loadMs }
        : null,
      truncated,
      partialSegments: timedOutSegments,
      createdAt: new Date().toISOString(),
    };
  }

  async function close() {
    closed = true;
    if (client) {
      await client.terminate().catch(() => {});
      client = null;
    }
  }

  function isReady() {
    return Boolean(client?.readyInfo);
  }

  function info() {
    return client?.readyInfo ?? null;
  }

  return { transcribeSegments, close, isReady, info, modelPathFor };
}
