import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { getConfig, resetConfigForTests } from '../src/config.mjs';
import { createTranscribeService } from '../src/services/transcribe.mjs';
import { AppError } from '../src/utils/errors.mjs';

const TOKEN = '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const logger = { info() {}, warn() {}, error() {}, debug() {}, fatal() {} };

function baseConfig(extra = {}) {
  resetConfigForTests();
  return getConfig({
    BOT_TOKEN: TOKEN,
    ADMIN_IDS: '1',
    DB_PATH: ':memory:',
    TMP_DIR: './test/.tmp/perf',
    TZ: 'Asia/Riyadh',
    LOG_LEVEL: 'silent',
    ...extra,
  });
}

test('system profile auto-tunes and honours explicit overrides', () => {
  const auto = baseConfig();
  const profile = auto.runtimeProfile;
  assert.ok(profile.detected.logicalCpus >= 1);
  assert.ok(profile.tuning.accurateWorkers >= 1);
  assert.ok(profile.tuning.accurateThreads >= 1);
  assert.ok(profile.tuning.pipelineConcurrency >= 2);
  assert.equal(profile.tuning.mode, 'auto');

  const manual = baseConfig({
    ASR_THREADS: '3',
    ASR_ACCURATE_POOL_SIZE: '2',
    ASR_FAST_POOL_SIZE: '1',
    QUEUE_CONCURRENCY: '2',
  });
  assert.equal(manual.runtimeProfile.tuning.accurateThreads, 3);
  assert.equal(manual.runtimeProfile.tuning.fastThreads, 3);
  assert.equal(manual.runtimeProfile.tuning.accurateWorkers, 2);
  assert.equal(manual.runtimeProfile.tuning.fastWorkers, 1);
  assert.equal(manual.runtimeProfile.tuning.pipelineConcurrency, 2);
  assert.ok(manual.runtimeProfile.detected.usableCpus >= 1);
});

function fakeMessage(text, processingMs = 25) {
  return {
    ok: true,
    processingMs,
    result: {
      text,
      rawText: text,
      language: 'ar',
      timestampKind: 'word',
      segments: [{ text, t0Ms: 0, t1Ms: 1000, firstWord: 0, nWords: 1 }],
      words: [{ text: 'word', t0Ms: 0, t1Ms: 500, segIndex: 0 }],
      timings: {},
      aborted: false,
      truncated: false,
    },
  };
}

function createFakePoolFactory({ delayMs = 20 } = {}) {
  const state = {
    created: 0,
    active: 0,
    maxActive: 0,
    calls: 0,
    terminated: 0,
    delays: new Map(),
  };
  function workerFactory(options) {
    state.created += 1;
    return {
      modelPath: options.modelPath,
      readyInfo: { arch: 'fake', variant: 'test', backend: 'cpu', loadMs: 1 },
      tasksCompleted: 0,
      async start() {
        return this.readyInfo;
      },
      async transcribe(wavPath, { signal } = {}) {
        state.calls += 1;
        state.active += 1;
        state.maxActive = Math.max(state.maxActive, state.active);
        const name = path.basename(wavPath);
        const delay = state.delays.get(name) ?? delayMs;
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, delay);
          const onAbort = () => {
            clearTimeout(timer);
            reject(new AppError('ASR_CANCELLED', 'cancelled', { userKey: 'errors.cancelled' }));
          };
          if (signal?.aborted) onAbort();
          else signal?.addEventListener('abort', onAbort, { once: true });
        });
        state.active -= 1;
        return fakeMessage(`segment ${name}`, delay);
      },
      async terminate() {
        state.terminated += 1;
      },
    };
  }
  return { state, workerFactory };
}

function makeSegments(count, durationSec = 10) {
  return Array.from({ length: count }, (_, index) => ({
    index,
    path: path.join('test', '.tmp', 'perf', `segment-${String(index).padStart(5, '0')}.wav`),
    fileName: `segment-${index}.wav`,
    durationSec,
    offsetSec: index * durationSec,
  }));
}

