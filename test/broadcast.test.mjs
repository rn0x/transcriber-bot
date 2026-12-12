import assert from 'node:assert/strict';
import test from 'node:test';
import { getConfig, resetConfigForTests } from '../src/config.mjs';
import { openDatabase } from '../src/db/index.mjs';
import { createUsersService } from '../src/services/users.mjs';
import { createBroadcastService } from '../src/services/broadcast.mjs';
import { createI18n } from '../src/services/i18n.mjs';

async function setup({ usersCount = 100, rate = 29 } = {}) {
  resetConfigForTests();
  const config = getConfig({
    BOT_TOKEN: '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    ADMIN_IDS: '999',
    DB_PATH: ':memory:',
    TZ: 'Asia/Riyadh',
    LOG_LEVEL: 'silent',
    BROADCAST_RATE: String(rate),
  });
  const logger = { info() {}, warn() {}, error() {}, debug() {}, fatal() {} };
  const db = openDatabase(':memory:');
  const users = createUsersService(db, config);
  const i18n = await createI18n();
  for (let index = 0; index < usersCount; index += 1) {
    users.ensureUser({ id: 1000 + index, first_name: `U${index}`, language_code: 'ar' });
  }
  const copied = [];
  const reports = [];
  let throttleOnce = null;
  const api = {
    async copyMessage(chatId, fromChatId, messageId) {
      if (throttleOnce !== null && chatId === throttleOnce) {
        throttleOnce = null;
        const error = new Error('Too Many Requests: retry after 1');
        error.error_code = 429;
        error.description = 'Too Many Requests: retry after 1';
        error.parameters = { retry_after: 1 };
        throw error;
      }
      if (chatId === 1005) {
        const error = new Error('Forbidden: bot was blocked by the user');
        error.error_code = 403;
        error.description = 'Forbidden: bot was blocked by the user';
        throw error;
      }
      copied.push(chatId);
    },
    async sendMessage(chatId, text) {
      reports.push({ chatId, text });
    },
  };
  const service = createBroadcastService({ db, api, users, i18n, logger, config });
  return {
    db,
    config,
    users,
    api,
    service,
    copied,
    reports,
    setThrottleOnce(id) {
      throttleOnce = id;
    },
  };
}

test('broadcast reaches 100 users, respects 429 and records failures', async () => {
  const { db, service, users, copied, reports, setThrottleOnce } = await setup();
  setThrottleOnce(1001);
  const { broadcast } = service.create(999, 999, 1);
  assert.equal(broadcast.total, 100);
  await service.runPending();
  const final = service.get(broadcast.id);
  assert.equal(final.status, 'done');
  assert.equal(final.sent + final.failed, 100);
  assert.equal(final.sent, 99);
  assert.equal(final.failed, 1);
  assert.ok(copied.length >= 98);
  const failures = db.prepare('SELECT * FROM broadcast_failures WHERE broadcast_id = ?').all(broadcast.id);
  assert.equal(failures.length, 1);
  assert.match(failures[0].error, /blocked/);
  assert.ok(reports.length >= 1, 'admin should receive a report');
  assert.match(reports[0].text, /100/);
  // The blocked user is flagged and excluded from the next broadcast.
  assert.equal(users.getUser(1005).blocked, 1);
  const next = service.create(999, 999, 1).broadcast;
  assert.equal(next.total, 99);
  db.close();
});

test('a pending broadcast resumes from the stored cursor after restart', async () => {
  const { db, service, copied } = await setup({ usersCount: 20 });
  // Simulate a crash after 10 users of an existing broadcast.
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO broadcasts (admin_id, source_chat_id, source_message_id, status, total, sent, failed, cursor_user_id, created_at, updated_at)
     VALUES (999, 999, 1, 'running', 20, 10, 0, ?, ?, ?)`,
  ).run(1009, now, now);
  const resumed = db.prepare("SELECT * FROM broadcasts WHERE status = 'running'").get();
  await service.runPending();
  const final = service.get(resumed.id);
  assert.equal(final.status, 'done');
  assert.equal(final.sent, 20);
  assert.ok(copied.includes(1000) === false, 'already-sent users must not be repeated');
  assert.ok(copied.includes(1019));
  db.close();
});
