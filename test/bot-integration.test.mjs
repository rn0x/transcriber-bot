import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { getConfig, resetConfigForTests } from '../src/config.mjs';
import { openDatabase } from '../src/db/index.mjs';
import { createI18n } from '../src/services/i18n.mjs';
import { createBot } from '../src/bot/index.mjs';
import { createTelegramMock, readFixture } from './helpers/telegram-mock.mjs';

const TOKEN = '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const ADMIN_ID = 999;
const SAMPLE = path.resolve('test/fixtures/jfk.wav');
const TMP = path.resolve('test/.tmp/bot-int');

const logger = { info() {}, warn() {}, error() {}, debug() {}, fatal() {} };

function fakeTranscriber() {
  return {
    async transcribeSegments(segments, { onProgress } = {}) {
      onProgress?.({ segmentIndex: 0, segmentCount: segments.length, percent: 100 });
      const durationSec = segments.reduce((sum, segment) => sum + segment.durationSec, 0);
      return {
        text: 'السلام عليكم هذا نص تجريبي للاختبار',
        segments: [
          { index: 0, text: 'السلام عليكم هذا نص تجريبي للاختبار', startMs: 0, endMs: Math.round(durationSec * 1000) },
        ],
        words: [
          { text: 'السلام', startMs: 0, endMs: 400, segment: 0 },
          { text: 'عليكم', startMs: 400, endMs: 800, segment: 0 },
          { text: 'هذا', startMs: 800, endMs: 1000, segment: 0 },
          { text: 'نص', startMs: 1000, endMs: 1200, segment: 0 },
          { text: 'تجريبي', startMs: 1200, endMs: 1700, segment: 0 },
        ],
        language: 'ar',
        durationSec,
        processingSec: 0.1,
        speed: durationSec / 0.1,
        model: 'fake-nano',
        truncated: false,
        createdAt: new Date().toISOString(),
      };
    },
    async close() {},
    isReady() {
      return true;
    },
    info() {
      return null;
    },
    modelPathFor() {
      return 'fake';
    },
  };
}

async function setup(t) {
  const botUser = { id: 777, is_bot: true, first_name: 'Test Bot', username: 'test_bot', can_join_groups: true };
  const mock = await createTelegramMock({
    token: TOKEN,
    botUser,
    filePath: SAMPLE,
    fileBuffer: readFixture(SAMPLE),
  });
  resetConfigForTests();
  const config = getConfig({
    BOT_TOKEN: TOKEN,
    ADMIN_IDS: String(ADMIN_ID),
    DB_PATH: ':memory:',
    TMP_DIR: TMP,
    TZ: 'Asia/Riyadh',
    LOG_LEVEL: 'silent',
    FREE_ATTEMPTS: '5',
    DAILY_MINUTES: '120',
    MAX_FILE_MB: '2000',
    MAX_DURATION_MIN: '180',
    TELEGRAM_API_ROOT: mock.apiRoot,
    SUBSCRIPTION_FAIL_OPEN: 'false',
  });
  fs.mkdirSync(TMP, { recursive: true });
  const db = openDatabase(':memory:');
  const i18n = await createI18n({ logger });
  const { bot, services, shutdown } = await createBot({
    config,
    db,
    logger,
    i18n,
    overrides: { transcriber: fakeTranscriber(), background: false },
  });

  let updateId = 1;
  let messageId = 1;
  async function send(message, from) {
    const update = {
      update_id: updateId++,
      message: {
        message_id: messageId++,
        date: Math.floor(Date.now() / 1000),
        chat: { id: from.id, type: 'private' },
        from,
        ...message,
      },
    };
    await bot.handleUpdate(update);
  }
  async function sendCommand(command, from) {
    await send(
      {
        text: command,
        entities: [{ type: 'bot_command', offset: 0, length: command.split(' ')[0].length }],
      },
      from,
    );
  }
  async function sendCallback(data, from, message) {
    await bot.handleUpdate({
      update_id: updateId++,
      callback_query: {
        id: `cb-${updateId}`,
        from,
        chat_instance: 'test',
        data,
        message:
          message ?? {
            message_id: 5000 + updateId,
            date: Math.floor(Date.now() / 1000),
            chat: { id: from.id, type: 'private' },
          },
      },
    });
  }
  async function sendGroup(message, from) {
    await bot.handleUpdate({
      update_id: updateId++,
      message: {
        message_id: 9000 + updateId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: -1001234567890, type: 'supergroup', title: 'Test Group' },
        from,
        ...message,
      },
    });
  }
  function voiceMessage(fileUniqueId = 'unique-voice-1') {
    return {
      voice: {
        file_id: 'voice-file-1',
        file_unique_id: fileUniqueId,
        duration: 11,
        mime_type: 'audio/ogg',
        file_size: 352078,
      },
    };
  }
  function user(id) {
    return { id, is_bot: false, first_name: `User${id}`, language_code: 'ar' };
  }

  async function pickLanguage(from, code = 'auto') {
    const prompt = [...mock.messages]
      .reverse()
      .find(
        (message) =>
          message.chat?.id === from.id &&
          (message.reply_markup?.inline_keyboard ?? [])
            .flat()
            .some((button) => String(button.callback_data ?? '').startsWith('picklang:')),
      );
    assert.ok(prompt, 'language picker should be sent');
    const button = (prompt.reply_markup.inline_keyboard ?? [])
      .flat()
      .find((item) => String(item.callback_data ?? '').endsWith(`:${code}`));
    assert.ok(button, `language button ${code} should exist`);
    await sendCallback(button.callback_data, from, prompt);
    return prompt;
  }

  t.after(async () => {
    await shutdown({ timeoutMs: 2000 }).catch(() => {});
    mock.close();
    db.close();
  });

  return {
    mock,
    config,
    db,
    i18n,
    bot,
    services,
    send,
    sendCommand,
    sendCallback,
    sendGroup,
    pickLanguage,
    voiceMessage,
    user,
  };
}

