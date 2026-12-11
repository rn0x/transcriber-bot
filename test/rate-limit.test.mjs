import assert from 'node:assert/strict';
import test from 'node:test';
import { getConfig, resetConfigForTests } from '../src/config.mjs';
import { openDatabase } from '../src/db/index.mjs';
import { createUsersService } from '../src/services/users.mjs';
import { createAuditService } from '../src/services/audit.mjs';
import { createRateLimiter } from '../src/services/rate-limit.mjs';

function setup() {
  resetConfigForTests();
  const config = getConfig({
    BOT_TOKEN: '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    ADMIN_IDS: '999',
    DB_PATH: ':memory:',
    TZ: 'Asia/Riyadh',
    LOG_LEVEL: 'silent',
  });
  const logger = { info() {}, warn() {}, error() {}, debug() {}, fatal() {} };
  const db = openDatabase(':memory:');
  const users = createUsersService(db, config);
  const audit = createAuditService(db, logger);
  const limiter = createRateLimiter({ db, users, audit, config, logger });
  return { db, users, audit, limiter, logger };
}

test('rapid messages escalate from warning to mute to automatic ban', () => {
  const { db, users, limiter } = setup();
  users.ensureUser({ id: 1, first_name: 'U', language_code: 'ar' });
  assert.equal(limiter.checkMessage(1).allowed, true);
  const actions = [];
  for (let index = 0; index < 10; index += 1) actions.push(limiter.checkMessage(1));
  assert.equal(actions[0].action, 'warn');
  assert.equal(actions[0].count, 1);
  assert.equal(actions[1].action, 'warn');
  assert.equal(actions[2].action, 'mute');
  assert.equal(actions[9].action, 'ban');
  assert.equal(users.getUser(1).is_banned, 1);
  const violations = db.prepare('SELECT COUNT(*) AS n FROM rate_violations WHERE user_id = 1').get().n;
  assert.equal(violations, 10);
  db.close();
});

test('admins bypass rate limiting', () => {
  const { db, users, limiter } = setup();
  users.ensureUser({ id: 999, first_name: 'Admin', language_code: 'ar' });
  for (let index = 0; index < 20; index += 1) {
    assert.equal(limiter.checkMessage(999).allowed, true);
  }
  assert.equal(users.getUser(999).is_banned, 0);
  db.close();
});

test('job submissions are limited to one every 30 seconds', () => {
  const { db, users, limiter } = setup();
  users.ensureUser({ id: 2, first_name: 'U', language_code: 'ar' });
  assert.equal(limiter.checkJob(2).allowed, true);
  const second = limiter.checkJob(2);
  assert.equal(second.allowed, false);
  assert.equal(second.reason, 'too_fast');
  assert.equal(second.kind, 'job');
  assert.equal(second.action, 'wait');
  assert.ok(second.retryAfterMs > 0);
  const violations = db.prepare('SELECT COUNT(*) AS n FROM rate_violations WHERE user_id = 2').get().n;
  assert.equal(violations, 0, 'job pacing must not count as abuse');
  db.close();
});

test('mute state is exposed for the auth middleware', () => {
  const { db, users, limiter } = setup();
  const user = users.ensureUser({ id: 3, first_name: 'U', language_code: 'ar' });
  users.mute(3, Date.now() + 60_000);
  assert.equal(limiter.isMuted(users.getUser(3)), true);
  assert.equal(limiter.isMuted(user), false);
  db.close();
});
