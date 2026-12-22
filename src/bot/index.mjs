import { Bot } from 'grammy';
import { createUsersService } from '../services/users.mjs';
import { createSettingsService } from '../services/settings.mjs';
import { createAuditService } from '../services/audit.mjs';
import { createSubscriptionService } from '../services/subscription.mjs';
import { createQuotaService } from '../services/quota.mjs';
import { createDownloadService } from '../services/download.mjs';
import { createMediaService } from '../services/media.mjs';
import { createTranscribeService } from '../services/transcribe.mjs';
import { createFormatterService } from '../services/format.mjs';
import { createJobsService } from '../services/jobs.mjs';
import { createRateLimiter } from '../services/rate-limit.mjs';
import { createBroadcastService } from '../services/broadcast.mjs';
import { createCleanupService } from '../services/cleanup.mjs';
import { createMediaPicker } from '../services/media-picker.mjs';
import { createAdminNotifier } from './helpers.mjs';
import { createAuthMiddleware } from './middlewares/auth.mjs';
import { createDedupeMiddleware } from './middlewares/dedupe.mjs';
import { createRateLimitMiddleware } from './middlewares/rate-limit.mjs';
import { installErrorHandler } from './middlewares/error-handler.mjs';
import { createAdminHandlers } from './handlers/admin.mjs';
import { registerStartHandlers } from './handlers/start.mjs';
import { registerMediaHandlers } from './handlers/transcribe.mjs';
import { registerCallbackHandlers } from './handlers/callbacks.mjs';

export async function createBot({ config, db, logger, i18n, overrides = {} }) {
  const bot = new Bot(config.botToken, {
    client: config.telegramApiRoot ? { apiRoot: config.telegramApiRoot } : undefined,
  });
  await bot.init();

  const users = createUsersService(db, config);
  const settings = createSettingsService(db, config, logger);
  const audit = createAuditService(db, logger);
  const adminNotifier = createAdminNotifier({ api: bot.api, users, i18n, logger });
  const subscription = createSubscriptionService({
    db,
    config,
    settings,
    api: bot.api,
    logger,
    notifyAdmins: adminNotifier.sendToAdmins,
  });
  subscription.ensureDefaultChannels();

  // Keep the admins table in sync with ADMIN_IDS without demoting anyone.
  for (const adminId of config.adminIds) {
    users.addAdmin(adminId, adminId);
  }

  const quota = createQuotaService(db, config, settings);
  const downloader = overrides.downloader ?? createDownloadService({ config, api: bot.api, logger });
  const media = overrides.media ?? createMediaService({ config, logger });
  const transcriber = overrides.transcriber ?? createTranscribeService({ config, logger });
  const formatter = createFormatterService({ config, i18n });
  const jobs = createJobsService({
    db,
    config,
    logger,
    api: bot.api,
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
    adminNotifier,
  });
  const rateLimiter = createRateLimiter({ db, users, audit, config, logger });
  const broadcast = createBroadcastService({
    db,
    api: bot.api,
    users,
    i18n,
    logger,
    config,
  });
  const cleanup = createCleanupService({ db, config, logger, subscription, rateLimiter });
  const mediaPicker = createMediaPicker({ logger });

  installErrorHandler(bot, { logger, i18n });
  bot.use(async (ctx, next) => {
    // grammY does not ship a built-in ctx.state (unlike Telegraf).
    ctx.state = {};
    await next();
  });
  bot.use(createDedupeMiddleware());
  bot.use(createAuthMiddleware({ users, settings, i18n, logger }));
  bot.use(createRateLimitMiddleware({ rateLimiter, i18n, logger }));

  const admin = createAdminHandlers({
    bot,
    users,
    settings,
    subscription,
    quota,
    jobs,
    broadcast,
    audit,
    i18n,
    logger,
    config,
    db,
  });

  const startHandlers = registerStartHandlers(bot, {
    users,
    quota,
    subscription,
    settings,
    jobs,
    i18n,
    logger,
    admin,
  });
  registerMediaHandlers(bot, {
    jobs,
    users,
    quota,
    subscription,
    settings,
    rateLimiter,
    i18n,
    logger,
    audit,
    config,
    mediaPicker,
  });
  registerCallbackHandlers(bot, {
    jobs,
    subscription,
    users,
    i18n,
    logger,
    admin,
    startHandlers,
    config,
    mediaPicker,
    rateLimiter,
  });

  try {
    const commands = ['start', 'help', 'settings', 'account', 'cancel'];
    await bot.api.setMyCommands(
      commands.map((command) => ({ command, description: i18n.t('en', `commands.${command}`) })),
    );
    await bot.api.setMyCommands(
      commands.map((command) => ({ command, description: i18n.t('ar', `commands.${command}`) })),
      { language_code: 'ar' },
    );
  } catch (error) {
    logger.warn({ err: error }, 'failed to set bot commands');
  }

  await jobs.recover();
  mediaPicker.start();
  if (overrides.background !== false) {
    cleanup.start();
    broadcast.start();
    if (typeof transcriber.warmup === 'function') {
      transcriber
        .warmup()
        .catch((error) => logger.warn({ err: error }, 'ASR warmup failed'));
    }
  }

  async function shutdown({ timeoutMs = config.jobDrainMs ?? 12_000 } = {}) {
    logger.info('shutting down bot services');
    mediaPicker.stop();
    cleanup.stop();
    broadcast.stop();
    jobs.pause();
    await jobs.drain(timeoutMs).catch((error) => logger.warn({ err: error }, 'job drain failed'));
    await broadcast.waitForIdle(2_000).catch(() => {});
    await transcriber.close().catch((error) => logger.warn({ err: error }, 'ASR shutdown failed'));
    logger.info('bot services stopped');
  }

  return {
    bot,
    services: {
      users,
      settings,
      audit,
      adminNotifier,
      subscription,
      quota,
      downloader,
      media,
      transcriber,
      formatter,
      jobs,
      rateLimiter,
      broadcast,
      cleanup,
      admin,
    },
    shutdown,
  };
}