async function waitForJob(db, predicate = 'status = \'done\'', timeoutMs = 20_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const job = db.prepare(`SELECT * FROM jobs WHERE ${predicate} ORDER BY created_at DESC LIMIT 1`).get();
    if (job) return job;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Timed out waiting for job');
}

test('voice message is transcribed locally and consumes exactly one free attempt', { timeout: 60_000 }, async (t) => {
  const { mock, db, services, send, sendCallback, pickLanguage, voiceMessage, user } = await setup(t);
  const from = user(1);
  await send(voiceMessage(), from);
  await pickLanguage(from, 'en');
  const job = await waitForJob(db);
  assert.equal(job.status, 'done');
  assert.equal(job.user_id, 1);
  assert.equal(job.asr_language, 'en');
  assert.equal(job.cache_hit, 0);
  const fresh = services.users.getUser(1);
  assert.equal(fresh.free_used, 1);
  const usage = services.quota.getUsage(1);
  assert.ok(usage.seconds > 10);
  const sent = mock.messages.filter((message) => message.chat?.id === 1).map((message) => message.text ?? '');
  assert.ok(sent.some((text) => text.includes('السلام عليكم')), 'transcript should be delivered as text');
  assert.ok(mock.calls.some((call) => call.method === 'sendMessage'));

  await sendCallback(`fmt:${job.id}:txt`, from);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(mock.callsOf('sendDocument').length >= 1, 'owner should be able to request a TXT document');
});

test('a cached file is delivered again without consuming another attempt', { timeout: 60_000 }, async (t) => {
  const { mock, db, services, send, pickLanguage, voiceMessage, user } = await setup(t);
  const from = user(1);
  await send(voiceMessage('cache-unique'), from);
  await pickLanguage(from, 'auto');
  await waitForJob(db);
  const before = services.users.getUser(1).free_used;
  await new Promise((resolve) => setTimeout(resolve, 2200));
  await send(voiceMessage('cache-unique'), from);
  await pickLanguage(from, 'auto');
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(services.users.getUser(1).free_used, before);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 1);
});

test('a second file within 30s gets a clear wait message without a violation', { timeout: 30_000 }, async (t) => {
  const { mock, db, send, pickLanguage, voiceMessage, user } = await setup(t);
  const from = user(11);
  await send(voiceMessage('pacing-one'), from);
  await pickLanguage(from, 'auto');
  await waitForJob(db);
  await new Promise((resolve) => setTimeout(resolve, 2200));
  await send(voiceMessage('pacing-two'), from);
  await pickLanguage(from, 'auto');
  await new Promise((resolve) => setTimeout(resolve, 300));

  const notice = mock.messages.find(
    (message) =>
      message.chat?.id === 11 &&
      String(message.text ?? '').includes('لا يمكن بدء تفريغ جديد'),
  );
  assert.ok(notice, 'the wait message should explain the 30s job pacing');
  const violations = db.prepare('SELECT COUNT(*) AS n FROM rate_violations WHERE user_id = 11').get().n;
  assert.equal(violations, 0, 'job pacing must not create a rate-limit violation');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE user_id = 11').get().n, 1);
});

