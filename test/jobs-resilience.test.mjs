import assert from 'node:assert/strict';
import test from 'node:test';
import { getConfig, resetConfigForTests } from '../src/config.mjs';
import { openDatabase } from '../src/db/index.mjs';
import { createUsersService } from '../src/services/users.mjs';
import { createSettingsService } from '../src/services/settings.mjs';
import { createQuotaService } from '../src/services/quota.mjs';
import { createAuditService } from '../src/services/audit.mjs';
import { createFormatterService } from '../src/services/format.mjs';
import { createJobsService } from '../src/services/jobs.mjs';
import { createI18n } from '../src/services/i18n.mjs';
import { AppError } from '../src/utils/errors.mjs';

const TOKEN = '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const logger = { info() {}, warn() {}, error() {}, debug() {}, fatal() {} };

function makeTranscriber({ stats, transcribe } = {}) {
  return {
    stats() {
      return (
        stats ?? {
          pools: [
            {
              key: 'accurate',
              model: 'accurate.gguf',
              speed: 5,
              maxWorkers: 1,
              workers: 1,
              busy: 0,
              idle: 1,
              threads: 4,
              queuedSegments: 0,
              activeBatches: 0,
            },
          ],
        }
      );
    },
    async transcribeSegments(segments, options = {}) {
      if (transcribe) return transcribe(segments, options);
      options.onProgress?.({ segmentIndex: segments.length, segmentCount: segments.length, percent: 100 });
      const durationSec = segments.reduce((sum, segment) => sum + segment.durationSec, 0);
      return {
        text: 'نص تجريبي',
        segments: [{ index: 0, text: 'نص تجريبي', startMs: 0, endMs: durationSec * 1000 }],
        words: [{ text: 'نص', startMs: 0, endMs: 500, segment: 0 }],
        language: options.language ?? 'ar',
        durationSec,
        processingSec: 1,
        speed: durationSec,
        model: 'fake-accurate',
        truncated: false,
      };
    },
    async close() {},
  };
}

async function setupJobs({ configExtra = {}, api = {}, transcriber = makeTranscriber(), segments = 1, probeDurationSec = 30 } = {}) {
  resetConfigForTests();
  const config = getConfig({
    BOT_TOKEN: TOKEN,
    ADMIN_IDS: '999',
    DB_PATH: ':memory:',
    TMP_DIR: './test/.tmp/resilience',
    TZ: 'Asia/Riyadh',
    LOG_LEVEL: 'silent',
    QUEUE_CONCURRENCY: '1',
    MAX_QUEUE: '200',
    ...configExtra,
  });
  const db = openDatabase(':memory:');
  const i18n = await createI18n({ logger });
  const users = createUsersService(db, config);
  const settings = createSettingsService(db, config, logger);
  const quota = createQuotaService(db, config, settings);
  const audit = createAuditService(db, logger);
  const formatter = createFormatterService({ config, i18n });
  const sent = [];
  const apiImpl = {
    async editMessageText(chatId, messageId, text, extra) {
      sent.push({ type: 'edit', chatId, messageId, text, extra });
      return { message_id: messageId, chat: { id: chatId }, text };
    },
    async sendMessage(chatId, text, extra) {
      sent.push({ type: 'send', chatId, text, extra });
      return { message_id: 1, chat: { id: chatId }, text };
    },
    async sendDocument(chatId, file, extra) {
      sent.push({ type: 'document', chatId, extra });
      return { message_id: 2, chat: { id: chatId } };
    },
    ...api,
  };
  const downloader = {
    async downloadFile(_fileId, targetDir) {
      return { path: `${targetDir}/source.oga`, size: 1024, fileName: 'voice.oga' };
    },
  };
  const media = {
    async probe() {
      return { durationSec: probeDurationSec, audioStreams: [] };
    },
    async convertToSegments(_path, outputDir) {
      return {
        segments: Array.from({ length: segments }, (_, index) => ({
          index,
          path: `${outputDir}/segment-${String(index).padStart(5, '0')}.wav`,
          durationSec: probeDurationSec / segments,
          offsetSec: (probeDurationSec / segments) * index,
        })),
        totalDurationSec: probeDurationSec,
      };
    },
  };
  const subscription = {
    async check() {
      return { ok: true, channels: [], missing: [], requiredMissing: [] };
    },
    cleanExpiredCache() {},
  };
  const jobs = createJobsService({
    db,
    config,
    logger,
    api: apiImpl,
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
    adminNotifier: { async sendToAdmins() {} },
  });
  function addUser(id, extra = {}) {
    users.ensureUser({ id, first_name: `User${id}`, language_code: 'ar' });
    if (extra.vip) users.setVip(id, true);
    return users.getUser(id);
  }
  function descriptor(id, durationSec = 60) {
    return {
      fileId: `file-${id}`,
      fileUniqueId: `unique-${id}`,
      fileName: 'voice.oga',
      mimeType: 'audio/ogg',
      size: 1024,
      duration: durationSec,
    };
  }
  return { db, config, jobs, users, settings, quota, sent, addUser, descriptor, i18n };
}

