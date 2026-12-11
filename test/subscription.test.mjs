import assert from 'node:assert/strict';
import test from 'node:test';
import { getConfig, resetConfigForTests } from '../src/config.mjs';
import { openDatabase } from '../src/db/index.mjs';
import { sendSubscriptionPrompt } from '../src/bot/helpers.mjs';
import { createI18n } from '../src/services/i18n.mjs';
import { createSettingsService } from '../src/services/settings.mjs';
import { createSubscriptionService, normalizeChannelInput } from '../src/services/subscription.mjs';

function logger() {
  return { info() {}, warn() {}, error() {}, debug() {}, fatal() {} };
}

function setup({ failOpen = false } = {}) {
  resetConfigForTests();
  const config = getConfig({
    BOT_TOKEN: '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    ADMIN_IDS: '999',
    DB_PATH: ':memory:',
    TZ: 'Asia/Riyadh',
    LOG_LEVEL: 'silent',
    SUBSCRIPTION_FAIL_OPEN: String(failOpen),
  });
  const db = openDatabase(':memory:');
  const settings = createSettingsService(db, config, logger());
  if (failOpen) settings.set('fail_open', true);
  const statuses = new Map();
  const errors = new Map();
  const api = {
    async getChatMember(chatId, userId) {
      const key = `${chatId}:${userId}`;
      if (errors.has(key)) throw errors.get(key);
      return { status: statuses.get(key) ?? 'left' };
    },
  };
  const notifications = [];
  const service = createSubscriptionService({
    db,
    config,
    settings,
    api,
    logger: logger(),
    notifyAdmins: async (key, params) => {
      notifications.push({ key, params });
    },
  });
  service.ensureDefaultChannels();
  return { db, config, settings, api, service, statuses, errors, notifications };
}

test('channel input normalization accepts usernames, ids and invite links', () => {
  assert.deepEqual(normalizeChannelInput('@i8xApp'), {
    chatId: '@i8xApp',
    username: 'i8xApp',
    inviteLink: 'https://t.me/i8xApp',
  });
  assert.deepEqual(normalizeChannelInput('https://t.me/tqw24h'), {
    chatId: '@tqw24h',
    username: 'tqw24h',
    inviteLink: 'https://t.me/tqw24h',
  });
  assert.equal(normalizeChannelInput('-1001234567890').chatId, '-1001234567890');
  assert.throws(() => normalizeChannelInput('https://example.com/channel'));
  assert.throws(() => normalizeChannelInput('bad name'));
});

test('default channels are seeded and required membership is enforced', async () => {
  const { db, service, statuses } = setup();
  const channels = service.listChannels();
  assert.equal(channels.length, 2);
  assert.ok(channels.every((channel) => channel.require_all === 1));

  statuses.set('@i8xApp:1', 'member');
  let check = await service.check(1);
  assert.equal(check.ok, false);
  assert.equal(check.missing.length, 1);
  assert.equal(check.missing[0].chat_id, '@tqw24h');

  statuses.set('@tqw24h:1', 'administrator');
  check = await service.check(1, { force: true });
  assert.equal(check.ok, true);
  assert.equal(check.missing.length, 0);
  db.close();
});

test('accepted statuses are creator, administrator and member', async () => {
  const { db, service, statuses } = setup();
  for (const status of ['creator', 'administrator', 'member']) {
    statuses.set('@i8xApp:1', status);
    statuses.set('@tqw24h:1', status);
    const check = await service.check(1, { force: true });
    assert.equal(check.ok, true, `status ${status} should be accepted`);
  }
  for (const status of ['left', 'kicked', 'restricted']) {
    statuses.set('@i8xApp:1', status);
    statuses.set('@tqw24h:1', status);
    const check = await service.check(1, { force: true });
    assert.equal(check.ok, false, `status ${status} should be rejected`);
  }
  db.close();
});