test('start followed by a reply-keyboard language button is not rate limited', { timeout: 20_000 }, async (t) => {
  const { db, send, sendCommand, user } = await setup(t);
  const from = user(12);
  await sendCommand('/start', from);
  await send({ text: 'العربية' }, from);
  const violations = db.prepare('SELECT COUNT(*) AS n FROM rate_violations WHERE user_id = 12').get().n;
  assert.equal(violations, 0, 'UI navigation must not count as spam');
  assert.equal(db.prepare('SELECT language FROM users WHERE id = 12').get().language, 'ar');
});

test('the subscription gate blocks non-members and the retry button verifies membership', { timeout: 60_000 }, async (t) => {
  const { mock, db, services, send, sendCallback, voiceMessage, user } = await setup(t);
  const from = user(2);
  services.users.ensureUser(from);
  db.prepare('UPDATE users SET free_used = 5 WHERE id = 2').run();
  await send(voiceMessage('sub-unique'), from);
  const prompt = mock.messages.find(
    (message) => message.chat?.id === 2 && String(message.text ?? '').includes('الاشتراك مطلوب'),
  );
  assert.ok(prompt, 'subscription prompt should be sent');
  const buttons = (prompt.reply_markup?.inline_keyboard ?? []).flat();
  assert.ok(buttons.filter((button) => button.url).length >= 2, 'both channel links must be present');
  assert.ok(buttons.some((button) => button.callback_data === 'sub:check'));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE user_id = 2').get().n, 0);

  mock.setMembership('@i8xApp', 2, 'member');
  await sendCallback('sub:check', from);
  const partial = mock.messages.find(
    (message) => message.chat?.id === 2 && String(message.text ?? '').includes('حالة القنوات'),
  );
  assert.ok(partial, 'verification must show each channel status');
  assert.ok(partial.text.includes('✅ i8xApp — منضم'));
  assert.ok(partial.text.includes('❌ tqw24h — غير منضم'));

  mock.setMembership('@tqw24h', 2, 'member');
  await sendCallback('sub:check', from);
  const verified = mock.messages.find(
    (message) => String(message.text ?? '').includes('تم التحقق من الاشتراك'),
  );
  assert.ok(verified, 'subscription verification should succeed');
  assert.ok(verified.text.includes('✅ i8xApp — منضم'));
  assert.ok(verified.text.includes('✅ tqw24h — منضم'));
});

test('the same file is not processed twice concurrently', { timeout: 60_000 }, async (t) => {
  const { db, services, send, pickLanguage, voiceMessage, user } = await setup(t);
  const from = user(6);
  await send(voiceMessage('repeat-unique'), from);
  await pickLanguage(from, 'auto');
  await waitForJob(db);
  db.prepare("UPDATE jobs SET status = 'queued' WHERE id = ?").run(
    db.prepare('SELECT id FROM jobs LIMIT 1').get().id,
  );
  services.users.addFreeUsed(6, -1);
  await new Promise((resolve) => setTimeout(resolve, 2200));
  await send(voiceMessage('repeat-unique'), from);
  const jobs = db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE user_id = 6').get().n;
  assert.equal(jobs, 1);
});

test('subscribed users are blocked when the daily minute quota is insufficient', { timeout: 30_000 }, async (t) => {
  const { mock, db, services, send, voiceMessage, user } = await setup(t);
  const from = user(10);
  services.users.ensureUser(from);
  db.prepare('UPDATE users SET free_used = 5 WHERE id = 10').run();
  services.quota.addUsage(10, 7200);
  mock.setMembership('@i8xApp', 10, 'member');
  mock.setMembership('@tqw24h', 10, 'member');
  await send(voiceMessage('quota-unique'), from);
  const notice = mock.messages.find(
    (message) => message.chat?.id === 10 && String(message.text ?? '').includes('حصتك المتبقية'),
  );
  assert.ok(notice, 'quota rejection message expected');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE user_id = 10').get().n, 0);
  assert.equal(services.users.getUser(10).free_used, 5);
});