test('long files route to the fast model when the threshold is enabled', { timeout: 20_000 }, async () => {
  const seen = [];
  const transcriber = makeTranscriber({
    transcribe(segments, options) {
      seen.push(Boolean(options.accurate));
      options.onProgress?.({ segmentIndex: segments.length, segmentCount: segments.length, percent: 100 });
      const durationSec = segments.reduce((sum, segment) => sum + segment.durationSec, 0);
      return {
        text: 'routed text',
        segments: [{ index: 0, text: 'routed text', startMs: 0, endMs: durationSec * 1000 }],
        words: [],
        language: options.language ?? 'ar',
        durationSec,
        processingSec: 1,
        speed: durationSec,
        model: options.accurate ? 'accurate.gguf' : 'fast.gguf',
        truncated: false,
      };
    },
  });
  const { db, jobs, settings, addUser, descriptor } = await setupJobs({
    probeDurationSec: 3600,
    transcriber,
  });
  const user = addUser(70);
  // Default: routing disabled, every file uses the accurate model.
  assert.equal(settings.get('long_fast_threshold_min'), 0);
  let created = jobs.enqueue({
    user,
    chatId: 70,
    messageId: 701,
    outputFormat: 'text',
    media: descriptor('long-default', 3600),
  });
  created.start();
  await jobs.queue.onIdle();
  assert.deepEqual(seen.slice(-1), [true]);

  // Threshold 30 minutes: a 60-minute file switches to the fast model.
  settings.set('long_fast_threshold_min', 30);
  created = jobs.enqueue({
    user,
    chatId: 70,
    messageId: 702,
    outputFormat: 'text',
    media: descriptor('long-fast', 3600),
  });
  created.start();
  await jobs.queue.onIdle();
  assert.deepEqual(seen.slice(-1), [false]);

  // Threshold 120 minutes: the same 60-minute file stays on the accurate model.
  settings.set('long_fast_threshold_min', 120);
  created = jobs.enqueue({
    user,
    chatId: 70,
    messageId: 703,
    outputFormat: 'text',
    media: descriptor('long-accurate', 3600),
  });
  created.start();
  await jobs.queue.onIdle();
  assert.deepEqual(seen.slice(-1), [true]);
  db.close();
});

test('all-time global stats include media kinds, minutes and errors', { timeout: 20_000 }, async () => {
  const { db, jobs, addUser, descriptor } = await setupJobs();
  const user = addUser(10);
  const media = { ...descriptor('stats'), kind: 'voice' };
  const created = jobs.enqueue({
    user,
    chatId: 10,
    messageId: 20,
    outputFormat: 'text',
    media,
  });
  created.start();
  await jobs.queue.onIdle();
  const stats = jobs.globalStats();
  assert.ok(stats.done >= 1);
  assert.ok(stats.media.voice >= 1, 'voice media kind should be tracked');
  assert.ok(stats.doneSeconds >= 30);
  assert.ok(stats.doneMinutes >= 0.5);
  assert.ok(stats.firstAt);
  assert.ok(Array.isArray(stats.errors));
  assert.equal(stats.today.done >= 1, true);
  db.close();
});

