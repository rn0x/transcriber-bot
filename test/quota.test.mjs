import assert from 'node:assert/strict';
import test from 'node:test';
import { getConfig, resetConfigForTests } from '../src/config.mjs';
import { openDatabase } from '../src/db/index.mjs';
import { createUsersService } from '../src/services/users.mjs';
import { createSettingsService } from '../src/services/settings.mjs';
import { createQuotaService } from '../src/services/quota.mjs';
import { localDay, startOfLocalDayIso } from '../src/utils/time.mjs';

function setup() {
  resetConfigForTests();
  const config = getConfig({
    BOT_TOKEN: '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    ADMIN_IDS: '999',
    DB_PATH: ':memory:',
    TZ: 'Asia/Riyadh',
    DAILY_MINUTES: '120',
    FREE_ATTEMPTS: '5',
    LOG_LEVEL: 'silent',
  });
  const logger = { info() {}, warn() {}, error() {}, debug() {}, fatal() {} };
  const db = openDatabase(':memory:');
  const settings = createSettingsService(db, config, logger);
  const users = createUsersService(db, config);
  const quota = createQuotaService(db, config, settings);
  return { config, db, settings, users, quota, logger };
}

test('local day follows the configured timezone, not UTC', () => {
  assert.equal(localDay(new Date('2026-01-01T21:30:00Z'), 'Asia/Riyadh'), '2026-01-02');
  assert.equal(localDay(new Date('2026-01-01T20:59:00Z'), 'Asia/Riyadh'), '2026-01-01');
  assert.equal(localDay(new Date('2026-01-01T21:30:00Z'), 'UTC'), '2026-01-01');
  assert.equal(startOfLocalDayIso(new Date('2026-01-01T21:30:00Z'), 'Asia/Riyadh'), '2026-01-01T21:00:00.000Z');
  assert.equal(startOfLocalDayIso(new Date('2026-01-01T10:00:00Z'), 'UTC'), '2026-01-01T00:00:00.000Z');
});

test('free attempts decrement and the subscribed daily quota applies', () => {
  const { db, settings, users, quota } = setup();
  const user = users.ensureUser({ id: 1, first_name: 'A', language_code: 'ar' });
  assert.equal(quota.freeAttemptsRemaining(user), 5);
  assert.equal(quota.freeAttemptsExhausted(user), false);
  for (let i = 0; i < 5; i += 1) users.addFreeUsed(1);
  assert.equal(quota.freeAttemptsExhausted(users.getUser(1)), true);

  let check = quota.check(users.getUser(1), 600, { subscribed: false });
  assert.equal(check.ok, true, 'free users are not subject to the daily minute quota');

  check = quota.check(users.getUser(1), 60, { subscribed: true });
  assert.equal(check.ok, true);
  assert.equal(check.limitSec, 120 * 60);
  quota.addUsage(1, 60);
  quota.addUsage(1, 7140);
  check = quota.check(users.getUser(1), 1, { subscribed: true });
  assert.equal(check.ok, false);
  assert.equal(check.remainingSec, 0);

  users.setVip(1, true);
  check = quota.check(users.getUser(1), 99999, { subscribed: true });
  assert.equal(check.ok, true);
  assert.equal(check.unlimited, true);

  users.setVip(1, false);
  users.resetFreeUsed(1);
  for (let i = 0; i < 5; i += 1) users.addFreeUsed(1);
  assert.equal(quota.freeAttemptsExhausted(users.getUser(1)), true);
  users.grantAttempts(1, 2);
  assert.equal(quota.freeAttemptsRemaining(users.getUser(1)), 2);
  assert.equal(quota.freeAttemptsExhausted(users.getUser(1)), false);
  users.resetFreeUsed(1);
  assert.equal(quota.freeAttemptsRemaining(users.getUser(1)), 5);

  settings.set('daily_minutes', 10);
  users.setVip(1, false);
  check = quota.check(users.getUser(1), 60, { subscribed: true });
  assert.equal(check.limitSec, 600);

  users.setDailyMinutes(1, 30);
  check = quota.check(users.getUser(1), 60, { subscribed: true });
  assert.equal(check.limitSec, 1800);

  quota.resetUsage(1);
  assert.equal(quota.getUsage(1).seconds, 0);
  db.close();
});

test('usage records jobs and seconds per local day', () => {
  const { db, users, quota } = setup();
  users.ensureUser({ id: 1, first_name: 'A', language_code: 'ar' });
  quota.addUsage(1, 30);
  quota.addUsage(1, 45);
  const usage = quota.getUsage(1);
  assert.equal(usage.seconds, 75);
  assert.equal(usage.jobs, 2);
  db.close();
});