test('membership results are cached for ten minutes', async () => {
  const { db, service, statuses } = setup();
  statuses.set('@i8xApp:1', 'member');
  statuses.set('@tqw24h:1', 'member');
  assert.equal((await service.check(1)).ok, true);
  statuses.set('@i8xApp:1', 'left');
  statuses.set('@tqw24h:1', 'left');
  assert.equal((await service.check(1)).ok, true, 'cached positive result should be reused');
  assert.equal((await service.check(1, { force: true })).ok, false, 'force bypasses the cache');
  db.close();
});

test('configuration errors notify admins and fail closed by default', async () => {
  const { db, service, statuses, errors, notifications } = setup();
  statuses.set('@tqw24h:1', 'member');
  errors.set('@i8xApp:1', { error_code: 403, description: 'Forbidden: bot is not a member of the channel chat' });
  const check = await service.check(1, { force: true });
  assert.equal(check.ok, false);
  assert.equal(check.unavailable, true);
  assert.equal(check.configurationError, true);
  assert.ok(notifications.length >= 1);
  assert.equal(notifications[0].key, 'adminAlerts.channelCheckFailed');
  const channel = service.listChannels().find((item) => item.chat_id === '@i8xApp');
  assert.match(channel.last_error, /not a member/);
  db.close();
});

test('fail-open allows access when a mandatory channel check is unavailable', async () => {
  const { db, service, statuses, errors } = setup({ failOpen: true });
  statuses.set('@tqw24h:1', 'member');
  errors.set('@i8xApp:1', { error_code: 403, description: 'Forbidden: bot is not a member' });
  const check = await service.check(1, { force: true });
  assert.equal(check.ok, true);
  assert.equal(check.failOpen, true);
  db.close();
});

test('a user-not-found error is treated as not joined, not as a config error', async () => {
  const { db, service, statuses, errors, notifications } = setup();
  statuses.set('@tqw24h:1', 'member');
  errors.set('@i8xApp:1', { error_code: 400, description: 'Bad Request: user not found' });
  const check = await service.check(1, { force: true });
  assert.equal(check.ok, false);
  assert.equal(check.unavailable, false);
  assert.equal(notifications.length, 0);
  db.close();
});

test('require_all=0 means one joined channel is enough', async () => {
  const { db, service, statuses } = setup();
  for (const channel of service.listChannels()) service.setRequireAll(channel.id, false);
  statuses.set('@i8xApp:1', 'member');
  const check = await service.check(1, { force: true });
  assert.equal(check.ok, true);
  db.close();
});

test('no enabled channels never counts as a subscription', async () => {
  const { db, service } = setup();
  for (const channel of service.listChannels()) service.setEnabled(channel.id, false);
  const check = await service.check(1, { force: true });
  assert.equal(check.ok, false);
  assert.equal(check.noChannels, true);
  db.close();
});

test('the subscription prompt requests only missing channels and marks status', async () => {
  const i18n = await createI18n({ logger: logger() });
  const missing = [{ title: 'tqw24h', chat_id: '@tqw24h' }];
  const check = {
    requiredMissing: missing,
    missing,
    channels: [
      { title: 'i8xApp', chatId: '@i8xApp', link: 'https://t.me/i8xApp', ok: true },
      { title: 'tqw24h', chatId: '@tqw24h', link: 'https://t.me/tqw24h', ok: false },
    ],
  };
  const sent = [];
  const api = {
    async sendMessage(chatId, text, options) {
      sent.push({ chatId, text, options });
    },
  };

  await sendSubscriptionPrompt(api, i18n, 'ar', check, 1);
  assert.ok(sent[0].text.includes('tqw24h'), 'missing channel must be requested');
  assert.ok(!sent[0].text.includes('i8xApp'), 'joined channel must not be requested');
  const urls = sent[0].options.reply_markup.inline_keyboard.flat().filter((button) => button.url);
  assert.equal(urls.length, 1);
  assert.ok(urls[0].url.includes('tqw24h'));

  await sendSubscriptionPrompt(api, i18n, 'ar', check, 1, { showStatus: true });
  assert.ok(sent[1].text.includes('✅ i8xApp — منضم'));
  assert.ok(sent[1].text.includes('❌ tqw24h — غير منضم'));
});