test('rapid messages trigger rate limiting and end in an automatic ban', { timeout: 30_000 }, async (t) => {
  const { db, send, user } = await setup(t);
  const from = user(3);
  for (let index = 0; index < 4; index += 1) {
    await send({ text: 'hello' }, from);
  }
  const muted = db.prepare('SELECT muted_until, is_banned FROM users WHERE id = 3').get();
  assert.ok(muted.muted_until > Date.now(), 'third violation should mute for 10 minutes');
  assert.equal(muted.is_banned, 0);
  // Simulate each 10-minute mute expiring; the 10th violation bans the user.
  for (let index = 0; index < 7; index += 1) {
    db.prepare('UPDATE users SET muted_until = NULL WHERE id = 3').run();
    await send({ text: 'hello' }, from);
  }
  const row = db.prepare('SELECT is_banned FROM users WHERE id = 3').get();
  assert.equal(row.is_banned, 1);
  const violations = db.prepare('SELECT COUNT(*) AS n FROM rate_violations WHERE user_id = 3').get().n;
  assert.equal(violations, 10);
  // The remaining burst (20 messages total) is blocked without quota use.
  for (let index = 0; index < 9; index += 1) await send({ text: 'hello' }, from);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE user_id = 3').get().n, 0);
  assert.equal(db.prepare('SELECT free_used FROM users WHERE id = 3').get().free_used, 0);
});

test('disabled subscription channels block exhausted free users instead of granting access', { timeout: 20_000 }, async (t) => {
  const { mock, db, services, send, voiceMessage, user } = await setup(t);
  for (const channel of services.subscription.listChannels()) {
    services.subscription.setEnabled(channel.id, false);
  }
  const from = user(14);
  services.users.ensureUser(from);
  db.prepare('UPDATE users SET free_used = 5 WHERE id = 14').run();
  await send(voiceMessage('nochannels-unique'), from);
  const notice = mock.messages.find(
    (message) =>
      message.chat?.id === 14 &&
      String(message.text ?? '').includes('لا توجد قنوات اشتراك مفعّلة'),
  );
  assert.ok(notice, 'no-channels misconfiguration must block, not subscribe');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE user_id = 14').get().n, 0);
});

