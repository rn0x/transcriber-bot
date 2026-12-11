import assert from 'node:assert/strict';
import test from 'node:test';
import { getConfig, resetConfigForTests } from '../src/config.mjs';

test('config validates and applies defaults', () => {
  resetConfigForTests();
  const config = getConfig({
    BOT_TOKEN: '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    ADMIN_IDS: '1, 2,2',
    DB_PATH: ':memory:',
    TMP_DIR: './test/.tmp',
    ASR_MODEL_PATH: './models/x.gguf',
    ASR_ACCURATE_MODEL_PATH: './models/y.gguf',
    FREE_ATTEMPTS: '7',
    DAILY_MINUTES: '90',
    MAX_FILE_MB: '1500',
    SUBSCRIPTION_FAIL_OPEN: 'true',
    TZ: 'Asia/Riyadh',
    LOG_LEVEL: 'silent',
  });
  assert.equal(config.adminIds.length, 2);
  assert.equal(config.freeAttempts, 7);
  assert.equal(config.dailyMinutes, 90);
  assert.equal(config.maxFileMb, 1500);
  assert.equal(config.subscriptionFailOpen, true);
  assert.equal(config.dbPath, ':memory:');
  assert.equal(config.timezone, 'Asia/Riyadh');
  assert.equal(config.defaultChannels.length, 2);
});

test('config rejects an invalid token', () => {
  resetConfigForTests();
  assert.throws(
    () =>
      getConfig({
        BOT_TOKEN: 'not-a-token',
        DB_PATH: ':memory:',
      }),
    /BOT_TOKEN/,
  );
});

test('config rejects an invalid timezone', () => {
  resetConfigForTests();
  assert.throws(
    () =>
      getConfig({
        BOT_TOKEN: '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        TZ: 'Not/AZone',
        DB_PATH: ':memory:',
      }),
    /Invalid TZ/,
  );
  resetConfigForTests();
});