test('queue ordering prefers short jobs and estimates mixed workloads fairly', async () => {
  const { db, jobs, addUser, descriptor, sent } = await setupJobs();
  const longUser = addUser(1);
  const shortUser = addUser(2);
  jobs.queue.pause();
  const longCreated = jobs.enqueue({
    user: longUser,
    chatId: 1,
    messageId: 10,
    outputFormat: 'text',
    media: descriptor('long', 3600),
  });
  longCreated.start();
  const shortCreated = jobs.enqueue({
    user: shortUser,
    chatId: 2,
    messageId: 20,
    outputFormat: 'text',
    media: descriptor('short', 10),
  });
  shortCreated.start();

  const longEstimate = jobs.estimateForJob(longCreated.job.id);
  const shortEstimate = jobs.estimateForJob(shortCreated.job.id);
  assert.equal(shortEstimate.position, 1);
  assert.equal(shortEstimate.jobsAhead, 0);
  assert.ok(longEstimate.position >= 2);
  assert.ok(longEstimate.etaSec > shortEstimate.etaSec, 'short job should be estimated far sooner');
  assert.ok(longEstimate.etaSec >= 600, 'one-hour audio at 5x should take minutes, not seconds');

  const longMessage = jobs.sendQueueMessage(longCreated.job).text;
  assert.match(longMessage, /قائمة الانتظار/);
  assert.match(longMessage, /مدة الصوت قبلك/);
  assert.match(longMessage, /الوقت المتوقع/);

  // Live queue refresh updates the stored Telegram message.
  longCreated.job.message_id = 10;
  jobs.markMessage(longCreated.job.id, 10);
  await jobs.refreshQueuedMessages();
  assert.ok(sent.some((entry) => entry.type === 'edit' && entry.chatId === 1 && /قائمة الانتظار/.test(entry.text)));
  db.close();
});

test('transient Telegram delivery errors are retried and the job completes', { timeout: 20_000 }, async () => {
  let failuresLeft = 1;
  const { db, jobs, users, addUser, descriptor } = await setupJobs({
    configExtra: { DELIVERY_MAX_ATTEMPTS: '3' },
    api: {
      async sendMessage(chatId, text, extra) {
        if (failuresLeft > 0) {
          failuresLeft -= 1;
          const error = new Error('Internal Server Error');
          error.error_code = 500;
          error.description = 'Internal Server Error';
          throw error;
        }
        return { message_id: 77, chat: { id: chatId }, text, extra };
      },
    },
  });
  const user = addUser(1);
  const created = jobs.enqueue({
    user,
    chatId: 1,
    messageId: 11,
    outputFormat: 'text',
    media: descriptor('retry'),
  });
  created.start();
  await jobs.queue.onIdle();
  assert.equal(jobs.get(created.job.id).status, 'done');
  assert.equal(failuresLeft, 0);
  assert.equal(users.getUser(1).free_used, 1);
  db.close();
});

test('a failed final delivery keeps the cached result and does not charge quota', { timeout: 20_000 }, async () => {
  const { db, jobs, users, addUser, descriptor } = await setupJobs({
    configExtra: { DELIVERY_MAX_ATTEMPTS: '1' },
    api: {
      async sendMessage() {
        const error = new Error('Internal Server Error');
        error.error_code = 500;
        error.description = 'Internal Server Error';
        throw error;
      },
    },
  });
  const user = addUser(2);
  const media = descriptor('delayed');
  const created = jobs.enqueue({
    user,
    chatId: 2,
    messageId: 12,
    outputFormat: 'text',
    media,
  });
  created.start();
  await jobs.queue.onIdle();
  const row = jobs.get(created.job.id);
  assert.equal(row.status, 'failed');
  const cached = jobs.findCachedResult(media.fileUniqueId, user.id, 'ar');
  assert.ok(cached, 'transcript result must remain available for retry');
  assert.equal(users.getUser(2).free_used, 0, 'failed delivery must not charge a free attempt');
  db.close();
});