test('the first /start shows the enabled channels once and never repeats', { timeout: 20_000 }, async (t) => {
  const { mock, services, sendCommand, user } = await setup(t);
  const from = user(15);
  const onboardingMessages = () =>
    mock.messages.filter(
      (message) =>
        message.chat?.id === 15 &&
        (message.reply_markup?.inline_keyboard ?? [])
          .flat()
          .some((button) => /^https:\/\/t\.me\//.test(String(button.url ?? ''))),
    );

  await sendCommand('/start', from);
  assert.equal(onboardingMessages().length, 1, 'first /start must show the channel links');
  assert.ok(onboardingMessages()[0].text.includes('محاولة مجانية'));
  assert.equal(services.users.getUser(15).onboarded, 1);

  await sendCommand('/start', from);
  assert.equal(onboardingMessages().length, 1, 'onboarding must not repeat on later starts');
});

test('groups and supergroups are ignored completely, including admins', { timeout: 20_000 }, async (t) => {
  const { mock, db, sendGroup, user } = await setup(t);
  await sendGroup({ text: '/admin', entities: [{ type: 'bot_command', offset: 0, length: 6 }] }, user(999));
  await sendGroup({ text: 'hello' }, user(13));
  await sendGroup({ text: '/start', entities: [{ type: 'bot_command', offset: 0, length: 6 }] }, user(13));
  assert.equal(mock.callsOf('sendMessage').length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 0);
});

test('a blocked user is flagged, charged nothing, and does not alert admins', { timeout: 60_000 }, async (t) => {
  const { mock, db, services, send, pickLanguage, voiceMessage, user } = await setup(t);
  const from = user(16);
  await send(voiceMessage('blocked-unique'), from);
  mock.setSendMessageError(16, 403, 'Forbidden: bot was blocked by the user');
  await pickLanguage(from, 'auto');
  const job = await waitForJob(db, "status = 'failed'");
  assert.equal(job.user_id, 16);
  assert.equal(job.error_code, 'USER_BLOCKED');
  assert.equal(services.users.getUser(16).blocked, 1);
  assert.equal(services.users.getUser(16).free_used, 0);
  const adminAlert = mock.messages.find(
    (message) => message.chat?.id === ADMIN_ID && String(message.text ?? '').includes('فشلت وظيفة'),
  );
  assert.equal(adminAlert, undefined, 'blocked users must not alert admins');
});

test('the admin users panel paginates instead of sending one huge message', { timeout: 20_000 }, async (t) => {
  const { mock, services, sendCallback, sendCommand, user } = await setup(t);
  for (let id = 200; id < 214; id += 1) {
    services.users.ensureUser({ id, is_bot: false, first_name: `U${id}`, language_code: 'ar' });
  }
  await sendCommand('/admin', user(ADMIN_ID));
  await sendCallback('admin:users', user(ADMIN_ID));
  const page1 = mock.messages.find(
    (message) => message.chat?.id === ADMIN_ID && String(message.text ?? '').includes('الصفحة 1 من 2'),
  );
  assert.ok(page1, 'first page should render');
  assert.equal((page1.text.match(/^• /gm) ?? []).length, 10);
  assert.ok(page1.text.includes('/setquota [id|@username] [minutes|off] — تحديد الحصة اليومية'));

  await sendCallback('admin:users:2', user(ADMIN_ID));
  const page2 = mock.messages.find(
    (message) => message.chat?.id === ADMIN_ID && String(message.text ?? '').includes('الصفحة 2 من 2'),
  );
  assert.ok(page2, 'second page should render');
  assert.equal((page2.text.match(/^• /gm) ?? []).length, 5);
});

test('admin help explains every admin command', { timeout: 20_000 }, async (t) => {
  const { mock, sendCommand, user } = await setup(t);
  await sendCommand('/adminhelp', user(ADMIN_ID));
  const help = mock.messages.find(
    (message) => message.chat?.id === ADMIN_ID && String(message.text ?? '').includes('أوامر المدير'),
  );
  assert.ok(help, 'admin help should be sent');
  assert.ok(help.text.includes('/grant [id|@username] [count] — منح محاولات إضافية'));
  assert.ok(help.text.includes('/testchannel [id] — اختبار صلاحية البوت'));
  assert.ok(help.text.includes('/broadcast — بث رسالة للمستخدمين'));
});

test('admin commands are protected and callback actions reject non-owners', { timeout: 30_000 }, async (t) => {
  const { mock, db, services, send, sendCommand, sendCallback, pickLanguage, voiceMessage, user } = await setup(t);
  await sendCommand('/admin', user(4));
  assert.ok(
    mock.messages.some((message) => message.chat?.id === 4 && String(message.text).includes('للمديرين فقط')),
    'non-admin must be rejected',
  );

  await sendCommand('/admin', user(ADMIN_ID));
  assert.ok(
    mock.messages.some((message) => message.chat?.id === ADMIN_ID && String(message.text).includes('لوحة المدير')),
    'admin should see the panel',
  );

  await send(voiceMessage('owner-unique'), user(1));
  await pickLanguage(user(1), 'auto');
  const job = await waitForJob(db);
  await sendCallback(`fmt:${job.id}:sql`, user(5));
  const answer = mock.callsOf('answerCallbackQuery').find((call) => /ليست لك/.test(String(call.body?.text ?? '')));
  assert.ok(answer, 'a forged format callback must be rejected');
});

test('maintenance mode blocks users but not admins', { timeout: 30_000 }, async (t) => {
  const { mock, services, sendCommand, user } = await setup(t);
  services.settings.set('maintenance', true);
  await sendCommand('/start', user(7));
  assert.ok(
    mock.messages.some((message) => message.chat?.id === 7 && String(message.text).includes('وضع الصيانة')),
    'maintenance notice expected',
  );
  await sendCommand('/admin', user(ADMIN_ID));
  assert.ok(
    mock.messages.some((message) => message.chat?.id === ADMIN_ID && String(message.text).includes('لوحة المدير')),
    'admins bypass maintenance',
  );
  services.settings.set('maintenance', false);
});

test('invalid callback data is rejected without side effects', { timeout: 20_000 }, async (t) => {
  const { mock, sendCallback, user } = await setup(t);
  await sendCallback('admin:set:maintenance:on', user(8));
  const answer = mock.callsOf('answerCallbackQuery').find((call) => /للمديرين فقط/.test(String(call.body?.text ?? '')));
  assert.ok(answer, 'non-admin forged admin callback must be rejected');
  await sendCallback('nonsense:payload', user(8));
  const invalid = mock.callsOf('answerCallbackQuery').find((call) => /زر غير صالح/.test(String(call.body?.text ?? '')));
  assert.ok(invalid, 'unknown callback data must be rejected');
});

test('admin can route long files to the fast model from settings', { timeout: 20_000 }, async (t) => {
  const { mock, services, sendCallback, sendCommand, user } = await setup(t);
  await sendCallback('admin:set:long_fast_threshold_min:30', user(ADMIN_ID));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(services.settings.get('long_fast_threshold_min'), 30);
  const settingsMessage = [...mock.messages]
    .reverse()
    .find((message) => message.chat?.id === ADMIN_ID && String(message.text ?? '').includes('30'));
  assert.ok(settingsMessage, 'settings panel should be re-rendered with the new threshold');
  await sendCommand('/set long_fast_threshold_min 0', user(ADMIN_ID));
  assert.equal(services.settings.get('long_fast_threshold_min'), 0);
});

test('admin system panel shows detected hardware, pools and active jobs', { timeout: 20_000 }, async (t) => {
  const { mock, sendCommand, user } = await setup(t);
  await sendCommand('/system', user(ADMIN_ID));
  const message = [...mock.messages]
    .reverse()
    .find((item) => item.chat?.id === ADMIN_ID && String(item.text ?? '').includes('حالة النظام'));
  assert.ok(message, 'system panel should be sent');
  assert.match(message.text, /وضع الإعداد التلقائي/);
  assert.match(message.text, /الطلبات النشطة/);
});

test('admin queue paginates active jobs with media type and duration details', { timeout: 20_000 }, async (t) => {
  const { mock, db, services, sendCommand, sendCallback, user } = await setup(t);
  services.users.ensureUser({ id: 31, username: 'queue_user', first_name: 'Queue User', language_code: 'ar' });
  const insert = db.prepare(`
    INSERT INTO jobs (
      id, user_id, chat_id, message_id, status, stage, file_name, mime_type, media_kind,
      size_bytes, duration_sec, output_format, asr_language, progress, priority, attempts,
      created_at, updated_at
    ) VALUES (?, 31, 31, NULL, ?, ?, ?, ?, ?, ?, ?, 'text', 'ar', ?, 0, 1, ?, ?)
  `);
  const base = Date.parse('2026-12-22T10:00:00.000Z');
  for (let index = 0; index < 8; index += 1) {
    const queued = index === 7;
    const id = `0000000${index}-1111-4111-8111-111111111111`;
    insert.run(
      id,
      queued ? 'queued' : 'processing',
      queued ? null : 'transcribe',
      `file-${index}`,
      index % 2 === 0 ? 'audio/ogg' : 'video/mp4',
      index % 2 === 0 ? 'voice' : 'video',
      1_500_000 + index,
      index === 1 ? 3661 : 125 + index,
      queued ? 0 : 20 + index,
      new Date(base + index * 60_000).toISOString(),
      new Date(base + index * 60_000).toISOString(),
    );
  }
  await sendCommand('/queue', user(ADMIN_ID));
  const page1 = [...mock.messages]
    .reverse()
    .find((message) => message.chat?.id === ADMIN_ID && String(message.text ?? '').includes('طابور المعالجة'));
  assert.ok(page1, 'queue page should be sent');
  assert.match(page1.text, /الصفحة 1 من 2/);
  assert.match(page1.text, /النوع: فيديو/);
  assert.match(page1.text, /النوع: رسائل صوتية/);
  assert.match(page1.text, /المدة:/);
  assert.match(page1.text, /Queue User/);
  assert.match(page1.text, /https:\/\/t\.me\/queue_user/);
  assert.match(page1.text, /tg:\/\/user\?id=31/);
  assert.equal((page1.text.match(/^\[\d+\]/gm) ?? []).length, 6);

  await sendCallback('admin:queue:2', user(ADMIN_ID));
  await new Promise((resolve) => setTimeout(resolve, 50));
  const page2 = [...mock.messages]
    .reverse()
    .find((message) => String(message.text ?? '').includes('الصفحة 2 من 2'));
  assert.ok(page2, 'second queue page should be rendered');
  assert.equal((page2.text.match(/^\[\d+\]/gm) ?? []).length, 2);
});

test('start and help share one welcome message with live stats', { timeout: 20_000 }, async (t) => {
  const { mock, sendCommand, user } = await setup(t);
  await sendCommand('/start', user(21));
  await sendCommand('/help', user(21));
  const welcome = mock.messages.filter(
    (item) => item.chat?.id === 21 && String(item.text ?? '').includes('إحصائيات البوت'),
  );
  assert.ok(welcome.length >= 2, 'both /start and /help should send the unified welcome');
  assert.match(welcome[0].text, /الملفات المفرغة/);
  assert.match(welcome[0].text, /المستخدمون/);
  assert.ok(welcome[1].text.includes('طريقة الاستخدام'), '/help should not use the old separate help text');
});
