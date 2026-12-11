import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getConfig, resetConfigForTests } from '../src/config.mjs';
import { createDownloadService } from '../src/services/download.mjs';

const TMP = path.resolve('test/.tmp/download');
const SAMPLE = path.resolve('test/fixtures/jfk.wav');
const logger = { info() {}, warn() {}, error() {}, debug() {}, fatal() {} };

function setup(filePath) {
  resetConfigForTests();
  const config = getConfig({
    BOT_TOKEN: '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    ADMIN_IDS: '1',
    DB_PATH: ':memory:',
    TMP_DIR: TMP,
    TZ: 'Asia/Riyadh',
    LOG_LEVEL: 'silent',
    TELEGRAM_API_ROOT: 'http://127.0.0.1:1',
  });
  const api = {
    async getFile() {
      return { file_id: 'f', file_unique_id: 'u', file_path: filePath, file_size: 352078 };
    },
  };
  return { config, service: createDownloadService({ config, api, logger }) };
}

test('local Bot API absolute paths are streamed straight from disk', async () => {
  await fs.mkdir(TMP, { recursive: true });
  const target = path.join(TMP, 'job-local');
  const { service } = setup(SAMPLE);
  const result = await service.downloadFile('f', target, { maxBytes: 10 * 1024 * 1024 });
  const original = await fs.stat(SAMPLE);
  assert.equal(result.size, original.size);
  assert.ok(result.path.startsWith(target));
  await fs.rm(target, { recursive: true, force: true });
});

test('the local file path is still subject to the byte cap', async () => {
  await fs.mkdir(TMP, { recursive: true });
  const { service } = setup(SAMPLE);
  await assert.rejects(
    () => service.downloadFile('f', path.join(TMP, 'job-small'), { maxBytes: 1000 }),
    (error) => error.code === 'FILE_TOO_LARGE',
  );
});

test('the fallback URL preserves an absolute local file path', () => {
  const { service } = setup('/var/lib/telegram-bot-api/123/file_1.oga');
  assert.equal(
    service.fileUrl('/var/lib/telegram-bot-api/123/file_1.oga'),
    'http://127.0.0.1:1/file/bot123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/var/lib/telegram-bot-api/123/file_1.oga',
  );
  assert.equal(
    service.fileUrl('voice/file_1.oga'),
    'http://127.0.0.1:1/file/bot123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/voice/file_1.oga',
  );
});