test('completed segment checkpoints are passed to the transcriber and cleared afterwards', { timeout: 20_000 }, async () => {
  let seenResume = null;
  const { db, jobs, addUser, descriptor } = await setupJobs({
    segments: 3,
    transcriber: makeTranscriber({
      async transcribe(segments, options) {
        seenResume = options.resumeResults;
        for (let index = 1; index < segments.length; index += 1) {
          options.onSegmentResult?.({
            segmentIndex: index,
            segment: segments[index],
            message: {
              ok: true,
              processingMs: 10,
              result: {
                text: `segment-${index}`,
                segments: [{ text: `segment-${index}`, t0Ms: 0, t1Ms: 1000 }],
                words: [],
              },
            },
          });
        }
        options.onProgress?.({ segmentIndex: 3, segmentCount: 3, percent: 100 });
        return {
          text: 'checkpoint-restored plus new text',
          segments: [{ index: 0, text: 'merged', startMs: 0, endMs: 30_000 }],
          words: [],
          language: 'ar',
          durationSec: 30,
          processingSec: 1,
          speed: 30,
          model: 'fake-accurate',
          truncated: false,
        };
      },
    }),
  });
  const user = addUser(3);
  const created = jobs.enqueue({
    user,
    chatId: 3,
    messageId: 13,
    outputFormat: 'text',
    media: descriptor('checkpoint'),
  });
  const now = new Date().toISOString();
  db.prepare(
    'INSERT INTO job_segments (job_id, segment_index, payload_json, created_at) VALUES (?, ?, ?, ?)',
  ).run(
    created.job.id,
    0,
    JSON.stringify({ ok: true, processingMs: 10, result: { text: 'cached-zero', segments: [], words: [] } }),
    now,
  );
  created.start();
  await jobs.queue.onIdle();
  assert.ok(seenResume && seenResume[0]?.result?.text === 'cached-zero');
  assert.equal(jobs.get(created.job.id).status, 'done');
  const left = db.prepare('SELECT COUNT(*) AS n FROM job_segments WHERE job_id = ?').get(created.job.id).n;
  assert.equal(left, 0, 'checkpoint rows are cleaned after completion');
  db.close();
});

test('graceful shutdown requeues running jobs and preserves checkpoints', { timeout: 20_000 }, async () => {
  const { db, jobs, users, addUser, descriptor } = await setupJobs({
    segments: 2,
    transcriber: makeTranscriber({
      transcribe(_segments, { signal }) {
        return new Promise((resolve, reject) => {
          const abort = () => reject(new AppError('JOB_CANCELLED', 'Job cancelled', { userKey: 'errors.cancelled' }));
          if (signal?.aborted) abort();
          else signal?.addEventListener('abort', abort, { once: true });
        });
      },
    }),
  });
  const user = addUser(4);
  const created = jobs.enqueue({
    user,
    chatId: 4,
    messageId: 14,
    outputFormat: 'text',
    media: descriptor('shutdown'),
  });
  db.prepare(
    'INSERT INTO job_segments (job_id, segment_index, payload_json, created_at) VALUES (?, ?, ?, ?)',
  ).run(
    created.job.id,
    0,
    JSON.stringify({ ok: true, processingMs: 10, result: { text: 'done-one', segments: [], words: [] } }),
    new Date().toISOString(),
  );
  created.start();
  const deadline = Date.now() + 5000;
  while (jobs.get(created.job.id).status !== 'processing' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(jobs.get(created.job.id).status, 'processing');
  await jobs.drain(100);
  const finalRow = jobs.get(created.job.id);
  assert.equal(finalRow.status, 'queued', 'shutdown should requeue, not cancel');
  assert.equal(finalRow.error_code, null);
  const checkpoints = db.prepare('SELECT COUNT(*) AS n FROM job_segments WHERE job_id = ?').get(created.job.id).n;
  assert.equal(checkpoints, 1, 'checkpoint must survive shutdown for resume');
  assert.equal(users.getUser(4).free_used, 0);
  db.close();
});
