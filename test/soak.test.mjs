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

const logger = { info() {}, warn() {}, error() {}, debug() {}, fatal() {} };

async function setup() {
  resetConfigForTests();
  const config = getConfig({
    BOT_TOKEN: '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    ADMIN_IDS: '999',
    DB_PATH: ':memory:',
    TMP_DIR: './test/.tmp/soak',
    TZ: 'Asia/Riyadh',
    LOG_LEVEL: 'silent',
    QUEUE_CONCURRENCY: '1',
    MAX_QUEUE: '200',
  });
  const db = openDatabase(':memory:');
  const i18n = await createI18n({ logger });
  const users = createUsersService(db, config);
  const settings = createSettingsService(db, config, logger);
  const quota = createQuotaService(db, config, settings);
  const audit = createAuditService(db, logger);
  const formatter = createFormatterService({ config, i18n });
  users.ensureUser({ id: 1, first_name: 'Soak', language_code: 'ar' });
  users.setVip(1, true);

  const api = {
    async editMessageText(chatId, messageId, text) {
      return { message_id: messageId, chat: { id: chatId }, text };
    },
    async sendMessage(chatId, text) {
      return { message_id: 1, chat: { id: chatId }, text };
    },
    async sendDocument(chatId) {
      return { message_id: 1, chat: { id: chatId } };
    },
  };
  const downloader = {
    async downloadFile(_fileId, targetDir) {
      return { path: `${targetDir}/source.oga`, size: 1024, fileName: 'voice.oga' };
    },
  };
  const media = {
    async probe() {
      return { durationSec: 30, audioStreams: [] };
    },
    async convertToSegments(_path, outputDir) {
      return {
        segments: [{ index: 0, path: `${outputDir}/segment-00000.wav`, durationSec: 30, offsetSec: 0 }],
        totalDurationSec: 30,
      };
    },
  };
  const transcriber = {
    async transcribeSegments() {
      return {
        text: 'نص اختبار لقياس الاستقرار '.repeat(20),
        segments: [{ index: 0, text: 'نص اختبار', startMs: 0, endMs: 1000 }],
        words: [{ text: 'نص', startMs: 0, endMs: 300, segment: 0 }],
        language: 'ar',
        durationSec: 30,
        processingSec: 1,
        speed: 30,
        model: 'fake',
        truncated: false,
        createdAt: new Date().toISOString(),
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
    adminNotifier: { async sendToAdmins() {} },
  });
  return { db, config, users, jobs, formatter };
}

test('100 consecutive jobs keep memory stable and do not leak queue state', { timeout: 120_000 }, async () => {
  const { db, jobs, users } = await setup();
  const rss = [];
  for (let index = 0; index < 100; index += 1) {
    const { job, start } = jobs.enqueue({
      user: users.getUser(1),
      chatId: 1,
      messageId: 1,
      outputFormat: 'text',
      media: {
        fileId: `file-${index}`,
        fileUniqueId: `unique-${index}`,
        fileName: 'voice.oga',
        mimeType: 'audio/ogg',
        size: 1024,
        duration: 30,
      },
    });
    start();
    await jobs.queue.onIdle();
    assert.equal(jobs.get(job.id).status, 'done');
    if (index % 10 === 9) rss.push(process.memoryUsage().rss);
  }
  const done = db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'done'").get().n;
  assert.equal(done, 100);
  assert.equal(jobs.activeCount(), 0);
  const growthMb = (rss[rss.length - 1] - rss[0]) / 1024 / 1024;
  console.log(`100-job soak RSS growth: ${growthMb.toFixed(1)} MB (last ${Math.round(rss[rss.length - 1] / 1024 / 1024)} MB)`);
  assert.ok(growthMb < 100, `RSS grew by ${growthMb.toFixed(1)} MB across 100 jobs`);
  db.close();
});

test('stale processing jobs are requeued and completed after restart', { timeout: 30_000 }, async () => {
  const { db, jobs, users } = await setup();
  const { job, start } = jobs.enqueue({
    user: users.getUser(1),
    chatId: 1,
    messageId: 1,
    outputFormat: 'text',
    media: {
      fileId: 'stale-file',
      fileUniqueId: 'stale-unique',
      fileName: 'voice.oga',
      mimeType: 'audio/ogg',
      size: 1024,
      duration: 30,
    },
  });
  start();
  await jobs.queue.onIdle();
  db.prepare("UPDATE jobs SET status = 'processing', updated_at = ? WHERE id = ?").run(
    new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    job.id,
  );
  await jobs.recover();
  await jobs.queue.onIdle();
  assert.equal(jobs.get(job.id).status, 'done');
  db.close();
});