test('ASR pool runs segments in parallel across workers and merges results', { timeout: 20_000 }, async () => {
  const config = baseConfig({
    ASR_ACCURATE_POOL_SIZE: '2',
    ASR_THREADS: '2',
    WORKER_RECYCLE_JOBS: '100',
  });
  const { state, workerFactory } = createFakePoolFactory({ delayMs: 30 });
  const transcriber = createTranscribeService({ config, logger, workerFactory });
  const progress = [];
  const result = await transcriber.transcribeSegments(makeSegments(4), {
    accurate: true,
    language: 'ar',
    onProgress: (event) => progress.push(event),
  });
  assert.equal(result.segments.length, 4);
  assert.match(result.text, /segment-00000/);
  assert.match(result.text, /segment-00003/);
  assert.equal(result.words.length, 4);
  assert.equal(result.words[2].startMs, 20_000);
  assert.ok(state.maxActive >= 2, `expected parallel workers, saw ${state.maxActive}`);
  assert.ok(state.maxActive <= 2, `pool exceeded its worker cap: ${state.maxActive}`);
  assert.ok(progress.length >= 5, 'progress should report start and each completion');
  assert.equal(progress.at(-1).percent, 100);
  const stats = transcriber.stats();
  const pool = stats.pools.find((item) => item.key === 'accurate');
  assert.equal(pool.maxWorkers, 2);
  assert.ok(pool.speed > 0);
  assert.equal(pool.completedSegments, 4);
  assert.equal(pool.threads, 2);
  await transcriber.close();
});

test('ASR pool restores checkpointed segments without re-running them', { timeout: 20_000 }, async () => {
  const config = baseConfig({ ASR_ACCURATE_POOL_SIZE: '2', ASR_THREADS: '2' });
  const { state, workerFactory } = createFakePoolFactory({ delayMs: 5 });
  const transcriber = createTranscribeService({ config, logger, workerFactory });
  const resumeResults = {
    0: fakeMessage('cached-zero', 1),
    2: fakeMessage('cached-two', 1),
  };
  const result = await transcriber.transcribeSegments(makeSegments(4), {
    accurate: true,
    resumeResults,
  });
  assert.equal(state.calls, 2, 'only missing segments should be transcribed');
  assert.match(result.text, /cached-zero/);
  assert.match(result.text, /segment-00001/);
  assert.match(result.text, /cached-two/);
  assert.match(result.text, /segment-00003/);
  await transcriber.close();
});

test('ASR batch cancellation aborts in-flight work and reports JOB_CANCELLED', { timeout: 20_000 }, async () => {
  const config = baseConfig({ ASR_ACCURATE_POOL_SIZE: '1', ASR_THREADS: '2' });
  const { state, workerFactory } = createFakePoolFactory({ delayMs: 80 });
  const transcriber = createTranscribeService({ config, logger, workerFactory });
  const controller = new AbortController();
  const promise = transcriber.transcribeSegments(makeSegments(3), {
    accurate: true,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 15);
  await assert.rejects(promise, (error) => error.code === 'JOB_CANCELLED');
  await transcriber.close();
  assert.ok(state.created >= 1);
});

test('a newly arrived short batch jumps ahead of waiting long batches', { timeout: 20_000 }, async () => {
  const config = baseConfig({
    ASR_ACCURATE_POOL_SIZE: '1',
    ASR_THREADS: '2',
    WORKER_RECYCLE_JOBS: '100',
  });
  const { state, workerFactory } = createFakePoolFactory({ delayMs: 25 });
  const transcriber = createTranscribeService({ config, logger, workerFactory });
  const longPromise = transcriber.transcribeSegments(makeSegments(4), { accurate: true });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const shortPromise = transcriber.transcribeSegments(
    [{ index: 0, path: path.join('test', 'short-urgent.wav'), durationSec: 5, offsetSec: 0 }],
    { accurate: true },
  );
  const shortDone = shortPromise.then(() => true);
  const longDone = longPromise.then(() => false);
  const firstFinishedIsShort = await Promise.race([shortDone, longDone]);
  assert.equal(firstFinishedIsShort, true, 'short job should finish before the long job');
  await Promise.all([shortPromise, longPromise]);
  assert.ok(state.calls >= 5);
  await transcriber.close();
});

test('global scheduler keeps long batch progressing while a short batch is not starved', { timeout: 20_000 }, async () => {
  const config = baseConfig({ ASR_ACCURATE_POOL_SIZE: '2', ASR_THREADS: '2' });
  const { state, workerFactory } = createFakePoolFactory({ delayMs: 30 });
  const transcriber = createTranscribeService({ config, logger, workerFactory });
  const longPromise = transcriber.transcribeSegments(makeSegments(4), { accurate: true });
  const shortPromise = transcriber.transcribeSegments(
    [{ index: 0, path: path.join('test', 'short.wav'), durationSec: 5, offsetSec: 0 }],
    { accurate: true },
  );
  const order = [];
  longPromise.then(() => order.push('long'));
  shortPromise.then(() => order.push('short'));
  await Promise.all([longPromise, shortPromise]);
  assert.ok(order.includes('short'));
  assert.ok(state.calls >= 5);
  await transcriber.close();
});
